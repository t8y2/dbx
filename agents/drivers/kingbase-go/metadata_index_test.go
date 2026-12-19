package main

import (
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	gokb "gitea.com/kingbase/gokb"
)

func TestIndexMetadataPreservesExpressionsIncludesAndPredicate(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		for _, pgCatalog := range []bool{false, true} {
			t.Run(fmt.Sprintf("legacy=%v/pgCatalog=%v", legacy, pgCatalog), func(t *testing.T) {
				state := &metadataDriverState{query: func(query string) (driver.Rows, error) {
					switch {
					case strings.Contains(query, "WITH ORDINALITY"):
						if legacy {
							return nil, &gokb.Error{Code: "42601", Message: `syntax error at or near "WITH ORDINALITY"`}
						}
						if !strings.Contains(query, "pos.attnum = 0") {
							return &valueRows{columns: []string{"name", "type", "unique", "primary", "column", "ordinal"}, rows: [][]driver.Value{
								{"expression_idx", "btree", false, false, "id", int64(2)},
								{"expression_idx", "btree", false, false, "payload", int64(3)},
							}}, nil
						}
						if !strings.Contains(query, "LEFT JOIN ") || !strings.Contains(query, "ix.indnkeyatts") || !strings.Contains(query, "get_indexdef(ix.indexrelid, CAST(pos.n AS integer), true)") {
							return nil, errors.New("query must preserve expression rows and INCLUDE ordinals: " + query)
						}
						return &valueRows{columns: []string{"name", "type", "unique", "primary", "column", "ordinal", "expression", "included", "predicate", "options"}, rows: [][]driver.Value{
							{"expression_idx", "btree", false, false, "lower(name)", int64(1), true, false, "active = 1", "0 3"},
							{"expression_idx", "btree", false, false, "id", int64(2), false, false, "active = 1", "0 3"},
							{"expression_idx", "btree", false, false, "payload", int64(3), false, true, "active = 1", "0 3"},
						}}, nil
					case strings.Contains(query, "SELECT i.relname, am.amname"):
						columns := []string{"name", "type", "unique", "primary", "indkey"}
						values := []driver.Value{"expression_idx", "btree", false, false, "0 1 2"}
						if strings.Contains(query, "ix.indexrelid,") {
							columns = append(columns, "oid", "key_count", "predicate", "options")
							values = append(values, int64(123), int64(2), "active = 1", "0 3")
						}
						return &valueRows{columns: columns, rows: [][]driver.Value{values}}, nil
					case strings.Contains(query, "SELECT a.attnum, a.attname"):
						return &valueRows{columns: []string{"attnum", "attname"}, rows: [][]driver.Value{{int64(1), "id"}, {int64(2), "payload"}}}, nil
					case strings.Contains(query, "get_indexdef(123, 1, true)"):
						return &valueRows{columns: []string{"expression"}, rows: [][]driver.Value{{"lower(name)"}}}, nil
					default:
						return nil, errors.New("unexpected query: " + query)
					}
				}}
				srv := newServer()
				srv.db = openMetadataDB(t, state)
				srv.mode.postgresCatalog = pgCatalog
				indexes, err := srv.listIndexes("public", "orders")
				if err != nil || len(indexes) != 1 {
					t.Fatalf("unexpected indexes: %#v (%v)", indexes, err)
				}
				index := indexes[0]
				if strings.Join(index.Columns, ",") != "lower(name),id" || strings.Join(index.IncludedColumns, ",") != "payload" || index.Filter == nil || *index.Filter != "active = 1" {
					t.Fatalf("expression/INCLUDE/predicate metadata lost: %#v", index)
				}
				payload, err := json.Marshal(index)
				if err != nil {
					t.Fatal(err)
				}
				var wire struct {
					Expressions []bool `json:"key_is_expression"`
					Options     []int  `json:"key_options"`
				}
				if err := json.Unmarshal(payload, &wire); err != nil || len(wire.Expressions) != 2 || !wire.Expressions[0] || wire.Expressions[1] || fmt.Sprint(wire.Options) != "[0 3]" {
					t.Fatalf("aligned key metadata must survive the existing protocol: %s (%v)", payload, err)
				}
			})
		}
	}
}

