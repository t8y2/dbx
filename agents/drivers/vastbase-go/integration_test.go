package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestVastbaseIntegration(t *testing.T) {
	host := os.Getenv("VASTBASE_TEST_HOST")
	portText := os.Getenv("VASTBASE_TEST_PORT")
	username := os.Getenv("VASTBASE_TEST_USERNAME")
	password := os.Getenv("VASTBASE_TEST_PASSWORD")
	if host == "" || portText == "" || username == "" || password == "" {
		t.Skip("Vastbase integration environment is not configured")
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	database := os.Getenv("VASTBASE_TEST_DATABASE")
	if database == "" {
		database = "test"
	}
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	parent := "dbx_go_parent_" + suffix
	child := "dbx_go_child_" + suffix
	view := "dbx_go_view_" + suffix
	function := "dbx_go_fn_" + suffix
	searchFirst := "dbx_go_first_" + suffix
	searchSecond := "dbx_go_second_" + suffix
	searchTable := "DBX_GO_VISIBLE_" + suffix

	server := newServer()
	cp := connectParams{
		Host: host, Port: port, Database: database, Username: username, Password: password,
		ConnectionString: fmt.Sprintf("jdbc:vastbase://%s:%d/%s", host, port, database),
	}
	if err := server.connect(cp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.disconnect() })
	cleanup := []string{
		"DROP SCHEMA IF EXISTS " + quoteIdentifier(searchFirst) + " CASCADE",
		"DROP SCHEMA IF EXISTS " + quoteIdentifier(searchSecond) + " CASCADE",
		"DROP VIEW IF EXISTS public." + quoteIdentifier(view),
		"DROP FUNCTION IF EXISTS public." + quoteIdentifier(function) + "()",
		"DROP TABLE IF EXISTS public." + quoteIdentifier(child),
		"DROP TABLE IF EXISTS public." + quoteIdentifier(parent),
	}
	t.Cleanup(func() {
		for _, statement := range cleanup {
			_, _ = server.executeQuery(queryOptions{SQL: statement})
		}
	})

	mustExecute(t, server, "CREATE TABLE public."+quoteIdentifier(parent)+" (id integer PRIMARY KEY, dropped_field integer, name varchar(64) NOT NULL)")
	mustExecute(t, server, "ALTER TABLE public."+quoteIdentifier(parent)+" DROP COLUMN dropped_field")
	mustExecute(t, server, "COMMENT ON TABLE public."+quoteIdentifier(parent)+" IS '订单父表'")
	mustExecute(t, server, "COMMENT ON COLUMN public."+quoteIdentifier(parent)+".id IS '主键编号'")
	mustExecute(t, server, "COMMENT ON COLUMN public."+quoteIdentifier(parent)+".name IS '客户''名称'")
	mustExecute(t, server, "CREATE TABLE public."+quoteIdentifier(child)+" (id integer PRIMARY KEY, parent_id integer REFERENCES public."+quoteIdentifier(parent)+"(id))")
	mustExecute(t, server, "CREATE INDEX "+quoteIdentifier(child+"_parent_idx")+" ON public."+quoteIdentifier(child)+"(parent_id)")
	mustExecute(t, server, "CREATE VIEW public."+quoteIdentifier(view)+" AS SELECT id, name FROM public."+quoteIdentifier(parent))
	if !server.mode.mysqlCompat {
		mustExecute(t, server, "CREATE FUNCTION public."+quoteIdentifier(function)+"() RETURNS text AS $$ SELECT 'dbx'; $$ LANGUAGE SQL")
	}
	mustExecute(t, server, "CREATE SCHEMA "+quoteIdentifier(searchFirst))
	mustExecute(t, server, "CREATE SCHEMA "+quoteIdentifier(searchSecond))
	mustExecute(t, server, "CREATE TABLE "+quoteIdentifier(searchSecond)+"."+quoteIdentifier(searchTable)+" (id integer PRIMARY KEY, name varchar(64))")
	if !server.mode.mysqlCompat {
		mustExecute(t, server, "SET search_path TO "+quoteIdentifier(searchFirst)+", "+quoteIdentifier(searchSecond))
		visibleColumns, err := server.getColumns("", searchTable)
		if err != nil || len(visibleColumns) != 2 || visibleColumns[0].ResolvedSchema == nil || *visibleColumns[0].ResolvedSchema != searchSecond {
			t.Fatalf("unqualified metadata did not resolve the non-first search_path schema: columns=%#v err=%v", visibleColumns, err)
		}
		mustExecute(t, server, "INSERT INTO "+quoteIdentifier(searchTable)+" VALUES (1, 'visible')")
		mustExecute(t, server, "SET search_path TO public")
	}

	tables, err := server.listTables("public", metadataListConstraints{Filter: suffix})
	if err != nil || len(tables) < 3 {
		t.Fatalf("list tables failed: count=%d err=%v", len(tables), err)
	}
	columns, err := server.getColumns("public", child)
	if err != nil || len(columns) != 2 || !columns[0].IsPrimaryKey {
		t.Fatalf("get columns failed: columns=%v err=%v", columns, err)
	}
	parentColumns, err := server.getColumns("public", parent)
	if err != nil || len(parentColumns) != 2 || parentColumns[0].Comment == nil || *parentColumns[0].Comment != "主键编号" || parentColumns[1].Comment == nil || *parentColumns[1].Comment != "客户'名称" {
		t.Fatalf("get commented columns failed: columns=%v err=%v", parentColumns, err)
	}
	ddl, err := server.getTableDDL("public", parent)
	if err != nil {
		t.Fatalf("get table DDL failed: %v", err)
	}
	qualifiedParent := quoteIdentifier("public") + "." + quoteIdentifier(parent)
	for _, expected := range []string{
		"COMMENT ON TABLE " + qualifiedParent + " IS '订单父表';",
		"COMMENT ON COLUMN " + qualifiedParent + "." + quoteIdentifier("id") + " IS '主键编号';",
		"COMMENT ON COLUMN " + qualifiedParent + "." + quoteIdentifier("name") + " IS '客户''名称';",
	} {
		if !strings.Contains(ddl, expected) {
			t.Fatalf("table DDL missing %q:\n%s", expected, ddl)
		}
	}
	indexes, err := server.listIndexes("public", child)
	if err != nil || len(indexes) < 2 {
		t.Fatalf("list indexes failed: indexes=%v err=%v", indexes, err)
	}
	foreignKeys, err := server.listForeignKeys("public", child)
	if err != nil || len(foreignKeys) != 1 || foreignKeys[0].RefTable != parent {
		t.Fatalf("list foreign keys failed: keys=%v err=%v", foreignKeys, err)
	}
	if !server.mode.mysqlCompat {
		source, err := server.getObjectSource("public", function, "FUNCTION")
		if err != nil || !strings.Contains(fmt.Sprint(source["source"]), function) {
			t.Fatalf("get function source failed: source=%v err=%v", source, err)
		}
	}

	transactionParams := map[string]json.RawMessage{
		"schema":     rawJSON("public"),
		"statements": rawJSON([]string{"INSERT INTO " + quoteIdentifier(parent) + " VALUES (1, 'one')", "INSERT INTO " + quoteIdentifier(child) + " VALUES (1, 1)"}),
	}
	if _, err := server.executeTransaction(transactionParams); err != nil {
		t.Fatal(err)
	}
	page, err := server.executeQueryPage(queryOptions{SQL: "SELECT generate_series(1, 250)", MaxRows: 250}, 100)
	if err != nil || !page.HasMore || page.SessionID == nil || len(page.Rows) != 100 {
		t.Fatalf("first page failed: page=%v err=%v", page, err)
	}
	second, err := server.fetchQueryPage(*page.SessionID, 100)
	if err != nil || !second.HasMore || len(second.Rows) != 100 {
		t.Fatalf("second page failed: page=%v err=%v", second, err)
	}
	third, err := server.fetchQueryPage(*page.SessionID, 100)
	if err != nil || third.HasMore || len(third.Rows) != 50 {
		t.Fatalf("third page failed: page=%v err=%v", third, err)
	}

	idlePage, err := server.executeQueryPage(queryOptions{SQL: "SELECT generate_series(1, 3)", MaxRows: 3, TimeoutSecs: 1}, 1)
	if err != nil || idlePage.SessionID == nil || !idlePage.HasMore || len(idlePage.Rows) != 1 {
		t.Fatalf("idle pagination first page failed: page=%v err=%v", idlePage, err)
	}
	time.Sleep(1100 * time.Millisecond)
	idleSecond, err := server.fetchQueryPage(*idlePage.SessionID, 1)
	if err != nil || !idleSecond.HasMore || len(idleSecond.Rows) != 1 {
		t.Fatalf("idle time consumed the next page timeout: page=%v err=%v", idleSecond, err)
	}
	server.closeQuerySession(*idlePage.SessionID)

	cancelStart := time.Now()
	cancelResult := make(chan error, 1)
	go func() {
		_, queryErr := server.executeQuery(queryOptions{SQL: "SELECT pg_sleep(5)", MaxRows: 1})
		cancelResult <- queryErr
	}()
	time.Sleep(200 * time.Millisecond)
	server.cancelActiveQuery()
	if queryErr := <-cancelResult; queryErr == nil {
		t.Fatal("cancel_session did not interrupt the active query")
	}
	if elapsed := time.Since(cancelStart); elapsed > 3*time.Second {
		t.Fatalf("query cancellation was too slow: %s", elapsed)
	}
	if err := server.validateConnection(); err != nil {
		t.Fatalf("connection was not reusable after cancellation: %v", err)
	}
}

