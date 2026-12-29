package main

import (
	"context"
	"database/sql/driver"
	"errors"
	"reflect"
	"testing"
)

func TestTrinoDoesNotInventAHiveCatalog(t *testing.T) {
	config, err := parseConnectionConfig(connectParams{Host: "example.org", DatabaseType: "kyuubi", URLParams: "hivevar:kyuubi.engine.type=TRINO"})
	if err != nil || !config.isKyuubiTrino() || config.Database != "" {
		t.Fatalf("unexpected Trino database %q, %v", config.Database, err)
	}
}

func TestTrinoRPCScopesMetadataAndStatementsByCatalog(t *testing.T) {
	behavior := &scriptedBehavior{
		query: func(ctx context.Context, query string) (driver.Rows, error) {
			switch query {
			case "SHOW CATALOGS":
				return newScriptedRows(ctx, []string{"Catalog"}, []string{"STRING"}, [][]driver.Value{{"iceberg"}, {`sales"db`}, {"iceberg"}}), nil
			case `SHOW SCHEMAS FROM "sales""db"`:
				return newScriptedRows(ctx, []string{"Schema"}, []string{"STRING"}, [][]driver.Value{{"ops's"}, {"other"}}), nil
			case `SELECT table_name, table_type FROM "sales""db".information_schema.tables WHERE table_schema = 'ops''s' ORDER BY table_name`:
				return newScriptedRows(ctx, []string{"table_name", "table_type"}, []string{"STRING", "STRING"}, [][]driver.Value{{"base", "BASE TABLE"}, {"events", "VIEW"}, {"logs", "VIEW"}, {"mv", "MATERIALIZED VIEW"}}), nil
			case `SELECT column_name, data_type, is_nullable, column_default, comment FROM "sales""db".information_schema.columns WHERE table_schema = 'ops''s' AND table_name = 'events' ORDER BY ordinal_position`:
				return newScriptedRows(ctx, []string{"column_name", "data_type", "is_nullable", "column_default", "comment"}, []string{"STRING", "STRING", "STRING", "STRING", "STRING"}, [][]driver.Value{{"id", "bigint", "NO", "42", "编号"}}), nil
			case `SELECT comment FROM system.metadata.table_comments WHERE catalog_name = 'sales"db' AND schema_name = 'ops''s' AND table_name = 'events'`:
				return newScriptedRows(ctx, []string{"comment"}, []string{"STRING"}, [][]driver.Value{{"事件表"}}), nil
			case `SHOW CREATE VIEW "sales""db"."ops's"."events"`:
				return newScriptedRows(ctx, []string{"ddl"}, []string{"STRING"}, [][]driver.Value{{"CREATE VIEW events AS SELECT 1"}}), nil
			case `SELECT table_name, comment FROM system.metadata.table_comments WHERE catalog_name = 'sales"db' AND schema_name = 'ops''s'`:
				return newScriptedRows(ctx, []string{"table_name", "comment"}, []string{"STRING", "STRING"}, [][]driver.Value{{"mv", "summary"}}), nil
			case `SHOW CREATE TABLE "sales""db"."ops's"."mv"`:
				return nil, errors.New("relation is a materialized view")
			case `SHOW CREATE MATERIALIZED VIEW "sales""db"."ops's"."mv"`:
				return newScriptedRows(ctx, []string{"ddl"}, []string{"STRING"}, [][]driver.Value{{"CREATE MATERIALIZED VIEW mv AS SELECT 1"}}), nil
			case "SELECT 1":
				return newScriptedRows(ctx, []string{"n"}, []string{"INT"}, [][]driver.Value{{1}}), nil
			}
			return nil, errors.New("unexpected query: " + query)
		},
		exec: func(context.Context, string) (driver.Result, error) { return driver.RowsAffected(0), nil },
	}
	s := newScriptedServer(t, behavior)
	s.config.DatabaseType = "kyuubi"
	s.config.Database = "iceberg"
	s.config.HiveConfiguration = map[string]string{"set:hiveconf:kyuubi.engine.type": "TRINO"}
	params := map[string]any{
		"database": `sales"db`, "schema": "ops's", "visible_schemas": []string{"ops's"},
		"objectTypes": []string{"VIEW"}, "offset": 1, "limit": 1,
		"table": "events", "name": "events", "object_type": "VIEW", "sql": "SELECT 1",
	}
	comment := "编号"
	schema := "ops's"
	for _, tt := range []struct {
		method string
		want   any
	}{
		{"list_databases", []databaseInfo{{Name: "iceberg"}, {Name: `sales"db`}}},
		{"list_schemas", []string{"ops's"}},
		{"list_tables", []tableInfo{{Name: "logs", TableType: "VIEW"}}},
		{"list_objects", []objectInfo{{Name: "logs", ObjectType: "VIEW", Schema: schema}}},
		{"get_columns", []columnInfo{{Name: "id", DataType: "bigint", IsNullable: false, ColumnDefault: optionalString("42"), Comment: &comment}}},
		{"get_table_comment", optionalString("事件表")},
		{"get_object_source", objectSource{Name: "events", ObjectType: "VIEW", Schema: &schema, Source: "CREATE VIEW events AS SELECT 1\n"}},
	} {
		t.Run(tt.method, func(t *testing.T) {
			got, _, err := s.dispatch(tt.method, rawParams(params))
			if err != nil || !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("got %#v, %v; want %#v", got, err, tt.want)
			}
		})
	}
	s.config.Database = `sales"db`
	objects, err := s.listObjects("", schema, metadataListConstraints{ObjectTypes: []string{"MATERIALIZED_VIEW"}})
	if err != nil || len(objects) != 1 || objects[0].ObjectType != "MATERIALIZED_VIEW" || objects[0].Name != "mv" || objects[0].Comment == nil || *objects[0].Comment != "summary" {
		t.Fatalf("configured catalog or materialized view lost: %#v, %v", objects, err)
	}
	for _, kind := range []string{"MATERIALIZED_VIEW", ""} {
		ddl, err := s.getTableDDL("", schema, "mv", kind)
		if err != nil || ddl != "CREATE MATERIALIZED VIEW mv AS SELECT 1\n" {
			t.Fatalf("materialized view DDL: %q, %v", ddl, err)
		}
	}
	for _, method := range []string{"execute_query", "execute_query_page"} {
		if _, _, err := s.dispatch(method, rawParams(params)); err != nil {
			t.Fatal(err)
		}
	}
	_, executions, _, _ := behavior.snapshot()
	if !reflect.DeepEqual(executions, []string{`USE "sales""db"."ops's"`, `USE "sales""db"."ops's"`}) {
		t.Fatalf("wrong execution context: %#v", executions)
	}
}

