package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/sijms/go-ora/v2/network"
)

type manualReceiptDriver struct{ conn *manualReceiptConnection }

func (d manualReceiptDriver) Open(string) (driver.Conn, error) { return d.conn, nil }

type manualReceiptConnector struct{ conn *manualReceiptConnection }

func (c manualReceiptConnector) Connect(context.Context) (driver.Conn, error) { return c.conn, nil }
func (c manualReceiptConnector) Driver() driver.Driver                        { return manualReceiptDriver(c) }

type manualReceiptConnection struct {
	autoCommit                 bool
	begins, commits, rollbacks int
	commitError, rollbackError error
	statements                 []string
	runStatement               func(context.Context, string) error
	queryRows                  func(string) driver.Rows
	closed                     int
}

func (c *manualReceiptConnection) Close() error { c.closed++; return nil }
func (c *manualReceiptConnection) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("unexpected prepare")
}
func (c *manualReceiptConnection) Begin() (driver.Tx, error) {
	return c.BeginTx(context.Background(), driver.TxOptions{})
}
func (c *manualReceiptConnection) BeginTx(context.Context, driver.TxOptions) (driver.Tx, error) {
	c.begins++
	c.autoCommit = false
	return manualReceiptTx{c}, nil
}
func (c *manualReceiptConnection) ExecContext(ctx context.Context, query string, _ []driver.NamedValue) (driver.Result, error) {
	if c.autoCommit {
		return nil, errors.New("manual statement would run in auto-commit mode")
	}
	c.statements = append(c.statements, query)
	if c.runStatement != nil {
		if err := c.runStatement(ctx, query); err != nil {
			return nil, err
		}
	}
	return driver.RowsAffected(1), nil
}

func (c *manualReceiptConnection) QueryContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Rows, error) {
	if c.queryRows != nil {
		if rows := c.queryRows(query); rows != nil {
			return rows, nil
		}
	}
	return &oracleManualTxRows{columns: []string{"N"}, values: [][]driver.Value{{int64(1)}, {int64(2)}, {int64(3)}}}, nil
}

type manualReceiptFetchErrorRows struct {
	oracleManualTxRows
	fetchError error
}

func (r *manualReceiptFetchErrorRows) Next(dest []driver.Value) error {
	if r.next == 1 {
		return r.fetchError
	}
	return r.oracleManualTxRows.Next(dest)
}

type manualReceiptTx struct{ conn *manualReceiptConnection }

func (tx manualReceiptTx) Commit() error {
	tx.conn.commits++
	tx.conn.autoCommit = true
	return tx.conn.commitError
}
func (tx manualReceiptTx) Rollback() error {
	tx.conn.rollbacks++
	tx.conn.autoCommit = true
	return tx.conn.rollbackError
}

func TestThinAutocommitDMLSettlement(t *testing.T) {
	failure := errors.New("settlement receipt lost")
	for _, tc := range []struct {
		name         string
		cancel       bool
		receiptError error
		wantError    error
	}{
		{"commit", false, nil, nil},
		{"cancel before commit", true, nil, context.Canceled},
		{"commit receipt lost", false, failure, failure},
		{"rollback receipt lost", true, failure, failure},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newServer()
			connection := &manualReceiptConnection{}
			if tc.cancel {
				connection.rollbackError = tc.receiptError
				connection.runStatement = func(context.Context, string) error {
					s.cancelActiveQuery()
					return nil
				}
			} else {
				connection.commitError = tc.receiptError
			}
			s.db = sql.OpenDB(manualReceiptConnector{connection})
			t.Cleanup(func() { _ = s.db.Close() })
			_, err := s.executeQueryWithoutOutput(queryOptions{SQL: "DELETE FROM T"})
			if !errors.Is(err, tc.wantError) || len(connection.statements) != 1 ||
				connection.commits+connection.rollbacks != 1 || (connection.rollbacks == 1) != tc.cancel ||
				(connection.closed == 1) != (tc.receiptError != nil) {
				t.Fatalf("unexpected statement or settlement: err=%v connection=%+v", err, connection)
			}
		})
	}
}

