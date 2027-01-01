package main

import (
	"database/sql/driver"
	"errors"
	"strings"
	"testing"
)

func TestOracleMalformedDateRetriesTextProjection(t *testing.T) {
	for _, paged := range []bool{true, false} {
		t.Run(map[bool]string{true: "paged", false: "ordinary"}[paged], func(t *testing.T) {
			const query = "SELECT * FROM DBX.BAD_DATES"
			db, script := openOracleViewSourceTestDB(t, []oracleViewSourceQueryStep{
				{queryContains: query, args: []driver.Value{}, err: errors.New("abnormal data representation for date")},
				{queryContains: "FROM ALL_TAB_COLUMNS", args: []driver.Value{"DBX", "BAD_DATES"}, columns: []string{"COLUMN_NAME", "DATA_TYPE", "DATA_TYPE_OWNER", "COLUMN_ID"}, rows: [][]driver.Value{{"ID", "NUMBER", nil, int64(1)}, {"CREATED", "DATE", nil, int64(2)}, {"SECRET", "VARCHAR2", nil, nil}}},
				{queryContains: `SELECT "ID", CASE WHEN "CREATED" IS NULL THEN NULL WHEN VSIZE("CREATED") <> 7 THEN '<invalid DATE: ' || DUMP("CREATED", 16) || '>' ELSE TO_CHAR("CREATED", 'YYYY-MM-DD"T"HH24:MI:SS') END AS "CREATED" FROM DBX.BAD_DATES`, args: []driver.Value{}, columns: []string{"ID", "CREATED"}, rows: [][]driver.Value{{int64(1), nil}, {int64(2), "2026-01-02T03:04:05"}, {int64(3), "<invalid DATE: Typ=12 Len=1: 0>"}}},
			})
			s := newServer()
			s.db = db
			var rows [][]any
			if paged {
				result, err := s.executeQueryPageWithoutOutput(queryOptions{SQL: query}, 100)
				if err != nil {
					t.Fatal(err)
				}
				rows = result.Rows
			} else {
				result, err := s.executeQueryWithoutOutput(queryOptions{SQL: query})
				if err != nil {
					t.Fatal(err)
				}
				rows = result.Rows
			}
			if script.next != 3 || len(rows) != 3 || rows[0][1] != nil || rows[1][1] != "2026-01-02T03:04:05" || rows[2][1] != "<invalid DATE: Typ=12 Len=1: 0>" {
				t.Fatalf("got rows %#v, calls=%d", rows, script.next)
			}
		})
	}
}

func TestOracleMalformedDateRetryBoundaries(t *testing.T) {
	columns := fakeOracleColumnLoader([]oracleColumnMeta{{Name: "D", DataType: "DATE"}, {Name: "T", DataType: "TIMESTAMP"}})
	err := errors.New("abnormal data representation for date")
	sql, ok := oraclePagedRetrySQL(`SELECT d.D AS info,d.T FROM dbx.test_lobs d`, columns, err)
	if !ok || !strings.Contains(sql, `DUMP(d."D", 16)`) || !strings.Contains(sql, `END AS info, d.T FROM dbx.test_lobs d`) {
		t.Fatalf("sql=%s", sql)
	}
	if _, ok := oraclePagedRetrySQL("SELECT T FROM DBX.TEST_LOBS", columns, err); ok {
		t.Fatal("must not replay a query that does not project a DATE")
	}
	if _, ok := oraclePagedRetrySQL("SELECT * FROM DBX.TEST_LOBS", columns, errors.New("TTC error: received code 7")); ok {
		t.Fatal("unrelated errors must not convert DATE fields")
	}
}

