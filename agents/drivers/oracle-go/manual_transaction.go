package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"os"
)

type manualTransaction interface {
	Commit() error
	Rollback() error
	Exec(string, ...any) (sql.Result, error)
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRow(string, ...any) *sql.Row
	PrepareContext(context.Context, string) (*sql.Stmt, error)
}

func (s *server) discardManualTransactionConnection() {
	s.closeAllQuerySessions()
	if s.manualConn != nil {
		// Close alone returns the connection to sql.DB; Raw ErrBadConn discards it.
		_ = s.manualConn.Raw(func(any) error { return driver.ErrBadConn })
	}
	s.clearManualTransaction()
}

func (s *server) releaseFailedManualSession() {
	if tx, ok := s.manualTx.(*sql.Tx); ok {
		s.closeAllQuerySessions()
		// Release the SDK transaction's hold on sql.Conn before discarding it.
		// An already attempted settlement leaves sql.Tx done.
		_ = tx.Rollback()
	}
	s.discardManualTransactionConnection()
	// Prevent later requests from falling through to autocommit on this logical session.
	if err := s.disconnect(); err != nil {
		fmt.Fprintln(os.Stderr, "manual session release was not confirmed")
	}
}

// sql.Tx 在结算失败时也会永久进入 ErrTxDone，不能表示仍由用户持有的手动会话。
// Thin 在保留的 sql.Conn 上使用公开 driver.Tx，所有底层调用仍由 Raw 串行持有连接。
type oracleManualTransaction struct {
	*sql.Conn
	tx                  driver.Tx
	settlementAttempted bool
	writeSavepoint      string
	writeRollbackFailed bool
}

var errManualWriteRollbackUnconfirmed = errors.New("Oracle statement rollback was not confirmed; roll back the manual transaction")

type manualStatementCanceled struct{ error }

func (e manualStatementCanceled) Unwrap() error { return e.error }

func (tx *oracleManualTransaction) execCancellableDML(ctx context.Context, sqlText string) (sql.Result, error) {
	if tx.writeSavepoint == "" {
		var suffix [8]byte
		if _, err := rand.Read(suffix[:]); err != nil {
			return nil, err
		}
		tx.writeSavepoint = fmt.Sprintf("DBX_DML_%X", suffix)
	}
	if _, err := tx.Conn.ExecContext(ctx, "SAVEPOINT "+tx.writeSavepoint); err != nil {
		code := oracleVendorCode(err)
		if !oracleSessionConnectionLost(err) && (errors.Is(err, context.Canceled) || code != nil && *code == 1013) {
			// Cancellation at the savepoint cannot have sent the user's write.
			return nil, manualStatementCanceled{err}
		}
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, manualStatementCanceled{err}
	}
	result, err := tx.Conn.ExecContext(ctx, sqlText)
	if oracleSessionConnectionLost(err) {
		return nil, err
	}
	if cancelErr := ctx.Err(); cancelErr != nil {
		if err == nil {
			err = cancelErr
		}
	} else if code := oracleVendorCode(err); code == nil || *code != 1013 {
		return result, err
	}
	if _, rollbackErr := tx.Conn.ExecContext(context.Background(), "ROLLBACK TO SAVEPOINT "+tx.writeSavepoint); rollbackErr != nil {
		tx.writeRollbackFailed = true
		return nil, errors.Join(rollbackErr, errManualWriteRollbackUnconfirmed, err)
	}
	return nil, manualStatementCanceled{err}
}

func beginOracleManualTransaction(conn *sql.Conn) (*oracleManualTransaction, error) {
	manual := &oracleManualTransaction{Conn: conn}
	err := conn.Raw(func(raw any) error {
		begin, ok := raw.(driver.ConnBeginTx)
		if !ok {
			return errors.New("Oracle Thin connection does not provide context transaction control")
		}
		var err error
		manual.tx, err = begin.BeginTx(context.Background(), driver.TxOptions{})
		return err
	})
	if err != nil {
		return nil, err
	}
	return manual, nil
}

func (tx *oracleManualTransaction) finish(commit bool) error {
	if commit && tx.writeRollbackFailed {
		return errManualWriteRollbackUnconfirmed
	}
	tx.settlementAttempted = true
	return tx.Conn.Raw(func(raw any) error {
		var err error
		if commit {
			err = tx.tx.Commit()
		} else {
			err = tx.tx.Rollback()
		}
		if err != nil && !oracleSessionConnectionLost(err) {
			// go-ora 在结算调用前把本地 autoCommit 设为 true。公开 BeginTx 只恢复
			// SDK 的手动模式，不发送 SQL、不判断数据库事务结果，也不重放结算。
			begin := raw.(driver.ConnBeginTx)
			next, resetErr := begin.BeginTx(context.Background(), driver.TxOptions{})
			if resetErr != nil {
				return errors.Join(err, resetErr)
			}
			tx.tx = next
		}
		return err
	})
}

func (tx *oracleManualTransaction) Commit() error   { return tx.finish(true) }
func (tx *oracleManualTransaction) Rollback() error { return tx.finish(false) }

func (tx *oracleManualTransaction) Exec(query string, args ...any) (sql.Result, error) {
	return tx.Conn.ExecContext(context.Background(), query, args...)
}

func (tx *oracleManualTransaction) QueryRow(query string, args ...any) *sql.Row {
	return tx.Conn.QueryRowContext(context.Background(), query, args...)
}
