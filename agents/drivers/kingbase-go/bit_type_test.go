package main

import (
	"database/sql/driver"
	"errors"
	"strings"
	"testing"
)

// Exercise the same connection-local binding used by the embedded driver.
func (c *metadataConn) SetSysBitOID(id uint32) {
	c.state.sysBitOID = id
}

func TestSQLServerBitIdentity(t *testing.T) {
	for _, catalog := range []string{"sys_catalog.sys", "pg_catalog.pg"} {
		t.Run(catalog, func(t *testing.T) {
			state := &metadataDriverState{}
			state.query = func(query string) (driver.Rows, error) {
				switch {
				case strings.Contains(query, "pg_catalog.pg_settings") || strings.Contains(query, "sys_catalog.sys_settings"):
					return &valueRows{columns: []string{"setting"}, rows: [][]driver.Value{{"sqlserver"}}}, nil
				case strings.Contains(query, "FROM "+catalog+"_type t") && strings.Contains(query, "JOIN "+catalog+"_namespace n ON n.oid = t.typnamespace") && strings.Contains(query, "n.nspname = 'sys' AND t.typname = 'bit'"):
					return &valueRows{columns: []string{"oid"}, rows: [][]driver.Value{{int64(62001)}}}, nil
				case strings.Contains(query, "WHEN a.atttypid = 62001 THEN 'sys.bit'") && strings.Contains(query, "ELSE format_type(a.atttypid, a.atttypmod)"):
					return &valueRows{columns: make([]string, 11), rows: [][]driver.Value{
						{"dbo", "native", "pg_catalog.bit(1)", true, nil, nil, nil, nil, nil, "", ""},
						{"dbo", "flag", "sys.bit", true, nil, nil, nil, nil, nil, "", ""},
					}}, nil
				case strings.Contains(query, catalog+"_namespace"):
					return &valueRows{columns: []string{"value"}}, nil
				case query == "SELECT native, flag FROM dbo.flags":
					if state.sysBitOID != 62001 {
						return nil, errors.New("missing connection-local sys.bit identity")
					}
					return &procTestRows{sets: []procTestResultSet{{columns: []string{"native", "flag"}, columnTypes: []string{"BIT", "sys.bit"}, rows: [][]driver.Value{{[]byte("1"), []byte("1")}}}}}, nil
				default:
					return nil, errors.New("unexpected query: " + query)
				}
			}
			s := newServer()
			s.db = openMetadataDB(t, state)
			s.mode = detectKingbaseMode(s.db, false)
			if s.mode.sysBitOID != 62001 {
				t.Fatalf("catalog lookup: %d", s.mode.sysBitOID)
			}
			parts := strings.Split(catalog, ".")
			cols, err := s.queryCatalogColumns("dbo", "flags", parts[0], parts[1], parts[1]+"_get_expr")
			if err != nil || len(cols) != 2 || cols[0].DataType != "pg_catalog.bit(1)" || cols[1].DataType != "sys.bit" {
				t.Fatalf("catalog: %+v, %v", cols, err)
			}
			result, err := s.executeQuery(queryOptions{SQL: "SELECT native, flag FROM dbo.flags"})
			if err != nil || len(result.ColumnTypes) != 2 || result.ColumnTypes[0] != "BIT" || result.ColumnTypes[1] != "sys.bit" || len(result.Rows) != 1 || result.Rows[0][0] != "1" || result.Rows[0][1] != "1" {
				t.Fatalf("result: %+v, %v", result, err)
			}
			state.sysBitOID = 0
			page, err := s.executeQueryPage(queryOptions{SQL: "SELECT native, flag FROM dbo.flags"}, 2)
			if err != nil || len(page.ColumnTypes) != 2 || page.ColumnTypes[0] != "BIT" || page.ColumnTypes[1] != "sys.bit" {
				t.Fatalf("page: %+v, %v", page, err)
			}
		})
	}
}

func TestSQLServerBitLookupFailureDoesNotGuess(t *testing.T) {
	db := openMetadataDB(t, &metadataDriverState{query: func(string) (driver.Rows, error) { return nil, errors.New("no catalog access") }})
	if detectSysBitOID(db, false) != 0 || kingbaseResultTypeName("BIT") != "BIT" {
		t.Fatal("unresolved bit must not be treated as sys.bit")
	}
}
