package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"time"
	"unicode/utf16"
)

type plOrdinaryResultOperations struct {
	captureUnverified bool
	rows              []map[string]interface{}
}

type plCallNotStartedError struct{ cause error }

func (e *plCallNotStartedError) Error() string { return e.cause.Error() }
func (e *plCallNotStartedError) Unwrap() error { return e.cause }

// Local result processing can fail even after the database finished successfully.
type plOrdinaryResultError struct{ cause error }

func (e *plOrdinaryResultError) Error() string { return e.cause.Error() }
func (e *plOrdinaryResultError) Unwrap() error { return e.cause }

type plCancellationState struct{ Confirmed, BeforeDispatch bool }

func plOrdinaryCancellation(err error) *plCancellationState {
	var notStarted *plCallNotStartedError
	if errors.As(err, &notStarted) {
		return &plCancellationState{BeforeDispatch: true}
	}
	if code := oracleVendorCode(err); code != nil && *code == 1013 {
		return &plCancellationState{Confirmed: true}
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return &plCancellationState{}
	}
	return nil
}

func plOrdinaryUnsafeCancellation(err error) bool {
	c := plOrdinaryCancellation(err)
	return c != nil && !c.BeforeDispatch && !c.Confirmed
}

func plOrdinaryConnectionFailure(err error) bool {
	if errors.Is(err, driver.ErrBadConn) || errors.Is(err, sql.ErrConnDone) ||
		errors.Is(err, net.ErrClosed) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return true
	}
	code := oracleVendorCode(err)
	return code != nil && oracleConnectionCode(*code)
}

func (call *plDebugNativeNamedCall) captureOrdinaryCursorRows(ctx context.Context, maxRows int, executionErr error, operations *plOrdinaryResultOperations, connection driver.Conn) error {
	call.ordinaryCursorResults = make(map[int]map[string]interface{}, len(call.ordinaryCursors))
	remaining := plDebugTypedResultBytes / 2
	var failure error
	for index, argument := range call.plan.outputs() {
		cursor := call.ordinaryCursors[index]
		if cursor == nil {
			continue
		}
		item := plDebugNativeResultField(argument, nil, "unavailable")
		call.ordinaryCursorResults[index] = item
		receipt := call.copied[index]
		if !receipt.Valid {
			operations.captureUnverified = true
			continue
		}
		cleanup, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		if receipt.Int64 == 0 || executionErr != nil || ctx.Err() != nil {
			closeErr := cursor.close(cleanup, connection)
			cancel()
			if closeErr != nil {
				operations.captureUnverified = true
				failure = errors.Join(failure, closeErr)
				item["releaseError"] = closeErr.Error()
			} else if receipt.Int64 == 0 {
				item["state"] = "null"
			}
			continue
		}
		cancel()
		rows, err := cursor.query(ctx, connection)
		if err != nil {
			operations.captureUnverified = true
			failure = errors.Join(failure, err)
			item["state"], item["error"] = "error", err.Error()
			continue
		}
		path := "$return"
		if argument.Name != nil {
			path = *argument.Name
		}
		used, err := operations.captureCursor(ctx, rows, item, path, maxRows, remaining)
		remaining -= used
		failure = errors.Join(failure, err)
	}
	return failure
}

func (operations *plOrdinaryResultOperations) captureCursor(ctx context.Context, rows driver.Rows, item map[string]interface{}, path string, maxRows, remaining int) (int, error) {
	manifest, captured, used, readErr := snapshotOrdinaryCursor(ctx, rows, path, maxRows, remaining)
	closeErr := rows.Close()
	if closeErr != nil {
		operations.captureUnverified = true
		item["releaseError"] = closeErr.Error()
	}
	if readErr != nil {
		item["error"] = readErr.Error()
		if manifest == nil {
			item["state"] = "error"
		}
		var local *plOrdinaryResultError
		// Oracle SQL errors can occur while evaluating a returned cursor. A
		// confirmed close leaves the session usable unless the error lost it.
		code := oracleVendorCode(readErr)
		known := (code != nil && *code > 0) || errors.As(readErr, &local) || errors.Is(readErr, context.Canceled)
		if !known || plOrdinaryConnectionFailure(readErr) {
			operations.captureUnverified = true
		}
	}
	if manifest != nil {
		item["state"], item["resultRef"] = "partial", manifest
		if manifest["complete"] == true && readErr == nil && closeErr == nil {
			item["state"] = "value"
		}
		data := plDebugCopyResultMap(manifest)
		data["rows"] = captured
		operations.rows = append(operations.rows, data)
	}
	return used, errors.Join(readErr, closeErr)
}

