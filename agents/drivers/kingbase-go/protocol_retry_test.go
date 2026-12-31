package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"net"
	"strings"
	"testing"
	"time"

	"gitea.com/kingbase/gokb"
)

// Feed the actual gokb decoder a series of backend responses. Each dial
// represents a new physical session, even though the pool size is one.
type sequenceConnector struct {
	responses []string
	opened    int
}

func (c *sequenceConnector) Driver() driver.Driver { return &gokb.Driver{} }
func (c *sequenceConnector) Connect(context.Context) (driver.Conn, error) {
	return gokb.DialOpen(c, "sslmode=disable user=test password=unused")
}

func (c *sequenceConnector) Dial(_, _ string) (net.Conn, error) {
	if c.opened >= len(c.responses) {
		return nil, errors.New("unexpected dial")
	}
	response := c.responses[c.opened]
	c.opened++
	return &sequenceWire{reader: strings.NewReader(ready + response)}, nil
}
func (c *sequenceConnector) DialTimeout(network, address string, _ time.Duration) (net.Conn, error) {
	return c.Dial(network, address)
}

type sequenceWire struct {
	net.Conn
	reader *strings.Reader
}

func (c *sequenceWire) Read(b []byte) (int, error) { return c.reader.Read(b) }
func (*sequenceWire) Write(b []byte) (int, error)  { return len(b), nil }
func (*sequenceWire) Close() error                 { return nil }

const (
	ready           = "Z\x00\x00\x00\x05I"
	commandComplete = "C\x00\x00\x00\x0dSELECT 0\x00"
	queryError      = "E\x00\x00\x00\x0bMfail\x00\x00"
)

func TestLostSequenceSessionUsesNewConnectionOnlyForNextRequest(t *testing.T) {
	for _, tt := range []struct {
		name      string
		metadata  bool
		responses []string
		wantCode  int
		wantError string
	}{
		{"internal", true, []string{queryError + commandComplete, commandComplete + ready}, -32064, "unexpected message 'C'"},
		{"same SQL from user", false, []string{queryError + commandComplete, commandComplete + ready}, -1, "unexpected message 'C'"},
		{"ordinary SQL error keeps session", true, []string{queryError + ready + commandComplete + ready}, -1, "fail"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			c := &sequenceConnector{responses: tt.responses}
			db := sql.OpenDB(c)
			defer db.Close()
			db.SetMaxOpenConns(1)
			s := newServer()
			s.db = db
			params := map[string]json.RawMessage{
				"sql": []byte(`"SELECT sys_catalog.sys_sequence_last_value(c.oid)::text FROM sys_catalog.sys_class c"`),
			}
			if tt.metadata {
				params["kingbaseSequenceMetadata"] = []byte("true")
			}
			_, _, err := s.dispatch("execute_query", params)
			rpc := errorResponse(nil, err).Error
			if err == nil || !strings.Contains(rpc.Message, tt.wantError) || rpc.Code != tt.wantCode || c.opened != 1 {
				t.Fatalf("expected original error without replay, got %+v over %d sessions", rpc, c.opened)
			}
			// The next request comes from the metadata owner. Only the
			// desynchronized physical connection should have been evicted.
			if _, err = s.executeQuery(queryOptions{SQL: "SELECT relname FROM pg_catalog.pg_class"}); err != nil {
				t.Fatalf("pg_catalog fallback: %v", err)
			}
			if c.opened != len(tt.responses) {
				t.Fatalf("opened %d connections, want %d", c.opened, len(tt.responses))
			}
		})
	}
}

func TestServerSQLMessageIsNotADriverDesync(t *testing.T) {
	const text = "unexpected message 'C' in simple query execution"
	if isGokbProtocolDesync(&gokb.Error{Message: text}) || isGokbProtocolDesync(errors.New("kb: "+text)) {
		t.Fatal("ordinary SQL errors must not trigger replay")
	}
}