func TestOracleMalformedDateOnlyReplaysPlainColumnReads(t *testing.T) {
	columns := fakeOracleColumnLoader([]oracleColumnMeta{{Name: "D", DataType: "DATE"}, {Name: "T", DataType: "TIMESTAMP"}})
	decodeErr := errors.New("abnormal data representation for date")
	for _, input := range []string{
		"SELECT * FROM (SELECT d FROM test_lobs) WHERE d < DATE '2020-01-01'",
		"SELECT * FROM (SELECT d FROM test_lobs) t GROUP BY d",
		"SELECT * FROM (SELECT d FROM test_lobs) UNION SELECT d FROM test_lobs",
		"SELECT * FROM (SELECT d FROM test_lobs) WHERE d IN (SELECT d FROM test_lobs)",
		"SELECT * FROM (SELECT d FROM test_lobs) x WHERE EXISTS (SELECT d FROM test_lobs)",
		"SELECT seq.NEXTVAL, d FROM test_lobs",
		"SELECT seq.NEXTVAL, d FROM test_lobs seq",
		"SELECT log_access(), d FROM test_lobs",
		"SELECT log_access, d FROM test_lobs",
		"SELECT d FROM test_lobs t WHERE log_access() = 1",
		"SELECT d FROM test_lobs FOR /*comment*/ UPDATE",
		"SELECT d FROM test_lobs t FOR -- comment\n UPDATE",
		"SELECT DISTINCT d FROM test_lobs",
		"SELECT d FROM test_lobs@remote",
		"SELECT d FROM test_lobs; SELECT * FROM test_lobs",
	} {
		if retry, ok := oraclePagedRetrySQL(input, columns, decodeErr); ok {
			t.Errorf("unexpected replay of %s: %s", input, retry)
		}
	}
	if retry, ok := oraclePagedRetrySQL("SELECT* FROM test_lobs", columns, decodeErr); !ok || !strings.HasPrefix(retry, "SELECT CASE ") {
		t.Fatalf("expected a separator before CASE: %s", retry)
	}
	query := "SELECT v.* FROM (SELECT * FROM (SELECT d FROM test_lobs)) v;"
	if retry, ok := oraclePagedRetrySQL(query, columns, decodeErr); !ok || strings.Count(retry, "DUMP(") != 1 {
		t.Fatalf("expected only the inner result to be rewritten: %s", retry)
	}
	for _, sql := range []string{"SELECT d FROM test_lobs FOR /*comment*/ UPDATE", "SELECT d FROM test_lobs FOR -- comment\n UPDATE"} {
		if !oracleSQLLocksRows(sql) {
			t.Errorf("missed locking statement %s", sql)
		}
	}
}

func TestOracleMalformedDateDoesNotReplaySequence(t *testing.T) {
	for _, paged := range []bool{true, false} {
		t.Run(map[bool]string{true: "paged", false: "ordinary"}[paged], func(t *testing.T) {
			const query = "SELECT seq.NEXTVAL, d FROM DBX.TEST_LOBS"
			decodeErr := errors.New("abnormal data representation for date")
			db, script := openOracleViewSourceTestDB(t, []oracleViewSourceQueryStep{
				{queryContains: query, args: []driver.Value{}, err: decodeErr},
				{queryContains: "FROM ALL_TAB_COLUMNS", args: []driver.Value{"DBX", "TEST_LOBS"}, columns: []string{"COLUMN_NAME", "DATA_TYPE", "DATA_TYPE_OWNER", "COLUMN_ID"}, rows: [][]driver.Value{{"D", "DATE", nil, int64(1)}}},
			})
			s := newServer()
			s.db = db
			var err error
			if paged {
				_, err = s.executeQueryPageWithoutOutput(queryOptions{SQL: query}, 100)
			} else {
				_, err = s.executeQueryWithoutOutput(queryOptions{SQL: query})
			}
			if err == nil || !strings.Contains(err.Error(), decodeErr.Error()) || script.next != 1 {
				t.Fatalf("paged=%v: calls=%d, err=%v", paged, script.next, err)
			}
		})
	}
}