func snapshotOrdinaryCursor(ctx context.Context, rows driver.Rows, path string, maxRows, remaining int) (map[string]interface{}, [][]map[string]interface{}, int, error) {
	names := rows.Columns()
	if len(names) == 0 || len(names) > 1024 {
		return nil, nil, 0, &plOrdinaryResultError{errors.New("invalid cursor column metadata")}
	}
	metadata, hasTypes := rows.(driver.RowsColumnTypeDatabaseTypeName)
	columns := make([]map[string]interface{}, len(names))
	for index, name := range names {
		var datatype string
		if hasTypes {
			datatype = metadata.ColumnTypeDatabaseTypeName(index)
		}
		columns[index] = map[string]interface{}{"name": name, "typeName": datatype}
	}
	encoded, err := json.Marshal(columns)
	if err != nil || len(encoded) > remaining {
		return nil, nil, 0, &plOrdinaryResultError{errors.New("cursor column metadata exceeds its result budget")}
	}
	generation, err := plDebugResultToken()
	if err != nil {
		return nil, nil, 0, &plOrdinaryResultError{err}
	}
	id, err := plDebugResultToken()
	if err != nil {
		return nil, nil, 0, &plOrdinaryResultError{err}
	}
	used := len(encoded)
	captured := [][]map[string]interface{}{}
	values := make([]driver.Value, len(names))
	complete, truncated := false, false
	for {
		if err = ctx.Err(); err != nil {
			break
		}
		err = rows.Next(values)
		if errors.Is(err, io.EOF) {
			complete, err = true, nil
			break
		}
		if err != nil {
			break
		}
		if len(captured) >= maxRows {
			truncated = true
			break
		}
		cells := make([]map[string]interface{}, len(values))
		for index, value := range values {
			if value == nil {
				cells[index] = map[string]interface{}{"state": "null"}
				continue
			}
			typeName := columns[index]["typeName"].(string)
			if _, inexact := value.(float64); inexact && strings.EqualFold(typeName, "NUMBER") {
				cells[index] = map[string]interface{}{"state": "error", "error": "NUMBER was returned as an inexact floating-point value"}
				continue
			}
			cells[index] = map[string]interface{}{"state": "value", "value": fmt.Sprint(normalizeValue(value, typeName))}
		}
		encoded, err = json.Marshal(cells)
		if err != nil {
			err = &plOrdinaryResultError{err}
			break
		}
		if used+len(encoded)+1 > remaining {
			truncated = true
			break
		}
		used += len(encoded) + 1
		captured = append(captured, cells)
	}
	state := "available"
	if !complete {
		state = "partial"
	}
	return map[string]interface{}{
		"generation": generation, "resultId": id, "kind": "rows", "columns": columns,
		"length": len(captured), "lengthUnit": "rows", "complete": complete, "truncated": truncated, "state": state, "errorPath": path,
	}, captured, used, err
}

func (cache *plDebugResultCache) snapshotData() []map[string]interface{} {
	result := []map[string]interface{}{}
	for _, entry := range cache.entries {
		item := plDebugCopyResultMap(entry.manifest)
		if entry.text != nil {
			item["data"] = string(utf16.Decode(entry.text))
		} else {
			item["data"] = base64.StdEncoding.EncodeToString(entry.binary)
		}
		result = append(result, item)
	}
	return result
}