// TestVastbasePackageIntegration covers the #15359 flow end to end against a
// real kernel: the package scan itself, the A-mode object tree request, the
// rebuilt DDL (which has to stay runnable), and the routine list excluding
// package members. Only Oracle-compatible databases run it; other modes skip
// because gs_package objects cannot exist there.
func TestVastbasePackageIntegration(t *testing.T) {
	host := os.Getenv("VASTBASE_TEST_HOST")
	portText := os.Getenv("VASTBASE_TEST_PORT")
	username := os.Getenv("VASTBASE_TEST_USERNAME")
	password := os.Getenv("VASTBASE_TEST_PASSWORD")
	if host == "" || portText == "" || username == "" || password == "" {
		t.Skip("Vastbase integration environment is not configured")
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	database := os.Getenv("VASTBASE_TEST_DATABASE")
	if database == "" {
		database = "postgres"
	}
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	pkg := "dbx_go_pkg_" + suffix

	server := newServer()
	cp := connectParams{
		Host: host, Port: port, Database: database, Username: username, Password: password,
		ConnectionString: fmt.Sprintf("jdbc:vastbase://%s:%d/%s", host, port, database),
	}
	if err := server.connect(cp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.disconnect() })
	t.Cleanup(func() {
		_, _ = server.executeQuery(queryOptions{SQL: "DROP PACKAGE IF EXISTS public." + pkg})
	})
	if server.mode.compatibilityMode != "oracle" {
		t.Skipf("packages only exist in Oracle-compatible databases, mode=%q", server.mode.compatibilityModeRaw)
	}

	// The package name is spelled unquoted on purpose: the A-compatibility
	// CREATE PACKAGE parser rejects quoted package names, and the generated
	// suffix is lowercase-safe. The trailing semicolon is likewise required by
	// the package grammar — the driver has to preserve it through trimming.
	mustExecute(t, server, "CREATE OR REPLACE PACKAGE public."+pkg+" AS "+
		"FUNCTION add1(n INTEGER) RETURN INTEGER; "+
		"g_const CONSTANT INTEGER := 42; "+
		"END "+pkg+";")
	mustExecute(t, server, "CREATE OR REPLACE PACKAGE BODY public."+pkg+" AS "+
		"FUNCTION add1(n INTEGER) RETURN INTEGER IS BEGIN RETURN n + g_const; END add1; "+
		"BEGIN NULL; END "+pkg+";")

	// Package scan: both the PACKAGE node and the stored PACKAGE_BODY node must
	// come back from gs_package with the schema attached.
	objects, err := server.listPackages("public")
	if err != nil {
		t.Fatalf("list packages failed: %v", err)
	}
	var spec, body bool
	for _, item := range objects {
		if item.Name != pkg || item.Schema != "public" {
			continue
		}
		switch item.ObjectType {
		case "PACKAGE":
			spec = true
		case "PACKAGE_BODY":
			body = true
		}
	}
	if !spec || !body {
		t.Fatalf("expected PACKAGE and PACKAGE_BODY nodes for %s, got %#v", pkg, objects)
	}

	// The sidebar requests packages as their own group: a package-only request
	// must return the nodes without scanning relations or routines.
	packageOnly, err := server.listObjects("public", metadataListConstraints{ObjectTypes: []string{"PACKAGE", "PACKAGE_BODY"}, Filter: pkg})
	if err != nil {
		t.Fatalf("package-only object request failed: %v", err)
	}
	if len(packageOnly) != 2 {
		t.Fatalf("expected the package and its body from a package-only request, got %#v", packageOnly)
	}

	// Routine scan must not duplicate package members at the top level.
	routines, err := server.listRoutines("public")
	if err != nil {
		t.Fatalf("list routines failed: %v", err)
	}
	for _, routine := range routines {
		if routine.Name == "add1" {
			t.Fatalf("package member add1 leaked into the top-level routine list: %#v", routine)
		}
	}

	// Source rebuild: the kernel stores fragments, the driver has to emit
	// runnable CREATE OR REPLACE statements.
	specSource, err := server.getObjectSource("public", pkg, "PACKAGE")
	if err != nil {
		t.Fatalf("get package source failed: %v", err)
	}
	specDDL, _ := specSource["source"].(string)
	if !strings.Contains(specDDL, "CREATE OR REPLACE PACKAGE public."+pkg+" ") {
		t.Fatalf("package source was not rebuilt: %q", specDDL)
	}
	bodySource, err := server.getObjectSource("public", pkg, "PACKAGE_BODY")
	if err != nil {
		t.Fatalf("get package body source failed: %v", err)
	}
	bodyDDL, _ := bodySource["source"].(string)
	if !strings.Contains(bodyDDL, "CREATE OR REPLACE PACKAGE BODY public."+pkg+" ") {
		t.Fatalf("package body source was not rebuilt: %q", bodyDDL)
	}

	// Round-trip: the rebuilt DDL has to execute on a real kernel.
	mustExecute(t, server, specDDL)
	mustExecute(t, server, bodyDDL)
	result, err := server.executeQuery(queryOptions{SQL: "SELECT public." + pkg + ".add1(1)", MaxRows: 1})
	if err != nil {
		t.Fatalf("call package function failed: %v", err)
	}
	if len(result.Rows) != 1 || len(result.Rows[0]) != 1 || fmt.Sprint(result.Rows[0][0]) != "43" {
		t.Fatalf("package function returned %#v, want 43", result.Rows)
	}
}