func TestLateUserReadErrorNeverReplays(t *testing.T) {
	for _, statement := range []string{"SELECT * FROM view_with_side_effects", "SELECT concat('a', 'b')", "SELECT 1"} {
		t.Run(statement, func(t *testing.T) {
			desync := gokb.UnexpectedSimpleQueryMessage('C')
			rows := &procTestRows{
				sets: []procTestResultSet{
					{columns: []string{"a"}, rows: [][]driver.Value{{int64(1)}}},
					{columns: []string{"b"}, rows: [][]driver.Value{{int64(2)}}},
				},
				closeErr: desync,
			}
			state := &procTestDriverState{queryFn: func(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
				return procedureRows{rows}, nil
			}}
			srv, db := openProcTestServer(t, state)
			sqlText, _ := json.Marshal(statement)
			_, _, err := srv.dispatch("execute_query", map[string]json.RawMessage{"sql": sqlText})
			if err != desync || len(state.queries) != 1 || rows.closeCalls != 1 || db.Stats().InUse != 0 {
				t.Fatalf("late error=%v queries=%v closes=%d inUse=%d", err, state.queries, rows.closeCalls, db.Stats().InUse)
			}
		})
	}
}

func TestPinnedConnectionNeverSignalsSequenceRetry(t *testing.T) {
	db, state := openFakeDB(t, 1)
	s := newServer()
	s.db = db
	if err := s.beginManualTransaction(""); err != nil {
		t.Fatal(err)
	}
	defer s.rollbackManualTransactionQuiet()
	desync := gokb.UnexpectedSimpleQueryMessage('C')
	state.queryErrors = []error{desync}
	_, _, err := s.dispatch("execute_query", map[string]json.RawMessage{
		"sql": []byte(`"SELECT * FROM sys_catalog.sys_sequence"`), "kingbaseSequenceMetadata": []byte("true"),
	})
	if err != desync || errorResponse(nil, err).Error.Code != -1 || state.queryCount != 1 {
		t.Fatalf("expected original error without retry signal, got %v after %d attempts", err, state.queryCount)
	}
}

func TestDesyncDoesNotReplayWritesOrPinnedReads(t *testing.T) {
	for _, query := range []string{
		"CALL adjust_balance()", "DELETE FROM orders RETURNING *", "WITH changed AS (UPDATE t SET x = 1 RETURNING *) SELECT * FROM changed",
		"SELECT 1 -- comment\r; DELETE FROM orders", "SELECT '\\'; DELETE FROM orders; -- '",
		"SELECT 1; DELETE FROM orders", "SELECT 1 INTO saved", "SELECT nextval('s')", "SELECT do_work /* side effect */ (42)",
		"SELECT mine.concat(1)", "SELECT mine.自定义concat(1)", "SELECT mine . /* qualified */ concat(1)", "SELECT \"mine\".concat(1)", "SELECT mine.pg_sequence_last_value(42)",
		"SELECT 1",
	} {
		t.Run(query, func(t *testing.T) {
			db, state := openFakeDB(t, 1)
			s := newServer()
			s.db = db
			if query == "SELECT 1" {
				if err := s.beginManualTransaction(""); err != nil {
					t.Fatal(err)
				}
				defer s.rollbackManualTransactionQuiet()
			}
			desync := gokb.UnexpectedSimpleQueryMessage('C')
			state.queryErrors = []error{desync}
			if _, err := s.executeQuery(queryOptions{SQL: query}); !errors.Is(err, desync) || state.queryCount != 1 {
				t.Fatalf("expected one attempt and original error, got %d and %v", state.queryCount, err)
			}
		})
	}
}

func TestDesyncAfterMultipleProcedureResultsDoesNotReplay(t *testing.T) {
	for _, statement := range []string{"CALL run_proc()", "EXEC run_proc", "EXECUTE run_proc"} {
		t.Run(statement, func(t *testing.T) {
			desync := gokb.UnexpectedSimpleQueryMessage('C')
			rows := &procTestRows{
				sets: []procTestResultSet{
					{columns: []string{"a"}, rows: [][]driver.Value{{int64(1)}}},
					{columns: []string{"b"}, rows: [][]driver.Value{{int64(2)}}},
				},
				closeErr: desync,
			}
			state := &procTestDriverState{queryFn: func(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
				return procedureRows{rows}, nil
			}}
			srv, db := openProcTestServer(t, state)
			sqlText, _ := json.Marshal(statement)
			_, _, err := srv.dispatch("execute_query", map[string]json.RawMessage{
				"sql": sqlText, "returnAllResults": []byte("true"),
			})
			if !errors.Is(err, desync) || len(state.queries) != 1 || rows.currentSet != 1 || rows.closeCalls != 1 || db.Stats().InUse != 0 {
				t.Fatalf("late error=%v queries=%v set=%d closes=%d inUse=%d", err, state.queries, rows.currentSet, rows.closeCalls, db.Stats().InUse)
			}
		})
	}
}
