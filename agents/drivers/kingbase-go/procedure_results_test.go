package main

import (
	"context"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"reflect"
	"testing"
)

// Like gokb, only expose the next RowDescription once the preceding
// result was drained, even if the client has already reached maxRows.
type procedureRows struct{ *procTestRows }

func (r procedureRows) NextResultSet() error {
	if r.currentRow < len(r.sets[r.currentSet].rows) {
		return errors.New("unread procedure rows")
	}
	return r.procTestRows.NextResultSet()
}

func TestProcedureAllResults(t *testing.T) {
	for _, tc := range []struct {
		sql  string
		fail bool
	}{
		{"CALL run_proc()", false}, {"EXEC run_proc", false}, {"EXECUTE run_proc", true},
	} {
		t.Run(tc.sql, func(t *testing.T) {
			rows := &procTestRows{sets: []procTestResultSet{
				{},
				{columns: []string{"id"}, columnTypes: []string{"INT4"}, rows: [][]driver.Value{{int64(1)}, {int64(2)}, {int64(3)}}},
				{},
				{columns: []string{"empty"}, columnTypes: []string{"VARCHAR"}},
				{columns: []string{"name", "n"}, columnTypes: []string{"VARCHAR", "INT8"}, rows: [][]driver.Value{{"ok", int64(4)}}},
				{},
			}}
			if tc.fail {
				rows.closeErr = errors.New("failure after last result")
			}
			state := &procTestDriverState{queryFn: func(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
				return procedureRows{rows}, nil
			}}
			srv, db := openProcTestServer(t, state)
			sql, _ := json.Marshal(tc.sql)
			result, _, err := srv.dispatch("execute_query", map[string]json.RawMessage{"sql": sql, "returnAllResults": []byte("true"), "maxRows": []byte("1")})
			if len(state.queries) != 1 || rows.closeCalls != 1 || db.Stats().InUse != 0 {
				t.Fatalf("queries=%v close=%d", state.queries, rows.closeCalls)
			}
			if tc.fail {
				if !errors.Is(err, rows.closeErr) {
					t.Fatalf("late failure = %v", err)
				}
				return
			}
			sets, ok := result.([]queryResult)
			if err != nil || !ok || len(sets) != 3 {
				t.Fatalf("results=%#v error=%v", result, err)
			}
			if !sets[0].Truncated || len(sets[0].Rows) != 1 || sets[0].Rows[0][0] != int64(1) || len(sets[1].Rows) != 0 || sets[1].Columns[0] != "empty" ||
				!reflect.DeepEqual(sets[2].ColumnTypes, []string{"character varying", "bigint"}) || !reflect.DeepEqual(sets[2].Rows, [][]any{{"ok", int64(4)}}) {
				t.Fatalf("results=%#v", sets)
			}
		})
	}
}

func TestProcedureAllResultsWithoutColumns(t *testing.T) {
	state := &procTestDriverState{queryFn: func(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
		return &procTestRows{sets: []procTestResultSet{{}, {}}}, nil
	}}
	srv, _ := openProcTestServer(t, state)
	result, _, err := srv.dispatch("execute_query", map[string]json.RawMessage{"sql": []byte(`"CALL cleanup()"`), "returnAllResults": []byte("true")})
	sets, ok := result.([]queryResult)
	if err != nil || !ok || len(sets) != 1 || sets[0].Columns == nil || sets[0].Rows == nil || len(sets[0].Rows) != 0 {
		t.Fatalf("result=%#v err=%v", result, err)
	}
}