func TestVastbaseConstraintsIntegration(t *testing.T) {
	host := os.Getenv("VASTBASE_TEST_HOST")
	portText := os.Getenv("VASTBASE_TEST_PORT")
	username := os.Getenv("VASTBASE_TEST_USERNAME")
	password := os.Getenv("VASTBASE_TEST_PASSWORD")
	if host == "" || portText == "" || username == "" || password == "" {
		t.Skip("Vastbase integration environment is not configured")
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	databases := []string{os.Getenv("VASTBASE_TEST_DATABASE")}
	if databases[0] == "" {
		databases[0] = "postgres"
	}
	if raw := os.Getenv("VASTBASE_TEST_DATABASES"); raw != "" {
		databases = strings.FieldsFunc(raw, func(r rune) bool { return r == ',' || r == ';' })
	}
	for _, database := range databases {
		database = strings.TrimSpace(database)
		if database == "" {
			continue
		}
		t.Run(database, func(t *testing.T) {
			suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
			schema := "dbx_constraints_" + suffix
			parent := schema + ".parent"
			child := schema + ".child"
			server := newServer()
			cp := connectParams{
				Host: host, Port: port, Database: database, Username: username, Password: password,
				ConnectionString: fmt.Sprintf("jdbc:vastbase://%s:%d/%s", host, port, database),
			}
			if err := server.connect(cp); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = server.disconnect() })
			t.Cleanup(func() { _, _ = server.executeQuery(queryOptions{SQL: "DROP SCHEMA IF EXISTS " + schema + " CASCADE"}) })
			expectedModes := map[string]string{"A": "oracle", "B": "mysql", "PG": "postgres", "MSSQL": "sqlserver"}
			if expected, ok := expectedModes[server.mode.compatibilityModeRaw]; ok && server.mode.compatibilityMode != expected {
				t.Fatalf("compatibility mode %q normalized to %q, want %q", server.mode.compatibilityModeRaw, server.mode.compatibilityMode, expected)
			}

			mustExecute(t, server, "CREATE SCHEMA "+schema)
			mustExecute(t, server, "CREATE TABLE "+parent+" (id integer PRIMARY KEY, region integer, CONSTRAINT parent_pair_unique UNIQUE (id, region))")
			childID := "id integer PRIMARY KEY"
			if server.mode.sqlServerIdentity {
				childID = "id integer IDENTITY(10,2) PRIMARY KEY"
			}
			mustExecute(t, server, "CREATE TABLE "+child+" ("+childID+", parent_id integer, parent_region integer, amount integer, CONSTRAINT child_parent_fk FOREIGN KEY (parent_id, parent_region) REFERENCES "+parent+" (id, region) DEFERRABLE INITIALLY DEFERRED, CONSTRAINT child_amount_check CHECK (amount > 0))")

			constraints, err := server.listConstraints(schema, "child")
			if err != nil {
				t.Fatalf("list constraints failed in %s mode: %v", server.mode.compatibilityMode, err)
			}
			byName := map[string]constraintInfo{}
			for _, constraint := range constraints {
				byName[constraint.Name] = constraint
			}
			fk := byName["child_parent_fk"]
			if fk.ConstraintType != "FOREIGN KEY" || !fk.Enabled || !fk.Valid || !fk.Deferrable || !fk.InitiallyDeferred || !equalVastbaseStrings(fk.Columns, []string{"parent_id", "parent_region"}) || !equalVastbaseStrings(fk.RefColumns, []string{"id", "region"}) {
				t.Fatalf("foreign key metadata mismatch in %s mode: %+v", server.mode.compatibilityMode, fk)
			}
			check := byName["child_amount_check"]
			if check.ConstraintType != "CHECK" || !check.Enabled || !check.Valid || !strings.Contains(check.Definition, "amount") {
				t.Fatalf("check metadata mismatch in %s mode: %+v", server.mode.compatibilityMode, check)
			}
			if server.mode.sqlServerIdentity {
				columns, err := server.getColumns(schema, "child")
				if err != nil || len(columns) == 0 || columns[0].Extra == nil || *columns[0].Extra != "IDENTITY(10,2)" {
					t.Fatalf("SQL Server identity metadata mismatch: columns=%+v err=%v", columns, err)
				}
			}
			foreignKeys, err := server.listForeignKeys(schema, "child")
			if err != nil || len(foreignKeys) != 2 {
				t.Fatalf("foreign key listing failed in %s mode: keys=%v err=%v", server.mode.compatibilityMode, foreignKeys, err)
			}
			foreignKeyNames := map[string]struct{}{}
			for _, foreignKey := range foreignKeys {
				foreignKeyNames[foreignKey.Name] = struct{}{}
			}
			constraintForeignKeyNames := map[string]struct{}{}
			for _, constraint := range constraints {
				if constraint.ConstraintType == "FOREIGN KEY" {
					constraintForeignKeyNames[constraint.Name] = struct{}{}
				}
			}
			if len(foreignKeyNames) != len(constraintForeignKeyNames) {
				t.Fatalf("foreign-key metadata sources disagree in %s mode: constraints=%v foreign_keys=%v", server.mode.compatibilityMode, constraintForeignKeyNames, foreignKeyNames)
			}
			for name := range foreignKeyNames {
				if _, ok := constraintForeignKeyNames[name]; !ok {
					t.Fatalf("foreign-key %q missing from list_constraints in %s mode", name, server.mode.compatibilityMode)
				}
			}
			if vastbaseSupportsDisableConstraint(server.mode) {
				mustExecute(t, server, "ALTER TABLE "+child+" DISABLE CONSTRAINT child_amount_check")
				disabled, err := server.listConstraints(schema, "child")
				if err != nil {
					t.Fatalf("list disabled constraints failed in %s mode: %v", server.mode.compatibilityMode, err)
				}
				var disabledCheck constraintInfo
				found := false
				for _, constraint := range disabled {
					if constraint.Name == "child_amount_check" {
						disabledCheck = constraint
						found = true
						break
					}
				}
				if !found || disabledCheck.Enabled {
					t.Fatalf("disabled constraint state mismatch in %s mode: %+v", server.mode.compatibilityMode, disabledCheck)
				}
				mustExecute(t, server, "ALTER TABLE "+child+" ENABLE CONSTRAINT child_amount_check")
			}
		})
	}
}