func TestThinManualDMLCancellationRollsBackOnlyTheCurrentStatement(t *testing.T) {
	s := newServer()
	connection := &manualReceiptConnection{runStatement: func(_ context.Context, stmt string) error {
		if stmt == "INSERT INTO T VALUES (2)" {
			s.cancelActiveQuery()
		}
		return nil
	}}
	s.db = sql.OpenDB(manualReceiptConnector{connection})
	t.Cleanup(func() { _ = s.db.Close() })
	if err := s.beginManualTransaction(""); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.rollbackManualTransactionQuiet() })

	if _, err := s.executeQueryWithoutOutput(queryOptions{SQL: "INSERT INTO T VALUES (1)"}); err != nil {
		t.Fatal(err)
	}
	_, err := s.executeQueryWithoutOutput(queryOptions{SQL: "INSERT INTO T VALUES (2)"})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected the statement cancellation, got %v", err)
	}
	reply := errorResponse(nil, err, "execute_query", "")
	if reply.Error == nil || reply.Error.Data == nil || reply.Error.Data.Category != "canceled" ||
		reply.Error.Data.SessionDisposition != "keep" {
		t.Fatalf("expected a reusable connection after cancel restoration, got %+v", reply.Error)
	}
	statements := connection.statements
	if len(statements) != 5 || statements[4] != "ROLLBACK TO "+statements[2] {
		t.Fatalf("expected rollback to the cancelled statement's savepoint, got %v", statements)
	}
	if connection.rollbacks != 0 || connection.commits != 0 || !s.hasManualTransaction() {
		t.Fatalf("statement cancellation unexpectedly settled the manual transaction: %+v", connection)
	}
	if err := s.commitManualTransaction(); err != nil || connection.commits != 1 {
		t.Fatalf("could not commit the original transaction after the statement was restored: %v", err)
	}
}

func TestManualStatementRPCDistinguishesRealConnectionLossFromSQLErrors(t *testing.T) {
	for _, tc := range []struct {
		name, category string
		err            error
		lost           bool
	}{
		{"database rejected SQL", "sql", &network.OracleError{ErrCode: 942}, false},
		{"business error mentions rollback", "sql", &network.OracleError{ErrCode: 20001, ErrMsg: "item rolled back"}, false},
		{"remote TNS error", "sql", &network.OracleError{ErrCode: 12541}, false},
		{"database link lost its remote connection", "sql", &network.OracleError{ErrCode: 3113, ErrMsg: "ORA-03113: end-of-file on communication channel\nORA-02063: preceding line from REMOTE"}, false},
		{"local Oracle server disconnect", "connection", &network.OracleError{ErrCode: 3113}, true},
		{"disconnected during cancel", "connection", errors.Join(context.Canceled, io.EOF), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newServer()
			connection := &manualReceiptConnection{runStatement: func(_ context.Context, text string) error {
				if text == "CREATE TABLE T (N NUMBER)" {
					return tc.err
				}
				return nil
			}}
			s.db = sql.OpenDB(manualReceiptConnector{connection})
			t.Cleanup(func() { _ = s.disconnect() })
			if err := s.beginManualTransaction(""); err != nil {
				t.Fatal(err)
			}
			reply, _ := s.handleLine(`{"jsonrpc":"2.0","id":1,"method":"execute_query","params":{"sql":"CREATE TABLE T (N NUMBER)"}}`)
			if reply.Error == nil || reply.Error.Data == nil || reply.Error.Data.Category != tc.category {
				t.Fatalf("unexpected error %+v", reply.Error)
			}
			if s.hasManualTransaction() == tc.lost || (s.db == nil) != tc.lost || connection.rollbacks != 0 {
				t.Fatalf("unexpected cleanup of the manual session: %+v", connection)
			}
		})
	}
}

