package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	go_ora "github.com/sijms/go-ora/v2"
)

// Numeric handles use implicit results on 12c+; older or unknown servers keep native REF CURSOR bindings.
type plDebugReturnedCursor struct {
	number     sql.NullInt64
	legacy     *go_ora.RefCursor
	ociRows    driver.Rows
	queried    bool
	releaseErr error
}

func (p *plDebugNativePlan) configureCursorTransport(connection any) {
	major, known := oracleServerMajorVersionFromDriverConn(connection)
	p.implicitResults = known && major >= 12
}

func (c *plDebugReturnedCursor) query(ctx context.Context, conn driver.Conn) (driver.Rows, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if c.queried || c.legacy == nil && c.ociRows == nil && !c.number.Valid {
		return nil, errors.New("returned cursor is not owned by this call")
	}
	var rows driver.Rows
	var err error
	if c.ociRows != nil {
		rows, c.ociRows = c.ociRows, nil
		c.queried = true
	} else if c.legacy != nil {
		c.queried = true
		rows, err = c.legacy.Query()
	} else {
		query, ok := conn.(driver.QueryerContext)
		if !ok {
			return nil, errors.New("original cursor connection does not provide context queries")
		}
		c.queried = true
		rows, err = query.QueryContext(ctx, "DECLARE C SYS_REFCURSOR; BEGIN C:=SYS.DBMS_SQL.TO_REFCURSOR(:1); SYS.DBMS_SQL.RETURN_RESULT(C); END;", []driver.NamedValue{{Ordinal: 1, Value: c.number.Int64}})
	}
	if err != nil {
		return nil, err
	}
	if rows == nil {
		return nil, errors.New("returned cursor query provided no rows")
	}
	for len(rows.Columns()) == 0 {
		next, ok := rows.(driver.RowsNextResultSet)
		if !ok || !next.HasNextResultSet() {
			return nil, errors.Join(errors.New("returned cursor has no result set"), rows.Close())
		}
		if err := next.NextResultSet(); err != nil {
			return nil, errors.Join(err, rows.Close())
		}
	}
	return rows, nil
}

func (c *plDebugReturnedCursor) close(ctx context.Context, conn driver.Conn) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if c.ociRows != nil {
		rows := c.ociRows
		c.ociRows = nil
		c.releaseErr = rows.Close()
		return c.releaseErr
	}
	if c.legacy != nil {
		if !c.legacy.CanAutoClose() {
			return errors.New("returned cursor ownership was not confirmed")
		}
		err := c.legacy.Close()
		c.legacy = nil
		if err != nil {
			c.releaseErr = fmt.Errorf("returned cursor release failed: %w", err)
		}
		return c.releaseErr
	}
	if !c.number.Valid {
		return c.releaseErr
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if c.queried {
		return errors.New("returned cursor release is not confirmed after ownership transfer")
	}
	exec, ok := conn.(driver.ExecerContext)
	if !ok {
		return errors.New("original cursor connection does not provide context execution")
	}
	_, err := exec.ExecContext(ctx, "DECLARE C INTEGER:=:1; BEGIN SYS.DBMS_SQL.CLOSE_CURSOR(C); END;", []driver.NamedValue{{Ordinal: 1, Value: c.number.Int64}})
	// A failed close may already have consumed the handle; never close it twice.
	c.number.Valid = false
	if err != nil {
		c.releaseErr = fmt.Errorf("returned cursor release failed: %w", err)
		return c.releaseErr
	}
	return nil
}
