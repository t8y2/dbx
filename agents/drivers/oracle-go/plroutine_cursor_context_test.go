package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"strconv"
	"testing"

	go_ora "github.com/sijms/go-ora/v2"
	"github.com/sijms/go-ora/v2/network"
)

func TestOrdinaryCursorSnapshotDistinguishesNullAndText(t *testing.T) {
	rows := &plDebugTestCursorRows{values: [][]driver.Value{{int64(1), nil}, {int64(2), "NULL"}}}
	manifest, captured, _, err := snapshotOrdinaryCursor(context.Background(), rows, "$return", 100, 64*1024)
	if err != nil || manifest["length"] != len(captured) || len(captured) == 0 {
		t.Fatalf("snapshot = %#v, %#v, %v", manifest, captured, err)
	}
	if captured[0][1]["state"] != "null" || captured[1][1]["value"] != "NULL" {
		t.Fatalf("cursor outcomes = %#v", captured)
	}
}

func TestOrdinaryCursorBudgetFailureKeepsSuccessfullyReleasedConnectionUsable(t *testing.T) {
	operations := &plOrdinaryResultOperations{}
	first := &plDebugTestCursorRows{}
	budget := 100
	used, err := operations.captureCursor(context.Background(), first, map[string]interface{}{}, "$return", 10, budget)
	if err != nil || !first.closed {
		t.Fatalf("first cursor was not captured and released: %v", err)
	}
	later := &plDebugTestCursorRows{}
	item := map[string]interface{}{}
	_, err = operations.captureCursor(context.Background(), later, item, "RESULT_2", 10, budget-used)
	if err == nil || item["error"] != "cursor column metadata exceeds its result budget" || !later.closed || operations.captureUnverified {
		t.Fatalf("local result failure marked the connection unsafe: %v, result %#v, closed %t, unsafe %t", err, item, later.closed, operations.captureUnverified)
	}
}

func TestOrdinaryCursorReadFailurePreservesOnlyAConfirmedConnection(t *testing.T) {
	divideByZero := &network.OracleError{ErrCode: 1476}
	for _, test := range []struct {
		name     string
		readErr  error
		closeErr error
		unsafe   bool
	}{
		{name: "Oracle SQL failure", readErr: divideByZero},
		{name: "failed release", readErr: divideByZero, closeErr: errors.New("unconfirmed cursor release"), unsafe: true},
		{name: "Oracle connection failure", readErr: &network.OracleError{ErrCode: 3114}, unsafe: true},
		{name: "lost driver connection", readErr: driver.ErrBadConn, unsafe: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			operations := &plOrdinaryResultOperations{}
			rows := &ordinaryCursorCloseFixture{plDebugTestCursorRows: plDebugTestCursorRows{err: test.readErr}, closeErr: test.closeErr}
			item := map[string]interface{}{}
			_, err := operations.captureCursor(context.Background(), rows, item, "$return", 10, 1024)
			if !errors.Is(err, test.readErr) || !rows.closed || operations.captureUnverified != test.unsafe {
				t.Fatalf("read or release state = %v, closed %t, unsafe %t", err, rows.closed, operations.captureUnverified)
			}
			if item["state"] != "partial" || item["error"] != test.readErr.Error() {
				t.Fatalf("cursor failure was not retained in the result field: %#v", item)
			}
		})
	}
}

type ordinaryCursorCloseFixture struct {
	plDebugTestCursorRows
	closeErr error
}

func (rows *ordinaryCursorCloseFixture) Close() error {
	rows.closed = true
	return rows.closeErr
}

func TestOrdinarySignatureLookupReportsBrokenOriginalConnectionBeforeDispatch(t *testing.T) {
	for _, test := range []struct {
		name   string
		err    error
		unsafe bool
	}{
		{name: "Oracle connection failure", err: &network.OracleError{ErrCode: 3114}, unsafe: true},
		{name: "lost driver connection", err: driver.ErrBadConn, unsafe: true},
		{name: "ordinary SQL error", err: &network.OracleError{ErrCode: 942}},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx := context.Background()
			fixture := plDebugTargetFixture()
			fixture.queryError = test.err
			db := sql.OpenDB(fixture)
			defer db.Close()
			conn, err := db.Conn(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			s := &server{manualConn: conn}
			result, err := s.plRoutineCall(ctx, map[string]json.RawMessage{
				"target": json.RawMessage(`{"schema":"S","objectName":"P","objectType":"PROCEDURE","targetSignature":{"metadataPreparation":"type_only"}}`),
			})
			disconnected := result["connectionSafety"] == "unverified"
			if err != nil || result["executionOutcome"] != "not_started" || disconnected != test.unsafe ||
				(test.unsafe && result["resourcesReleased"] != false) || len(fixture.queries) != 1 || fixture.base.execs != 0 {
				t.Fatalf("signature lookup result = %#v, error = %v, queries = %#v, execution count = %d", result, err, fixture.queries, fixture.base.execs)
			}
		})
	}
}

func TestOrdinaryCursorUsesImplicitResultsOnlyOnKnownOracle12cOrLater(t *testing.T) {
	for _, test := range []struct {
		major    int
		implicit bool
	}{{0, false}, {11, false}, {12, true}, {19, true}} {
		plan := &plDebugNativePlan{}
		wire := &go_ora.Connection{}
		if test.major > 0 {
			wire.SessionProperties = map[string]string{"AUTH_VERSION_NO": strconv.Itoa(test.major << 24)}
		}
		plan.configureCursorTransport(wire)
		if plan.implicitResults != test.implicit {
			t.Fatalf("Oracle major %d: implicit results = %t, want %t", test.major, plan.implicitResults, test.implicit)
		}
	}
}
