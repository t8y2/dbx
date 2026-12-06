package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
)

func isOracleDML(sqlText string) bool {
	statement := trimLeadingSQLComments(sqlText)
	return startsWithSQLKeyword(statement, "insert") || startsWithSQLKeyword(statement, "update") ||
		startsWithSQLKeyword(statement, "delete") || startsWithSQLKeyword(statement, "merge")
}

func (s *server) executeStatement(ctx context.Context, sqlText string) (sql.Result, error) {
	if usesOCIProfile(s.params) || !isOracleDML(sqlText) {
		return s.execContext(ctx, sqlText)
	}
	if tx, ok := s.manualTx.(*oracleManualTransaction); ok {
		return tx.execCancellableDML(ctx, sqlText)
	}
	if s.manualTx != nil {
		return s.execContext(ctx, sqlText)
	}
	return s.executeThinAutocommitDML(ctx, sqlText)
}

func (s *server) executeThinAutocommitDML(ctx context.Context, sqlText string) (result sql.Result, resultErr error) {
	conn := s.statementConn
	if conn == nil {
		// Keep transaction settlement and any connection discard on the same
		// physical connection even when there is no DBMS_OUTPUT capture.
		db, err := s.requireDB()
		if err != nil {
			return nil, err
		}
		conn, err = db.Conn(ctx)
		if err != nil {
			return nil, err
		}
		defer conn.Close()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// go-ora sends the auto-commit flag with DML and may report a break only
	// after the database ran the statement. Keep settlement independent of the
	// canceled statement context so it can roll back even after a late reply.
	tx, err := conn.BeginTx(context.Background(), nil)
	if err != nil {
		return nil, err
	}
	defer func() {
		if rollbackErr := tx.Rollback(); rollbackErr != nil && !errors.Is(rollbackErr, sql.ErrTxDone) {
			_ = conn.Raw(func(any) error { return driver.ErrBadConn })
			resultErr = errors.Join(resultErr, fmt.Errorf("Oracle DML rollback unconfirmed: %w", rollbackErr))
		}
	}()
	result, err = tx.ExecContext(ctx, sqlText)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// Cancellation can race the commit. Once commit starts, its actual reply
	// decides success; a failure leaves the write outcome unknown.
	if err := tx.Commit(); err != nil {
		_ = conn.Raw(func(any) error { return driver.ErrBadConn })
		return nil, fmt.Errorf("Oracle DML commit unconfirmed: %w", err)
	}
	return result, nil
}