// Match build_rownum_table_select_sql in dbx-sql-dialect. The bounds
// and outer projections must be preserved byte for byte on retry.
func TestOracleMalformedDateTablePages(t *testing.T) {
	columns := fakeOracleColumnLoader([]oracleColumnMeta{{Name: "ID", DataType: "NUMBER"}, {Name: "D", DataType: "DATE"}})
	decodeErr := errors.New("abnormal data representation for date")
	const inner = `SELECT "ID", "D" FROM "APP"."TEST_LOBS"`
	const first = `SELECT "ID", "D" FROM (` + inner + `) WHERE ROWNUM <= 100`
	const next = `SELECT "ID", "D" FROM (SELECT dbx_inner.*, ROWNUM AS "__dbx_row_num" FROM (` + inner + `) dbx_inner WHERE ROWNUM <= 200) WHERE "__dbx_row_num" > 100`
	const rowID = `SELECT "__DBX_ROWID", "ID", "D" FROM (SELECT ROWIDTOCHAR(t.ROWID) AS "__DBX_ROWID", t.* FROM "APP"."TEST_LOBS" t) WHERE ROWNUM <= 100`
	for _, query := range []string{first, next, rowID, `SELECT * FROM (SELECT * FROM "APP"."TEST_LOBS") WHERE ROWNUM <= 10;`} {
		retry, ok := oraclePagedRetrySQL(query, columns, decodeErr)
		if !ok || strings.Count(retry, "DUMP(") != 1 || !strings.HasSuffix(retry, query[strings.LastIndex(query, ") WHERE "):]) {
			t.Errorf("page was not preserved: %s => %s", query, retry)
		}
		if query == next && (!strings.Contains(retry, `dbx_inner WHERE ROWNUM <= 200`) || !strings.HasPrefix(retry, query[:strings.Index(query, inner)])) {
			t.Errorf("lost inner limit or projection: %s", retry)
		}
		if query == rowID && !strings.Contains(retry, `ROWIDTOCHAR(t.ROWID) AS "__DBX_ROWID"`) {
			t.Errorf("lost row identity: %s", retry)
		}
	}
	for _, query := range []string{
		first + " OR audit() = 1", first + "; DELETE FROM t", strings.Replace(first, "100", "seq.NEXTVAL", 1),
		strings.Replace(first, inner, inner+" WHERE audit() = 1", 1),
		strings.Replace(first, `"ID"`, "log_access()", 1),
		strings.Replace(first, inner, `SELECT seq.NEXTVAL, "D" FROM "APP"."TEST_LOBS"`, 1),
		strings.Replace(next, "dbx_inner.*", "seq.NEXTVAL, dbx_inner.*", 1),
		strings.Replace(next, "200", "200 AND log_access() = 1", 1),
		strings.Replace(rowID, "ROWIDTOCHAR", "log_access", 1),
	} {
		if retry, ok := oraclePagedRetrySQL(query, columns, decodeErr); ok {
			t.Errorf("unexpected retry: %s", retry)
		}
	}
}

func TestOracleDateRetryHonorsInvisibleColumns(t *testing.T) {
	columns := fakeOracleColumnLoader([]oracleColumnMeta{
		{Name: "D", DataType: "DATE"},
		{Name: "INTERNAL_DATE", DataType: "DATE", Invisible: true},
	})
	for _, query := range []string{"SELECT * FROM test_lobs", "SELECT t.* FROM test_lobs t", "SELECT * FROM (SELECT * FROM test_lobs) WHERE ROWNUM <= 10"} {
		retry, ok := oraclePagedRetrySQL(query, columns, errors.New("abnormal data representation for date"))
		if !ok || strings.Contains(retry, "INTERNAL_DATE") || !strings.Contains(retry, "DUMP(") {
			t.Errorf("wildcard changed visibility: %q", retry)
		}
	}
	retry, ok := oraclePagedRetrySQL("SELECT internal_date FROM test_lobs", columns, errors.New("abnormal data representation for date"))
	if !ok || !strings.Contains(retry, `DUMP("INTERNAL_DATE"`) {
		t.Errorf("explicit invisible column was dropped: %q", retry)
	}
}