func TestVastbaseCustomTypesIntegration(t *testing.T) {
	host := os.Getenv("VASTBASE_TEST_HOST")
	portText := os.Getenv("VASTBASE_TEST_PORT")
	username := os.Getenv("VASTBASE_TEST_USERNAME")
	password := os.Getenv("VASTBASE_TEST_PASSWORD")
	if host == "" || portText == "" || username == "" || password == "" {
		t.Skip("Vastbase integration environment is not configured")
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	database := os.Getenv("VASTBASE_TEST_DATABASE")
	if database == "" {
		database = "test"
	}
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	schema := "dbx_types_" + suffix
	schemaIdent := quoteIdentifier(schema)
	statusType := schemaIdent + "." + quoteIdentifier("status")
	emailDomain := schemaIdent + "." + quoteIdentifier("email")
	addressType := schemaIdent + "." + quoteIdentifier("address")
	ordersTable := schemaIdent + "." + quoteIdentifier("orders")

	server := newServer()
	cp := connectParams{
		Host: host, Port: port, Database: database, Username: username, Password: password,
		ConnectionString: fmt.Sprintf("jdbc:vastbase://%s:%d/%s", host, port, database),
	}
	if err := server.connect(cp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.disconnect() })
	t.Cleanup(func() {
		_, _ = server.executeQuery(queryOptions{SQL: "DROP SCHEMA IF EXISTS " + schemaIdent + " CASCADE"})
	})

	mustExecute(t, server, "CREATE SCHEMA "+schemaIdent)

	// Detect the compatibility mode before creating any type object: MySQL
	// compatibility mode has no pg_type catalog contract and may reject type
	// syntax, so the type feature degrades to an empty group (never an error)
	// while the plain table listing keeps working.
	if server.mode.mysqlCompat {
		mustExecute(t, server, "CREATE TABLE "+ordersTable+" (id bigint, state text, ship_to text)")
		empty, err := server.listCustomTypes(schema)
		if err != nil {
			t.Fatalf("listCustomTypes failed in mysql compat mode: %v", err)
		}
		if len(empty) != 0 {
			t.Fatalf("mysql compat mode must not list types, got %#v", empty)
		}
		typeOnly, err := server.listObjects(schema, metadataListConstraints{ObjectTypes: []string{"TYPE"}})
		if err != nil {
			t.Fatalf("listObjects([TYPE]) failed in mysql compat mode: %v", err)
		}
		if len(typeOnly) != 0 {
			t.Fatalf("mysql compat mode TYPE request must be empty, got %#v", typeOnly)
		}
		all, err := server.listObjects(schema, metadataListConstraints{})
		if err != nil {
			t.Fatalf("listObjects(all) failed in mysql compat mode: %v", err)
		}
		var sawOrders bool
		for _, item := range all {
			if item.Name == "orders" && item.ObjectType == "TABLE" {
				sawOrders = true
			}
			if item.ObjectType == "TYPE" || strings.Contains(item.ObjectType, "FUNCTION") || strings.Contains(item.ObjectType, "PROCEDURE") {
				t.Fatalf("mysql compat mode must not list types or routines: %#v", all)
			}
		}
		if !sawOrders {
			t.Fatalf("orders table missing from mysql compat listing: %#v", all)
		}
		return
	}

	mustExecute(t, server, "CREATE TYPE "+statusType+" AS ENUM ('draft', 'published')")
	mustExecute(t, server, "CREATE DOMAIN "+emailDomain+" AS text CHECK (VALUE ~ '.+@.+')")
	mustExecute(t, server, "CREATE TYPE "+addressType+" AS (city text, zip text)")
	mustExecute(t, server, "COMMENT ON TYPE "+statusType+" IS '订单状态'")
	mustExecute(t, server, "CREATE TABLE "+ordersTable+" (id bigint, state "+statusType+", ship_to "+addressType+")")

	customTypes, err := server.listCustomTypes(schema)
	if err != nil {
		t.Fatalf("listCustomTypes failed: %v", err)
	}
	typeNames := make(map[string]string, len(customTypes))
	for _, item := range customTypes {
		comment := ""
		if item.Comment != nil {
			comment = *item.Comment
		}
		typeNames[item.Name] = comment
	}
	if len(customTypes) != 3 {
		t.Fatalf("expected exactly the 3 user-created types, got %#v", customTypes)
	}
	for _, name := range []string{"status", "email", "address"} {
		if _, ok := typeNames[name]; !ok {
			t.Fatalf("user-created type %q missing from listing: %#v", name, customTypes)
		}
	}
	if _, ok := typeNames["orders"]; ok {
		t.Fatalf("relation auto-generated row type leaked into type listing: %#v", customTypes)
	}
	for _, name := range []string{"_status", "_email", "_address"} {
		if _, ok := typeNames[name]; ok {
			t.Fatalf("auto-generated array type %q leaked into type listing: %#v", name, customTypes)
		}
	}
	if comment := typeNames["status"]; comment != "订单状态" {
		t.Fatalf("type comment was lost: got %q, want %q", comment, "订单状态")
	}
	for _, item := range customTypes {
		if item.ObjectType != "TYPE" {
			t.Fatalf("type object_type was lost: %#v", item)
		}
	}

	// A dedicated TYPE request must return only types.
	// The sidebar type group sends TYPE together with the TYPE_BODY companion kind.
	for _, objectTypes := range [][]string{{"TYPE"}, {"TYPE", "TYPE_BODY"}} {
		onlyTypes, err := server.listObjects(schema, metadataListConstraints{ObjectTypes: objectTypes})
		if err != nil {
			t.Fatalf("listObjects(%v) failed: %v", objectTypes, err)
		}
		if len(onlyTypes) != 3 {
			t.Fatalf("listObjects(%v) must return only the 3 types: %#v", objectTypes, onlyTypes)
		}
		for _, item := range onlyTypes {
			if item.ObjectType != "TYPE" {
				t.Fatalf("listObjects(%v) returned a non-type: %#v", objectTypes, onlyTypes)
			}
		}
	}

	// The unfiltered object list keeps the table and the types, and never
	// exposes the array companions or the relation row type.
	all, err := server.listObjects(schema, metadataListConstraints{})
	if err != nil {
		t.Fatalf("listObjects(all) failed: %v", err)
	}
	var sawOrders bool
	for _, item := range all {
		if item.Name == "orders" && item.ObjectType == "TABLE" {
			sawOrders = true
		}
		if strings.HasPrefix(item.Name, "_") {
			t.Fatalf("auto-generated array type leaked into object list: %#v", all)
		}
	}
	if !sawOrders {
		t.Fatalf("orders table missing from object list: %#v", all)
	}
}