func TestManualQueryPageFetchKeepsLocalTransactionOnRemoteLinkError(t *testing.T) {
	for _, tc := range []struct {
		name, message, category, disposition string
		lost                                 bool
	}{
		{"remote database link", "ORA-02068: following severe error from REMOTE\nORA-03114: not connected to ORACLE", "sql", "keep", false},
		{"local disconnect", "ORA-03114: not connected to ORACLE", "connection", "quarantine", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newServer()
			connection := &manualReceiptConnection{queryRows: func(query string) driver.Rows {
				if query != "SELECT n FROM t" {
					return nil
				}
				return &manualReceiptFetchErrorRows{
					oracleManualTxRows: oracleManualTxRows{columns: []string{"N"}, values: [][]driver.Value{{int64(1)}}},
					fetchError:         &network.OracleError{ErrCode: 3114, ErrMsg: tc.message},
				}
			}}
			s.db = sql.OpenDB(manualReceiptConnector{connection})
			t.Cleanup(func() { _ = s.disconnect() })
			if err := s.beginManualTransaction(""); err != nil {
				t.Fatal(err)
			}
			originalDB, originalConn, originalTx := s.db, s.manualConn, s.manualTx
			first, shutdown := s.handleLine(`{"jsonrpc":"2.0","id":1,"method":"execute_query_page","params":{"sql":"SELECT n FROM t","pageSize":1}}`)
			page, ok := first.Result.(queryPageResult)
			if shutdown || first.Error != nil || !ok || !page.HasMore || page.SessionID == nil || len(page.Rows) != 1 {
				t.Fatalf("the first page must open a cursor: result=%+v error=%+v", first.Result, first.Error)
			}
			fetch, shutdown := s.handleLine(fmt.Sprintf(`{"jsonrpc":"2.0","id":2,"method":"fetch_query_page","params":{"sessionId":%q,"pageSize":1}}`, *page.SessionID))
			if shutdown || fetch.Error == nil || fetch.Error.Data == nil {
				t.Fatalf("expected the second page to fail: %+v", fetch)
			}
			data := fetch.Error.Data
			if data.Category != tc.category || data.SessionDisposition != tc.disposition || data.Stage != "fetch" {
				t.Errorf("unexpected fetch classification: %+v", data)
			}
			if _, ok := s.sessions[*page.SessionID]; ok {
				t.Error("the failed cursor is still registered")
			}
			if tc.lost {
				if s.hasManualTransaction() || s.db != nil || connection.closed != 1 || connection.rollbacks != 0 {
					t.Fatalf("the lost local session was not discarded: transaction=%v driver=%+v", s.hasManualTransaction(), connection)
				}
				return
			}
			if s.db != originalDB || s.manualConn != originalConn || s.manualTx != originalTx || connection.closed != 0 || connection.rollbacks != 0 {
				t.Fatalf("the remote error changed the local transaction: transaction=%v driver=%+v", s.hasManualTransaction(), connection)
			}
			rollback, shutdown := s.handleLine(`{"jsonrpc":"2.0","id":3,"method":"rollback_manual_transaction","params":{}}`)
			if shutdown || rollback.Error != nil || s.hasManualTransaction() || connection.rollbacks != 1 || connection.commits != 0 {
				t.Fatalf("the original transaction did not roll back exactly once: error=%+v driver=%+v", rollback.Error, connection)
			}
		})
	}
}

func TestThinManualDMLCanceledBeforeWriteKeepsTheSession(t *testing.T) {
	s := newServer()
	connection := &manualReceiptConnection{runStatement: func(ctx context.Context, statement string) error {
		if strings.HasPrefix(statement, "SAVEPOINT ") {
			s.cancelActiveQuery()
			return ctx.Err()
		}
		return nil
	}}
	s.db = sql.OpenDB(manualReceiptConnector{connection})
	t.Cleanup(func() { _ = s.disconnect() })
	if err := s.beginManualTransaction(""); err != nil {
		t.Fatal(err)
	}
	reply, _ := s.handleLine(`{"jsonrpc":"2.0","id":1,"method":"execute_query","params":{"sql":"DELETE FROM T"}}`)
	data := rpcDiagnostics(t, reply)
	if data["category"] != "canceled" || data["sessionDisposition"] != "keep" {
		t.Fatalf("expected cancellation before the write: %v", data)
	}
	for _, statement := range connection.statements {
		if statement == "DELETE FROM T" || strings.HasPrefix(statement, "ROLLBACK TO ") {
			t.Fatalf("unexpected statement after canceling the savepoint: %s", statement)
		}
	}
	if !s.hasManualTransaction() || connection.rollbacks != 0 {
		t.Fatalf("the write or settlement ran after canceling its savepoint: %+v", connection)
	}
}

