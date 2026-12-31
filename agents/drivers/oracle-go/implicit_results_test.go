package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"io"
	"testing"
)

const implicitBlock = "DECLARE c SYS_REFCURSOR; BEGIN OPEN c FOR SELECT 1 FROM dual; SYS.DBMS_SQL /* x */ .RETURN_RESULT(c); END;"

func TestImplicitResultIsQueriedOnlyOnce(t *testing.T) {
	for _, paged := range []bool{false, true} {
		t.Run(map[bool]string{false: "ordinary", true: "page"}[paged], func(t *testing.T) {
			db, drv := openOracleDBMSOutputTestDB(t)
			s := newServer()
			s.db = db
			sql, _ := json.Marshal(implicitBlock + "\n/")
			method := "execute_query"
			if paged {
				method = "execute_query_page"
			}
			result, _, err := s.dispatch(method, map[string]json.RawMessage{"sql": sql, "maxRows": []byte("2"), "returnAllResults": []byte("true")})
			if err != nil {
				t.Fatal(err)
			}
			if len(drv.queryContexts) != 1 || len(drv.statements) != 1 || drv.statements[0] != implicitBlock {
				t.Fatalf("executions=%v, queries=%d", drv.statements, len(drv.queryContexts))
			}
			if paged {
				page := result.(queryPageResult)
				if len(page.Rows) != 2 || !page.Truncated || page.HasMore || page.SessionID != nil {
					t.Fatalf("page=%+v", page)
				}
			} else {
				sets, ok := result.([]queryResult)
				if !ok || len(sets) != 1 || len(sets[0].Rows) != 2 || !sets[0].Truncated || sets[0].Rows[1][0] != int64(2) {
					t.Fatalf("result=%#v", result)
				}
			}
		})
	}
}

func TestOracleImplicitResultBlockClassification(t *testing.T) {
	for _, sql := range []string{implicitBlock, "-- hint\nBEGIN dbms_sql.return_result(c); END;", `BEGIN "SYS"."DBMS_SQL"."RETURN_RESULT"(c); END;`} {
		if !oracleImplicitResultBlock(sql, false) {
			t.Errorf("missed %s", sql)
		}
	}
	for _, sql := range []string{`BEGIN dbms_output.put_line('dbms_sql.return_result(c)'); END;`, `BEGIN x := q'[it's dbms_sql.return_result(c)]'; END;`, `BEGIN /*dbms_sql.return_result(c);*/ null; END;`, `CREATE PROCEDURE p IS BEGIN dbms_sql.return_result(c); END;`, `BEGIN mydbms_sql.return_result(c); END;`} {
		if oracleImplicitResultBlock(sql, false) {
			t.Errorf("unexpected query path for %s", sql)
		}
	}
}

type implicitRowsDriver struct{ rows *implicitTestRows }

func (d implicitRowsDriver) Open(string) (driver.Conn, error) {
	return &implicitTestConn{rows: d.rows}, nil
}

type implicitTestConn struct {
	oracleViewSourceConn
	rows *implicitTestRows
}

func (c *implicitTestConn) QueryContext(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
	c.rows.calls++
	return c.rows, nil
}

type implicitTestRows struct {
	sets               []oracleDBMSOutputRows
	set, calls, closed int
	lateErr            error
}

func (r *implicitTestRows) Columns() []string              { return r.sets[r.set].Columns() }
func (r *implicitTestRows) Next(dest []driver.Value) error { return r.sets[r.set].Next(dest) }
func (r *implicitTestRows) Close() error                   { r.closed++; return r.lateErr }
func (r *implicitTestRows) HasNextResultSet() bool         { return r.set+1 < len(r.sets) }
func (r *implicitTestRows) NextResultSet() error {
	if !r.HasNextResultSet() {
		return io.EOF
	}
	r.set++
	return nil
}

func TestOracleProcedureReturnsImplicitResultsWithoutReplay(t *testing.T) {
	for _, sqlText := range []string{"BEGIN pkg.run(); END;", "CALL pkg.run()", "EXEC pkg.run", "EXECUTE pkg.run()", "DECLARE x NUMBER; BEGIN pkg.run(x); END;"} {
		t.Run(sqlText, func(t *testing.T) {
			for _, hasResults := range []bool{true, false} {
				t.Run(map[bool]string{true: "results", false: "no_cursors"}[hasResults], func(t *testing.T) {
					rows := &implicitTestRows{sets: []oracleDBMSOutputRows{{}}}
					if hasResults {
						rows.sets = []oracleDBMSOutputRows{
							{columns: []string{"first"}, values: [][]driver.Value{{int64(1)}}},
							{columns: []string{"last"}, values: [][]driver.Value{{int64(2)}}},
						}
					}
					sql.Register(t.Name(), implicitRowsDriver{rows})
					db, err := sql.Open(t.Name(), "")
					if err != nil {
						t.Fatal(err)
					}
					defer db.Close()
					s := newServer()
					s.db = db
					result, err := s.executeQueryWithoutOutput(queryOptions{SQL: sqlText, ReturnAllResults: true})
					if err != nil || rows.calls != 1 || rows.closed != 1 || db.Stats().InUse != 0 {
						t.Fatalf("calls=%d closed=%d inUse=%d error=%v", rows.calls, rows.closed, db.Stats().InUse, err)
					}
					if hasResults {
						if len(result.implicitResults) != 1 || result.Rows[0][0] != int64(1) || result.implicitResults[0].Rows[0][0] != int64(2) {
							t.Fatalf("result=%+v", result)
						}
					} else if len(result.implicitResults) != 0 || len(result.Columns) != 0 || len(result.Rows) != 0 {
						t.Fatalf("expected an empty result, got %+v", result)
					}
				})
			}
		})
	}
}

func TestOracleImplicitMultipleSets(t *testing.T) {
	for _, late := range []bool{false, true} {
		t.Run(map[bool]string{false: "results", true: "late_error"}[late], func(t *testing.T) {
			rows := &implicitTestRows{sets: []oracleDBMSOutputRows{
				{},
				{columns: []string{"first"}, values: [][]driver.Value{{int64(1)}, {int64(2)}}},
				{columns: []string{"empty"}},
				{columns: []string{"a", "b"}, values: [][]driver.Value{{"A", nil}}},
			}}
			if late {
				rows.lateErr = errors.New("last cursor failed")
			}
			sql.Register(t.Name(), implicitRowsDriver{rows})
			db, err := sql.Open(t.Name(), "")
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			s := newServer()
			s.db = db
			result, err := s.executeQueryWithoutOutput(queryOptions{SQL: implicitBlock, MaxRows: 1, ReturnAllResults: true})
			if rows.calls != 1 || rows.closed != 1 || db.Stats().InUse != 0 {
				t.Fatalf("calls=%d closed=%d", rows.calls, rows.closed)
			}
			if late {
				if !errors.Is(err, rows.lateErr) {
					t.Fatalf("late error = %v", err)
				}
				return
			}
			if err != nil || !result.Truncated || len(result.implicitResults) != 2 || len(result.implicitResults[0].Rows) != 0 || result.implicitResults[1].Rows[0][0] != "A" {
				t.Fatalf("result=%+v err=%v", result, err)
			}
		})
	}
}