func TestVastbaseCustomTypeDetailsIntegration(t *testing.T) {
	host := os.Getenv("VASTBASE_TEST_HOST")
	portText := os.Getenv("VASTBASE_TEST_PORT")
	username := os.Getenv("VASTBASE_TEST_USERNAME")
	password := os.Getenv("VASTBASE_TEST_PASSWORD")
	if host == "" || portText == "" || username == "" || password == "" {
		t.Skip("Vastbase integration environment is not configured")
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	database := os.Getenv("VASTBASE_TEST_DATABASE")
	if database == "" {
		database = "test"
	}
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	schema := "dbx_details_" + suffix
	schemaIdent := quoteIdentifier(schema)
	statusType := schemaIdent + "." + quoteIdentifier("status")
	emailDomain := schemaIdent + "." + quoteIdentifier("email")
	addressType := schemaIdent + "." + quoteIdentifier("address")
	priceRangeType := schemaIdent + "." + quoteIdentifier("price_range")
	ordersTable := schemaIdent + "." + quoteIdentifier("orders")

	server := newServer()
	cp := connectParams{
		Host: host, Port: port, Database: database, Username: username, Password: password,
		ConnectionString: fmt.Sprintf("jdbc:vastbase://%s:%d/%s", host, port, database),
	}
	if err := server.connect(cp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.disconnect() })
	t.Cleanup(func() {
		_, _ = server.executeQuery(queryOptions{SQL: "DROP SCHEMA IF EXISTS " + schemaIdent + " CASCADE"})
	})

	mustExecute(t, server, "CREATE SCHEMA "+schemaIdent)

	// MySQL compatibility mode has no pg_type contract; details must return an
	// explicit unsupported error instead of executing PG catalog SQL.
	if server.mode.mysqlCompat {
		if _, err := server.getTypeDetails(schema, "status"); err == nil || !strings.Contains(err.Error(), "MySQL compatibility mode") {
			t.Fatalf("expected MySQL compat rejection, got %v", err)
		}
		return
	}

	mustExecute(t, server, "CREATE TYPE "+statusType+" AS ENUM ('draft', 'published', '已归档')")
	mustExecute(t, server, "CREATE DOMAIN "+emailDomain+" AS text DEFAULT '' CHECK (VALUE <> '')")
	mustExecute(t, server, "CREATE TYPE "+addressType+" AS (city text, zip numeric(6))")
	mustExecute(t, server, "COMMENT ON TYPE "+addressType+" IS 'shipping address'")
	mustExecute(t, server, "COMMENT ON COLUMN "+addressType+".city IS 'city name'")
	mustExecute(t, server, "CREATE TYPE "+priceRangeType+" AS RANGE (subtype = numeric)")
	mustExecute(t, server, "CREATE TABLE "+ordersTable+" (state "+statusType+", address "+addressType+")")

	status, err := server.getTypeDetails(schema, "status")
	if err != nil {
		t.Fatalf("getTypeDetails(status) failed: %v", err)
	}
	if status.Kind != customTypeKindEnum || len(status.Members) != 3 || status.Members[0].EnumValue == nil || *status.Members[0].EnumValue != "draft" || status.Members[2].EnumValue == nil || *status.Members[2].EnumValue != "已归档" {
		t.Fatalf("unexpected enum details: %+v", status)
	}
	if status.DDL == nil || !status.DDL.Complete || !strings.Contains(status.DDL.SQL, "AS ENUM ('draft', 'published', '已归档')") {
		t.Fatalf("unexpected enum DDL: %+v", status.DDL)
	}

	email, err := server.getTypeDetails(schema, "email")
	if err != nil {
		t.Fatalf("getTypeDetails(email) failed: %v", err)
	}
	if email.Kind != customTypeKindDomain || email.Properties.BaseType == nil || *email.Properties.BaseType != "text" || len(email.Properties.DomainConstraints) == 0 {
		t.Fatalf("unexpected domain details: %+v", email)
	}

	address, err := server.getTypeDetails(schema, "address")
	if err != nil {
		t.Fatalf("getTypeDetails(address) failed: %v", err)
	}
	if address.Kind != customTypeKindComposite || len(address.Members) != 2 || address.Members[0].Name != "city" || address.Members[0].Comment == nil || *address.Members[0].Comment != "city name" {
		t.Fatalf("unexpected composite details: %+v", address)
	}

	priceRange, err := server.getTypeDetails(schema, "price_range")
	if err != nil {
		t.Fatalf("getTypeDetails(price_range) failed: %v", err)
	}
	if priceRange.Kind != customTypeKindRange || priceRange.Properties.RangeSubtype == nil || *priceRange.Properties.RangeSubtype != "numeric" {
		t.Fatalf("unexpected range details: %+v", priceRange)
	}

	if _, err := server.getTypeDetails(schema, "orders"); err == nil || !strings.Contains(err.Error(), "row type") {
		t.Fatalf("relation row type must be rejected, got %v", err)
	}
	if _, err := server.getTypeDetails(schema, "_status"); err == nil || !strings.Contains(err.Error(), "array companion") {
		t.Fatalf("array companion must be rejected, got %v", err)
	}
}

func rawJSON(value any) json.RawMessage {
	data, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	return json.RawMessage(data)
}

func mustExecute(t *testing.T, server *server, statement string) {
	t.Helper()
	if _, err := server.executeQuery(queryOptions{SQL: statement}); err != nil {
		t.Fatalf("execute %q: %v", statement, err)
	}
}