func TestOCIManualStatementLossReleasesTheSDKTransaction(t *testing.T) {
	s := newServer()
	s.params.DriverProfile = "oci"
	connection := &manualReceiptConnection{runStatement: func(_ context.Context, text string) error {
		if text == "DELETE FROM T" {
			return io.EOF
		}
		return nil
	}}
	s.db = sql.OpenDB(manualReceiptConnector{connection})
	t.Cleanup(func() { _ = s.disconnect() })
	if err := s.beginManualTransaction(""); err != nil {
		t.Fatal(err)
	}
	reply, _ := s.handleLine(`{"jsonrpc":"2.0","id":1,"method":"execute_query","params":{"sql":"DELETE FROM T"}}`)
	if reply.Error == nil || reply.Error.Data == nil || reply.Error.Data.Category != "connection" {
		t.Fatalf("expected connection loss, got %+v", reply.Error)
	}
	if s.hasManualTransaction() || s.db != nil || connection.rollbacks != 1 || connection.closed != 1 {
		t.Fatalf("did not close the SDK transaction and connection: %+v", connection)
	}
}

func TestThinManualDMLRollbackFailureKeepsTheOwnerAndBlocksCommit(t *testing.T) {
	s := newServer()
	failure := errors.New("savepoint rollback receipt lost")
	connection := &manualReceiptConnection{runStatement: func(_ context.Context, sql string) error {
		if sql == "INSERT INTO T VALUES (2)" {
			s.cancelActiveQuery()
		}
		if strings.HasPrefix(sql, "ROLLBACK TO SAVEPOINT ") {
			return failure
		}
		return nil
	}}
	s.db = sql.OpenDB(manualReceiptConnector{connection})
	t.Cleanup(func() { s.db.Close() })
	if err := s.beginManualTransaction(""); err != nil {
		t.Fatal(err)
	}
	if _, err := s.executeQueryWithoutOutput(queryOptions{SQL: "INSERT INTO T VALUES (1)"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.executeQueryWithoutOutput(queryOptions{SQL: "INSERT INTO T VALUES (2)"}); !errors.Is(err, context.Canceled) || !errors.Is(err, failure) {
		t.Fatalf("expected original cancellation and cleanup failure, got %v", err)
	}
	statements := connection.statements
	if len(statements) != 5 || !strings.HasPrefix(statements[0], "SAVEPOINT DBX_DML_") || statements[2] != statements[0] || statements[4] != "ROLLBACK TO "+statements[0] {
		t.Fatalf("expected one savepoint reused for both statements, got %v", statements)
	}
	for _, method := range []string{"execute_query", "execute_query_page", "fetch_query_page", "start_table_read", "fetch_table_read_page", "execute_transaction"} {
		if _, _, err := s.dispatch(method, nil); !errors.Is(err, errManualWriteRollbackUnconfirmed) {
			t.Fatalf("unsafe manual session accepted %s: %v", method, err)
		}
	}
	reply, _ := s.handleLine(`{"jsonrpc":"2.0","id":1,"method":"commit_manual_transaction"}`)
	if reply.Error == nil || reply.Error.Data == nil || reply.Error.Data.OperationOutcome != "not_started" ||
		reply.Error.Data.Stage != "request" || reply.Error.Data.SessionDisposition != "keep" ||
		connection.commits != 0 || !s.hasManualTransaction() {
		t.Fatalf("expected an unsent commit with the manual session preserved: %+v", reply.Error)
	}
	reply, _ = s.handleLine(`{"jsonrpc":"2.0","id":2,"method":"rollback_manual_transaction"}`)
	if reply.Error != nil || connection.rollbacks != 1 || s.hasManualTransaction() {
		t.Fatalf("explicit rollback did not release the original transaction: %+v", reply.Error)
	}
}

func TestThinManualDMLDoesNotDispatchAfterCancellationDuringSavepoint(t *testing.T) {
	s := newServer()
	connection := &manualReceiptConnection{runStatement: func(_ context.Context, sql string) error {
		if strings.HasPrefix(sql, "SAVEPOINT ") {
			s.cancelActiveQuery()
		}
		return nil
	}}
	s.db = sql.OpenDB(manualReceiptConnector{connection})
	t.Cleanup(func() { s.db.Close() })
	if err := s.beginManualTransaction(""); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.rollbackManualTransaction() })
	if _, err := s.executeQueryWithoutOutput(queryOptions{SQL: "INSERT INTO T VALUES (1)"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation before the business statement, got %v", err)
	}
	if len(connection.statements) != 1 || !strings.HasPrefix(connection.statements[0], "SAVEPOINT ") || !s.hasManualTransaction() {
		t.Fatalf("cancellation reached beyond the savepoint: %v", connection.statements)
	}
}

func TestManualTransactionFailureKeepsThinOwnershipAndDoesNotReplaySettlement(t *testing.T) {
	for _, commit := range []bool{true, false} {
		for _, profile := range []string{"thin", "oci"} {
			t.Run(profile+map[bool]string{true: "/commit", false: "/rollback"}[commit], func(t *testing.T) {
				connection := &manualReceiptConnection{}
				db := sql.OpenDB(manualReceiptConnector{connection})
				t.Cleanup(func() { db.Close() })
				s := newServer()
				s.db = db
				s.params = connectParams{DriverProfile: profile}
				if err := s.beginManualTransaction(""); err != nil {
					t.Fatal(err)
				}
				originalTx, originalConn := s.manualTx, s.manualConn
				failure := errors.New("settlement receipt lost")
				var err error
				if commit {
					connection.commitError = failure
					err = s.commitManualTransaction()
				} else {
					connection.rollbackError = failure
					err = s.rollbackManualTransaction()
				}
				if !errors.Is(err, failure) {
					t.Fatalf("lost original outcome: %v", err)
				}
				if profile == "oci" {
					if s.hasManualTransaction() || s.manualConn != nil || db.Stats().InUse != 0 || connection.begins != 1 {
						t.Fatal("OCI must release the completed local SDK handle according to its original contract")
					}
					if _, err := originalTx.ExecContext(context.Background(), "UPDATE T SET N=2"); !errors.Is(err, sql.ErrTxDone) {
						t.Fatal("the original OCI SDK handle must not be restarted after settlement", err)
					}
					if len(connection.statements) != 0 {
						t.Fatal("failed OCI transaction silently forwarded a new business statement")
					}
					if connection.closed != 1 || s.db != nil {
						t.Fatal("failed OCI settlement left its Agent connection available for autocommit")
					}
					if _, err := s.executeQuery(queryOptions{SQL: "UPDATE T SET N=3"}); err == nil {
						t.Fatal("an ended OCI manual session accepted a later business statement")
					}
					if len(connection.statements) != 0 {
						t.Fatal("an ended OCI manual session forwarded a later statement")
					}
					if err := s.rollbackManualTransactionQuiet(); err != nil {
						t.Fatal("OCI cleanup must not replay an already attempted settlement", err)
					}
					if connection.commits+connection.rollbacks != 1 {
						t.Fatal("OCI cleanup replayed or reversed the original settlement")
					}
					return
				}
				if s.manualTx != originalTx || s.manualConn != originalConn || !s.hasManualTransaction() {
					t.Fatal("failed settlement replaced or released the original owner")
				}
				if db.Stats().InUse != 1 {
					t.Fatal("original connection is not reserved")
				}
				if _, err := s.manualTx.ExecContext(context.Background(), "UPDATE T SET N=2"); err != nil {
					t.Fatal(err)
				}
				wantCommit, wantRollback := 0, 0
				if commit {
					wantCommit = 1
				} else {
					wantRollback = 1
				}
				if connection.commits != wantCommit || connection.rollbacks != wantRollback {
					t.Fatal("settlement was replayed or reversed")
				}
				if len(connection.statements) != 1 || connection.statements[0] != "UPDATE T SET N=2" {
					t.Fatal("SDK mode restoration issued extra SQL")
				}
				connection.commitError, connection.rollbackError = nil, nil
				if err := s.rollbackManualTransaction(); err != nil {
					t.Fatal(err)
				}
				if s.hasManualTransaction() || db.Stats().InUse != 0 {
					t.Fatal("explicit rollback did not release the owner")
				}
			})
		}
	}
}

func TestOCIQuietRollbackReleasesTheLocalHandleWithoutHidingFailure(t *testing.T) {
	failure := errors.New("OCI rollback receipt lost")
	connection := &manualReceiptConnection{rollbackError: failure}
	db := sql.OpenDB(manualReceiptConnector{connection})
	t.Cleanup(func() { db.Close() })
	s := newServer()
	s.db = db
	s.params = connectParams{DriverProfile: "oci"}
	if err := s.beginManualTransaction(""); err != nil {
		t.Fatal(err)
	}
	if err := s.rollbackManualTransactionQuiet(); !errors.Is(err, failure) {
		t.Fatal("OCI cleanup hid the original rollback failure", err)
	}
	if s.hasManualTransaction() || s.manualConn != nil || db.Stats().InUse != 0 {
		t.Fatal("OCI cleanup retained the completed SDK handle")
	}
	if err := s.rollbackManualTransactionQuiet(); err != nil || connection.rollbacks != 1 || connection.commits != 0 {
		t.Fatal("OCI cleanup repeated or reversed the original request", err)
	}
}

func TestThinDisconnectKeepsTheSelectedSettlementAndNecessaryLifecycleRollback(t *testing.T) {
	for _, action := range []string{"commit", "rollback", "not_requested"} {
		t.Run(action, func(t *testing.T) {
			failure := errors.New("settlement response lost")
			connection := &manualReceiptConnection{}
			db := sql.OpenDB(manualReceiptConnector{connection})
			t.Cleanup(func() { db.Close() })
			s := newServer()
			s.db = db
			if err := s.beginManualTransaction(""); err != nil {
				t.Fatal(err)
			}
			var err error
			if action == "commit" {
				connection.commitError = failure
				err = s.commitManualTransaction()
			} else if action == "rollback" {
				connection.rollbackError = failure
				err = s.rollbackManualTransaction()
			}
			if action != "not_requested" && !errors.Is(err, failure) {
				t.Fatal("lost the original settlement error", err)
			}
			if err := s.disconnect(); err != nil {
				t.Fatal(err)
			}
			commits, rollbacks := 0, 1
			if action == "commit" {
				commits, rollbacks = 1, 0
			}
			if connection.commits != commits || connection.rollbacks != rollbacks || connection.closed != 1 || s.hasManualTransaction() || s.db != nil {
				t.Fatalf("disconnect repeated or reversed settlement: commits=%d rollbacks=%d closes=%d", connection.commits, connection.rollbacks, connection.closed)
			}
		})
	}
}

func TestManualTransactionSettlementClosesOwnedPaginationBeforeReleasingTheConnection(t *testing.T) {
	for _, commit := range []bool{true, false} {
		t.Run(map[bool]string{true: "commit", false: "rollback"}[commit], func(t *testing.T) {
			connection := &manualReceiptConnection{}
			db := sql.OpenDB(manualReceiptConnector{connection})
			t.Cleanup(func() { db.Close() })
			s := newServer()
			s.db = db
			if err := s.beginManualTransaction(""); err != nil {
				t.Fatal(err)
			}
			page, err := s.executeQueryPage(queryOptions{SQL: "SELECT N FROM DUAL", MaxRows: 10}, 1)
			if err != nil {
				t.Fatal(err)
			}
			if !page.HasMore || len(s.sessions) != 1 {
				t.Fatal("fixture did not retain the original cursor")
			}
			done := make(chan error, 1)
			go func() {
				if commit {
					done <- s.commitManualTransaction()
				} else {
					done <- s.rollbackManualTransaction()
				}
			}()
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(time.Second):
				s.closeAllQuerySessions()
				<-done
				t.Fatal("settlement left the original sql.Rows lease blocking connection release")
			}
			if s.hasManualTransaction() || len(s.sessions) != 0 || db.Stats().InUse != 0 {
				t.Fatal("owned pagination outlived the settled transaction")
			}
		})
	}
}