func TestKyuubiTrinoNeverUsesCatalogAsSchemaOrFallsBackAcrossCatalogs(t *testing.T) {
	denied := errors.New("catalog unavailable")
	behavior := &scriptedBehavior{query: func(context.Context, string) (driver.Rows, error) { return nil, denied }}
	s := newScriptedServer(t, behavior)
	s.config.DatabaseType = "kyuubi"
	s.config.Database = "custom"
	s.config.HiveConfiguration = map[string]string{"set:hivevar:kyuubi.engine.type": "Trino"}
	if s.config.initialSchema() != "" {
		t.Fatal("opening the pool would USE the catalog as a schema")
	}
	if schemas, err := s.listSchemas("custom", []string{}); err != nil || len(schemas) != 0 {
		t.Fatalf("visible schemas: %#v, %v", schemas, err)
	}
	if tables, err := s.listTables("custom", "", metadataListConstraints{}); err != nil || len(tables) != 0 {
		t.Fatalf("blank schema must not search the catalog as a schema: %#v, %v", tables, err)
	}
	if _, err := s.listDatabases(); !errors.Is(err, denied) {
		t.Fatalf("SHOW CATALOGS: %v", err)
	}
	if _, err := s.listSchemas("custom", nil); !errors.Is(err, denied) {
		t.Fatalf("SHOW SCHEMAS: %v", err)
	}
	queries, execs, _, _ := behavior.snapshot()
	if len(execs) != 0 || !reflect.DeepEqual(queries, []string{"SHOW CATALOGS", `SHOW SCHEMAS FROM "custom"`}) {
		t.Fatalf("unexpected statements: %#v, %#v", queries, execs)
	}
	s.config.HiveConfiguration = map[string]string{"set:hivevar:kyuubi.engine.type": "SPARK"}
	if s.config.initialSchema() != "custom" {
		t.Fatal("Spark must continue selecting its configured database")
	}
}

// A catalog-only request must not accidentally keep the previous USE target.
// Explicit schema-qualified reads still work in the selected catalog.
func TestTrinoCatalogOnlySwitchDropsThePreviousSchema(t *testing.T) {
	var active string
	denied := errors.New("catalog not accessible")
	behavior := &scriptedBehavior{
		exec: func(ctx context.Context, sql string) (driver.Result, error) {
			switch sql {
			case `USE "a"."sales"`, `USE "b""catalog"."information_schema"`:
				active = sql
			case `USE "denied"."information_schema"`:
				return nil, denied
			default:
				t.Fatalf("unexpected execution: %q", sql)
			}
			return driver.RowsAffected(0), nil
		},
		query: func(ctx context.Context, query string) (driver.Rows, error) {
			if query != "SELECT * FROM tables" && query != "SELECT * FROM sales.orders" && query != "SHOW SCHEMAS" && query != "SHOW CATALOGS" {
				t.Fatalf("unexpected query: %q", query)
			}
			return newScriptedRows(ctx, []string{"scope"}, []string{"STRING"}, [][]driver.Value{{active}}), nil
		},
	}
	s := newScriptedServer(t, behavior)
	s.config.DatabaseType = "kyuubi"
	s.config.Database = "configured"
	s.config.HiveConfiguration = map[string]string{"set:hivevar:kyuubi.engine.type": "TRINO"}
	if err := s.applySchemaContext(context.Background(), s.connection, "a", "sales"); err != nil {
		t.Fatal(err)
	}
	for _, sql := range []string{"SELECT * FROM tables", "SHOW SCHEMAS", "SELECT * FROM sales.orders"} {
		result, err := s.executeQuery(queryOptions{SQL: sql, Database: `b"catalog`})
		if err != nil || len(result.Rows) != 1 || result.Rows[0][0] != `USE "b""catalog"."information_schema"` {
			t.Fatalf("query inherited previous schema: %#v, %v", result, err)
		}
	}
	_, before, _, _ := behavior.snapshot()
	if _, err := s.listDatabases(); err != nil {
		t.Fatal(err)
	}
	_, after, _, _ := behavior.snapshot()
	if !reflect.DeepEqual(before, after) {
		t.Fatal("unscoped catalog discovery must not change the active schema")
	}
	for _, method := range []string{"execute_query", "execute_query_page", "execute_batch", "execute_transaction"} {
		_, _, err := s.dispatch(method, rawParams(map[string]any{"database": "denied", "sql": "DELETE FROM orders", "statements": []string{"DELETE FROM orders"}}))
		if !errors.Is(err, denied) {
			t.Fatalf("%s must stop on failed catalog switch: %v", method, err)
		}
	}
}