func TestIndexMetadataCachesLegacyCatalogAndExpressionFallbacks(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		t.Run(fmt.Sprintf("legacy=%v", legacy), func(t *testing.T) {
			var keyCountProbes, expressionProbes int
			state := &metadataDriverState{query: func(query string) (driver.Rows, error) {
				if legacy && strings.Contains(query, "WITH ORDINALITY") {
					return nil, &gokb.Error{Code: "42601", Message: `syntax error at or near "WITH ORDINALITY"`}
				}
				if strings.Contains(query, "ix.indnkeyatts") {
					keyCountProbes++
					return nil, &gokb.Error{Code: "42703", Message: "column ix.indnkeyatts does not exist"}
				}
				if strings.Contains(query, "sys_get_expr(") {
					expressionProbes++
					return nil, &gokb.Error{Code: "42883", Message: "function sys_get_expr(pg_node_tree, oid) does not exist"}
				}
				if strings.Contains(query, "SELECT a.attnum, a.attname") {
					return &valueRows{columns: []string{"number", "name"}, rows: [][]driver.Value{{int64(1), " "}}}, nil
				}
				if !strings.Contains(query, "ix.indnatts") || !strings.Contains(query, "pg_get_expr(ix.indpred, ix.indrelid)") {
					return nil, errors.New("missing legacy metadata fallback: " + query)
				}
				if legacy {
					return &valueRows{columns: []string{"name", "type", "unique", "primary", "indkey", "oid", "count", "predicate", "options"}, rows: [][]driver.Value{{"key_idx", "btree", false, false, "1", int64(123), int64(1), nil, "0"}}}, nil
				}
				return &valueRows{columns: []string{"name", "type", "unique", "primary", "column", "ordinal", "expression", "included", "predicate", "options"}, rows: [][]driver.Value{{"key_idx", "btree", false, false, " ", int64(1), false, false, nil, "0"}}}, nil
			}}
			srv := newServer()
			srv.db = openMetadataDB(t, state)
			for call := 0; call < 2; call++ {
				indexes, err := srv.listIndexes("public", "orders")
				if err != nil || len(indexes) != 1 || strings.Join(indexes[0].Columns, ",") != " " {
					t.Fatalf("legacy index metadata or quoted identifier lost: %#v (%v)", indexes, err)
				}
			}
			if keyCountProbes != 1 || expressionProbes != 1 {
				t.Fatalf("fallbacks must be cached: keyCount=%d expression=%d", keyCountProbes, expressionProbes)
			}
			if err := srv.disconnect(); err != nil || srv.indexKeyCountUnsupported || srv.indexOrdinalityUnsupported {
				t.Fatalf("index capability cache must be connection-local: %v", err)
			}
		})
	}
}

func TestIndexMetadataDoesNotSuppressQueryFailures(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		for _, failure := range []error{
			&gokb.Error{Code: "42501", Message: "permission denied for column indnkeyatts"},
			errors.New("metadata connection reset"),
		} {
			t.Run(fmt.Sprintf("legacy=%v/%s", legacy, failure), func(t *testing.T) {
				state := &metadataDriverState{query: func(string) (driver.Rows, error) { return nil, failure }}
				srv := newServer()
				srv.db = openMetadataDB(t, state)
				srv.indexOrdinalityUnsupported = legacy
				_, err := srv.listIndexes("public", "orders")
				if !errors.Is(err, failure) || len(state.snapshotQueries()) != 1 || srv.indexKeyCountUnsupported || srv.usePgDefaultExpression {
					t.Fatalf("index failure must not be hidden by capability fallback: %v", err)
				}
			})
		}
	}
}

func TestIndexMetadataRejectsIncompleteDefinitions(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		for _, incompleteOptions := range []bool{false, true} {
			t.Run(fmt.Sprintf("legacy=%v/incompleteOptions=%v", legacy, incompleteOptions), func(t *testing.T) {
				state := &metadataDriverState{query: func(query string) (driver.Rows, error) {
					if strings.Contains(query, "SELECT a.attnum, a.attname") {
						return &valueRows{columns: []string{"number", "name"}}, nil
					}
					if strings.Contains(query, "get_indexdef(123, 1, true)") {
						return &valueRows{columns: []string{"definition"}}, nil
					}
					options := "0"
					if incompleteOptions {
						options = ""
					}
					if legacy {
						return &valueRows{columns: []string{"name", "type", "unique", "primary", "indkey", "oid", "count", "predicate", "options"}, rows: [][]driver.Value{{"broken_idx", "btree", false, false, "0", int64(123), int64(1), nil, options}}}, nil
					}
					var definition driver.Value
					if incompleteOptions {
						definition = "lower(name)"
					}
					return &valueRows{columns: []string{"name", "type", "unique", "primary", "column", "ordinal", "expression", "included", "predicate", "options"}, rows: [][]driver.Value{{"broken_idx", "btree", false, false, definition, int64(1), true, false, nil, options}}}, nil
				}}
				srv := newServer()
				srv.db = openMetadataDB(t, state)
				srv.indexOrdinalityUnsupported = legacy
				if _, err := srv.listIndexes("public", "orders"); err == nil || !strings.Contains(err.Error(), "broken_idx") {
					t.Fatalf("incomplete index metadata must not produce a partial definition: %v", err)
				}
			})
		}
	}
}

func TestIndexExpressionProjectionUsesUnboundedText(t *testing.T) {
	for _, catalog := range []struct{ name, prefix string }{{"sys_catalog", "sys"}, {"pg_catalog", "pg"}} {
		t.Run(catalog.name, func(t *testing.T) {
			query := kingbaseListIndexesQuery(catalog.name, catalog.prefix, "public", "orders", "ix.indnkeyatts", kingbaseCatalogFunction(catalog.name, "sys_get_expr", "pg_get_expr"))
			if !strings.Contains(query, "ELSE CAST(a.attname AS text) END") {
				t.Fatalf("CASE must resolve to text, not name which truncates expression keys: %s", query)
			}
		})
	}
}

