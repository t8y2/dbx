package main

import (
	"database/sql/driver"
	"strings"
	"testing"
)

func TestLinkedSTGeometryQueriesRemoteDictionary(t *testing.T) {
	for _, tc := range []struct {
		query, dictionary, projection string
		args                          []driver.Value
	}{
		{"SELECT* FROM t_sde@db1", "FROM USER_TAB_COLUMNS@db1", `SELECT "ID", CASE WHEN "G" IS NULL THEN NULL ELSE '<ST_GEOMETRY>' END AS "G" FROM t_sde@db1`, []driver.Value{"T_SDE"}},
		{`SELECT t.G AS shape FROM "Owner"."Table"@db.example.com t`, "FROM ALL_TAB_COLUMNS@db.example.com", `SELECT CASE WHEN t."G" IS NULL THEN NULL ELSE '<ST_GEOMETRY>' END AS shape FROM "Owner"."Table"@db.example.com t`, []driver.Value{"Owner", "Table"}},
	} {
		t.Run(tc.query, func(t *testing.T) {
			columns, row := []string{"shape"}, []driver.Value{"<ST_GEOMETRY>"}
			if len(tc.args) == 1 {
				columns, row = []string{"ID", "G"}, []driver.Value{int64(8), "<ST_GEOMETRY>"}
			}
			db, _ := openOracleViewSourceTestDB(t, []oracleViewSourceQueryStep{
				{queryContains: tc.query, args: []driver.Value{}, panicText: "cannot decode linked SDE type"},
				{queryContains: tc.dictionary, args: tc.args, columns: []string{"COLUMN_NAME", "DATA_TYPE", "DATA_TYPE_OWNER", "COLUMN_ID"}, rows: [][]driver.Value{{"ID", "NUMBER", nil, int64(1)}, {"G", "ST_GEOMETRY", "SDE", int64(2)}, {"SECRET", "VARCHAR2", nil, nil}}},
				{queryContains: tc.projection, args: []driver.Value{}, columns: columns, rows: [][]driver.Value{row}},
			})
			s := newServer()
			s.db = db
			result, err := s.executeSelect(tc.query, 10, 0, false)
			if err != nil || len(result.Rows) != 1 || len(result.Columns) != len(columns) || result.Rows[0][len(columns)-1] != "<ST_GEOMETRY>" || len(columns) == 2 && result.Rows[0][0] != int64(8) {
				t.Fatalf("result = %+v, err = %v", result, err)
			}
		})
	}
}

func TestOracleLinkedTableRejectsIncompleteLink(t *testing.T) {
	for _, suffix := range []string{"@", "@!", "@db.", "@db..com", "@db@", "@db@@name", "@db@local@extra", `@"unfinished`} {
		if _, ok := parseSingleOracleTableRef("t" + suffix); ok {
			t.Fatalf("accepted incomplete link %q", suffix)
		}
	}
}

func TestLinkedSTGeometryMustNotCollapseDistinctRows(t *testing.T) {
	columns := fakeOracleColumnLoader([]oracleColumnMeta{{Name: "G", DataType: "ST_GEOMETRY", DataTypeOwner: "SDE", GeometryPlaceholder: true}})
	for _, input := range []string{
		"SELECT DISTINCT g FROM test_lobs@db",
		"SELECT /*+ hint */ DISTINCT * FROM test_lobs@db",
		"SELECT UNIQUE g FROM test_lobs@db",
		"SELECT DISTINCT * FROM (SELECT g FROM test_lobs@db)",
		"SELECT COUNT(DISTINCT g) FROM (SELECT g FROM test_lobs@db)",
		"SELECT g FROM (SELECT g FROM test_lobs@db) GROUP BY g",
		"SELECT * FROM (SELECT g FROM test_lobs@db) UNION SELECT g FROM t",
		"(SELECT g FROM test_lobs@db) MINUS (SELECT g FROM test_lobs@db)",
		"SELECT * FROM (SELECT g FROM test_lobs@db) INTERSECT SELECT g FROM t",
		"SELECT seq.NEXTVAL, g FROM test_lobs@db",
	} {
		for _, preview := range []bool{true, false} {
			got, err := rewriteOracleSelectSQL(input, columns, preview)
			if err != nil || got != input {
				t.Errorf("preview=%t: unsafe rewrite %q => %q, err=%v", preview, input, got, err)
			}
		}
	}
	query := `SELECT g AS "DISTINCT" FROM test_lobs@db WHERE label = 'UNION' /* MINUS */`
	if got, err := rewriteOracleSelectSQL(query, columns, false); err != nil || got == query {
		t.Errorf("quoted text must not suppress the rewrite: %q, err=%v", got, err)
	}
}

func TestOracleQualifiedLinkAndStarModifier(t *testing.T) {
	for _, tail := range []string{"", " t", "/* comment */ t", "/* comment */ t  ", " WHERE 1=1"} {
		ref, ok := parseSingleOracleTableRef("emp@hq.example.com@hq_1" + tail)
		if !ok || ref.Link != "@hq.example.com@hq_1" || (strings.Contains(tail, " t") && ref.AliasText != "t") {
			t.Fatalf("incorrect link for tail %q: %+v", tail, ref)
		}
	}
	columns := fakeOracleColumnLoader([]oracleColumnMeta{{Name: "G", DataType: "ST_GEOMETRY", DataTypeOwner: "SDE", GeometryPlaceholder: true}})
	got, err := rewriteOracleSelectSQL("SELECT ALL* FROM test_lobs@db", columns, false)
	if err != nil || got != `SELECT ALL CASE WHEN "G" IS NULL THEN NULL ELSE '<ST_GEOMETRY>' END AS "G" FROM test_lobs@db` {
		t.Fatalf("unexpected projection: %s (%v)", got, err)
	}
}