func TestTrinoRPCResolvesDefaultCatalogAfterExplicitSwitch(t *testing.T) {
	denied := errors.New("default catalog denied")
	behavior := &scriptedBehavior{
		exec: func(_ context.Context, sql string) (driver.Result, error) {
			if sql == `USE "default""db"."blocked"` {
				return nil, denied
			}
			return driver.RowsAffected(0), nil
		},
		query: func(ctx context.Context, sql string) (driver.Rows, error) {
			return newScriptedRows(ctx, []string{"n"}, []string{"INT"}, [][]driver.Value{{1}}), nil
		},
	}
	s := newScriptedServer(t, behavior)
	s.config.DatabaseType = "kyuubi"
	s.config.Database = `default"db`
	s.config.HiveConfiguration = map[string]string{"set:hivevar:kyuubi.engine.type": "TRINO"}

	for _, test := range []struct{ database, schema, want string }{
		{"other", "sales", `USE "other"."sales"`},
		{"", "sales", `USE "default""db"."sales"`},
		{"", "", `USE "default""db"."information_schema"`},
	} {
		_, before, _, _ := behavior.snapshot()
		_, _, err := s.dispatch("execute_query", rawParams(map[string]any{"database": test.database, "schema": test.schema, "sql": "SELECT 1"}))
		_, after, _, _ := behavior.snapshot()
		if err != nil || !reflect.DeepEqual(after[len(before):], []string{test.want}) {
			t.Fatalf("execution scope %q/%q: %#v, %v", test.database, test.schema, after, err)
		}
	}
	for _, method := range []string{"get_explain_info", "execute_query", "execute_query_page", "start_table_read", "execute_batch", "execute_transaction"} {
		_, _, err := s.dispatch(method, rawParams(map[string]any{"schema": "blocked", "sql": "SELECT 1", "statements": []string{"SELECT 1"}}))
		if !errors.Is(err, denied) {
			t.Fatalf("%s must stop if selecting the configured catalog fails: %v", method, err)
		}
	}
}

func TestKyuubiEngineSelectionUsesOneExplicitValue(t *testing.T) {
	for _, tt := range []struct{ url, params, key, value string }{
		{"", "kyuubi.engine.type=SPARK;KYUUBI.ENGINE.TYPE=TRINO", "hivevar", "TRINO"},
		{"", "kyuubi.engine.type=TRINO&kyuubi.engine.type=SPARK", "hivevar", "SPARK"},
		{"", "auth=NONE;hivevar%3Akyuubi.engine.type=%54RINO", "hivevar", "TRINO"},
		{"", "kyuubi.engine.type=SPARK?kyuubi.engine.type=TRINO", "hiveconf", "TRINO"},
		{"?kyuubi.engine.type=TRINO", "#kyuubi.engine.type=SPARK", "hivevar", "SPARK"},
		{"#kyuubi.engine.type=SPARK", ";hiveconf:kyuubi.engine.type=TRINO", "hiveconf", "TRINO"},
	} {
		config, err := parseConnectionConfig(connectParams{DatabaseType: "kyuubi", ConnectionString: "jdbc:hive2://example.org/default" + tt.url, URLParams: tt.params})
		if err != nil {
			t.Fatal(err)
		}
		other := "set:hiveconf:" + kyuubiEngineTypeSetting
		if tt.key == "hiveconf" {
			other = "set:hivevar:" + kyuubiEngineTypeSetting
		}
		if config.isKyuubiTrino() != (tt.value == "TRINO") || config.HiveConfiguration["set:"+tt.key+":kyuubi.engine.type"] != tt.value || hasParameter(config.HiveConfiguration, other) {
			t.Errorf("%s + %s: %#v", tt.url, tt.params, config.HiveConfiguration)
		}
	}
}