func TestIndexMetadataFallsBackWhenOrdinalityInt8CastIsRejected(t *testing.T) {
	cases := []struct {
		name string
		err  error
	}{
		{name: "zh-sqlstate-42846", err: &gokb.Error{Code: "42846", Message: "不能够从int8到int转换类型"}},
		{name: "en-sqlstate-42846", err: &gokb.Error{Code: "42846", Message: "cannot cast type int8 to int"}},
		{name: "en-bigint", err: fmt.Errorf("metadata: %w", &gokb.Error{Code: "42846", Message: "cannot cast type BIGINT to INTEGER"})},
		{name: "zh-bigint", err: errors.New("kb: 无法从 bigint 转换为 integer")},
		{name: "zh-wrapped-without-code", err: errors.New("kb: 不能够从int8到int转换类型")},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var ordinalityQueries int
			state := &metadataDriverState{query: func(query string) (driver.Rows, error) {
				switch {
				case strings.Contains(query, "WITH ORDINALITY"):
					ordinalityQueries++
					return nil, tc.err
				case strings.Contains(query, "SELECT i.relname, am.amname"):
					return &valueRows{
						columns: []string{"name", "type", "unique", "primary", "indkey", "oid", "key_count", "predicate", "options"},
						rows: [][]driver.Value{
							{"PK_PRO_Project", "btree", true, true, "1", int64(201), int64(1), nil, "0"},
							{"IX_PRO_Project_Name", "btree", false, false, "0 2", int64(202), int64(1), "IsDeleted = 0", "0"},
						},
					}, nil
				case strings.Contains(query, "SELECT a.attnum, a.attname"):
					return &valueRows{
						columns: []string{"attnum", "attname"},
						rows:    [][]driver.Value{{int64(1), "Id"}, {int64(2), "Name"}},
					}, nil
				case strings.Contains(query, "get_indexdef(202, 1, true)"):
					return &valueRows{columns: []string{"expression"}, rows: [][]driver.Value{{"lower(Name)"}}}, nil
				default:
					return nil, errors.New("unexpected query: " + query)
				}
			}}

			srv := newServer()
			srv.db = openMetadataDB(t, state)
			for call := 0; call < 2; call++ {
				indexes, err := srv.listIndexes("dbo", "PRO_Project")
				if err != nil || len(indexes) != 2 {
					t.Fatalf("call %d: unexpected indexes %#v (%v)", call, indexes, err)
				}
				if indexes[0].Name != "PK_PRO_Project" || !indexes[0].IsPrimary || strings.Join(indexes[0].Columns, ",") != "Id" {
					t.Fatalf("call %d: unexpected primary key index %#v", call, indexes[0])
				}
				if indexes[1].Name != "IX_PRO_Project_Name" || strings.Join(indexes[1].Columns, ",") != "lower(Name)" || strings.Join(indexes[1].IncludedColumns, ",") != "Name" {
					t.Fatalf("call %d: unexpected expression/include index %#v", call, indexes[1])
				}
			}
			if ordinalityQueries != 1 {
				t.Fatalf("int8 cast fallback must be cached after first probe, got %d ordinality queries", ordinalityQueries)
			}
			if !srv.indexOrdinalityCastUnsupported || srv.indexOrdinalityUnsupported {
				t.Fatalf("expected only indexOrdinalityCastUnsupported=true, got cast=%v ordinality=%v", srv.indexOrdinalityCastUnsupported, srv.indexOrdinalityUnsupported)
			}
			if err := srv.disconnect(); err != nil || srv.indexOrdinalityCastUnsupported {
				t.Fatalf("disconnect must reset indexOrdinalityCastUnsupported: %v", err)
			}
		})
	}
}

func TestIndexMetadataDoesNotCacheUnrelatedOrdinalityCastErrors(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
	}{
		{"different-source", &gokb.Error{Code: "42846", Message: "cannot cast type text to integer"}},
		{"int8-target", &gokb.Error{Code: "42846", Message: "cannot cast type text to int8"}},
		{"reverse", &gokb.Error{Code: "42846", Message: "cannot cast type integer to int8"}},
		{"zh-reverse", errors.New("kb: 不能够从int到int8转换类型")},
		{"target-prefix", &gokb.Error{Code: "42846", Message: "cannot cast type int8 to interval"}},
		{"source-suffix", errors.New("cannot cast type myint8 to int")},
		{"other-sqlstate", &gokb.Error{Code: "42501", Message: "cannot cast type int8 to int"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			state := &metadataDriverState{query: func(string) (driver.Rows, error) { return nil, tc.err }}
			srv := newServer()
			srv.db = openMetadataDB(t, state)
			_, err := srv.listIndexes("dbo", "PRO_Project")
			if !errors.Is(err, tc.err) || srv.indexOrdinalityCastUnsupported || len(state.snapshotQueries()) != 1 {
				t.Fatalf("unrelated failure must propagate without retry: %v (cached=%v, queries=%d)", err, srv.indexOrdinalityCastUnsupported, len(state.snapshotQueries()))
			}
		})
	}
}
