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
	"strings"
	"time"
	"unicode/utf8"

	go_ora "github.com/sijms/go-ora/v2"
)

const (
	plDebugCursorPreviewRows    = 100
	plDebugCursorPreviewColumns = 64
	plDebugCursorPreviewBytes   = 64 * 1024
	plDebugCursorRetainedRows   = 1000
	plDebugCursorPageRows       = 100
	plDebugCursorPageBytes      = 64 * 1024
	plDebugCursorRetainedBytes  = 2 * 1024 * 1024
)

type plDebugCursorPreview struct {
	Columns  []string          `json:"columns"`
	Rows     []json.RawMessage `json:"rows"`
	Complete bool              `json:"complete"`
}

type plDebugCursorRows struct {
	columns      []map[string]string
	rows         [][]plDebugCursorCell
	reachedEOF   bool
	truncated    bool
	hasCellError bool
}

type plDebugCursorCell struct {
	State     string                 `json:"state"`
	Value     *string                `json:"value,omitempty"`
	Error     string                 `json:"error,omitempty"`
	ResultRef map[string]interface{} `json:"resultRef,omitempty"`
	payload   []byte
	binary    bool
}

type plDebugCursorOutput struct {
	bind          interface{}
	receipt       *sql.NullInt64
	thin          *go_ora.RefCursor
	oci           driver.Rows
	preview       *plDebugCursorPreview
	previewBytes  int
	paged         bool
	rows          *plDebugCursorRows
	reference     map[string]interface{}
	retainedBytes int
	state         string
	err           error
	attempted     bool
	released      bool
}

func newPLDebugCursorOutput(oci bool, receipt *sql.NullInt64) *plDebugCursorOutput {
	output := &plDebugCursorOutput{receipt: receipt, state: "pending"}
	if oci {
		output.bind = sql.Out{Dest: &output.oci}
	} else {
		output.thin = new(go_ora.RefCursor)
		output.bind = sql.Out{Dest: output.thin}
	}
	return output
}

func (output *plDebugCursorOutput) collect(ctx context.Context, allocation *plDebugAllocation, budget int) {
	if output.attempted || output.released {
		return
	}
	if output.oci == nil && (output.thin == nil || !output.thin.CanAutoClose()) {
		if output.receipt.Valid && output.receipt.Int64 == 0 {
			output.state = "not_open"
		} else {
			output.state, output.err = "error", errors.New("cursor OUT bind was not returned")
		}
		output.released = true
		return
	}
	_, err := allocation.exec(ctx, func(private context.Context) (driver.Result, error) {
		output.attempted = true
		output.state = "error"
		var rows driver.Rows = output.oci
		var release func() error
		if output.thin != nil {
			release = output.thin.Close
		} else {
			release = rows.Close
		}
		if !output.receipt.Valid || output.receipt.Int64 != 0 && output.receipt.Int64 != 1 {
			output.err = errors.New("cursor OUT bind receipt is missing or invalid")
		} else if output.receipt.Int64 == 0 {
			output.state = "not_open"
		} else if budget == 0 {
			output.state = "partial"
		} else {
			if output.thin != nil {
				var data *go_ora.DataSet
				data, output.err = output.thin.Query()
				if output.err == nil {
					rows, release = data, data.Close
				}
			}
			if output.err == nil {
				if output.paged {
					output.rows, output.retainedBytes, output.err = readPLDebugRetainedCursor(private, rows, budget)
				} else {
					output.preview, output.previewBytes, output.err = readPLDebugCursorPreview(private, rows, budget)
				}
			}
			if output.rows != nil || output.preview != nil {
				output.state = "partial"
				if output.rows != nil && output.rows.reachedEOF && !output.rows.hasCellError || output.preview != nil && output.preview.Complete {
					output.state = "value"
				}
			} else if output.err == nil {
				output.state = "partial"
			}
		}
		if closeErr := release(); closeErr != nil {
			allocation.mu.Lock()
			allocation.unknown = true
			allocation.mu.Unlock()
			return nil, closeErr
		}
		output.released = true
		return nil, nil
	})
	if err != nil {
		output.err = errors.Join(output.err, err)
		output.state = "error"
	}
}

func readPLDebugRetainedCursor(ctx context.Context, rows driver.Rows, budget int) (*plDebugCursorRows, int, error) {
	names := rows.Columns()
	if len(names) == 0 || len(names) > plDebugCursorPreviewColumns {
		return nil, 0, fmt.Errorf("debug cursor supports between 1 and %d columns", plDebugCursorPreviewColumns)
	}
	captured := &plDebugCursorRows{columns: make([]map[string]string, len(names))}
	metadata, hasTypes := rows.(driver.RowsColumnTypeDatabaseTypeName)
	types := make([]string, len(names))
	for index, name := range names {
		if hasTypes {
			types[index] = metadata.ColumnTypeDatabaseTypeName(index)
		}
		if strings.Contains(strings.ToUpper(types[index]), "CURSOR") {
			return nil, 0, errors.New("nested cursor columns are unavailable in retained debugger results")
		}
		captured.columns[index] = map[string]string{"name": name, "typeName": types[index]}
	}
	header, err := json.Marshal(captured.columns)
	if err != nil || len(header) > budget || len(header) > 3500 {
		return nil, 0, errors.New("debug cursor column metadata exceeds its result budget")
	}
	used := len(header)
	values := make([]driver.Value, len(names))
	// JSON escaping can use six bytes per inline byte. Leave room for cell
	// metadata so a single row can always fit in a bounded result page.
	inlineLimit := (plDebugCursorPageBytes - 4096) / (6 * len(names))
	if inlineLimit > 1024 {
		inlineLimit = 1024
	}
	for {
		if err := ctx.Err(); err != nil {
			return captured, used, err
		}
		err := rows.Next(values)
		if errors.Is(err, io.EOF) {
			captured.reachedEOF = true
			return captured, used, nil
		}
		if err != nil {
			return captured, used, err
		}
		if len(captured.rows) == plDebugCursorRetainedRows {
			captured.truncated = true
			return captured, used, nil
		}
		cells := make([]plDebugCursorCell, len(names))
		payloadCost := 0
		rowHasCellError := false
		for index, value := range values {
			cells[index] = plDebugCursorCell{State: "null"}
			if value == nil {
				continue
			}
			switch value := value.(type) {
			case []byte:
				if len(value) > budget-used-payloadCost {
					captured.truncated = true
					return captured, used, nil
				}
				if len(value) > inlineLimit/2 && isOracleBinaryColumnType(types[index]) {
					payloadCost += base64.StdEncoding.EncodedLen(len(value)) + 1024
					cells[index] = plDebugCursorCell{State: "value", payload: append([]byte(nil), value...), binary: true}
					continue
				}
			case string:
				if len(value) > budget-used-payloadCost {
					captured.truncated = true
					return captured, used, nil
				}
			case float64:
				if strings.EqualFold(types[index], "NUMBER") {
					cells[index] = plDebugCursorCell{State: "error", Error: "NUMBER was returned as an inexact floating-point value"}
					rowHasCellError = true
					continue
				}
			case time.Time, int64, bool, fmt.Stringer:
			default:
				return captured, used, fmt.Errorf("cursor column %d (%s) could not be displayed", index+1, types[index])
			}
			text := fmt.Sprint(normalizeValue(value, types[index]))
			if len(text) > budget-used-payloadCost {
				captured.truncated = true
				return captured, used, nil
			}
			if len(text) > inlineLimit {
				if !utf8.ValidString(text) {
					cells[index] = plDebugCursorCell{State: "error", Error: "Cursor column text is not UTF-8"}
					rowHasCellError = true
					continue
				}
				payloadCost += len(text) + 1024
				cells[index] = plDebugCursorCell{State: "value", payload: []byte(text)}
				continue
			}
			cells[index] = plDebugCursorCell{State: "value", Value: &text}
		}
		row, err := json.Marshal(cells)
		if err != nil {
			return captured, used, err
		}
		if used+len(row)+1+payloadCost > budget || len(row)+2 > plDebugCursorPageBytes {
			captured.truncated = true
			return captured, used, nil
		}
		used += len(row) + 1 + payloadCost
		captured.rows = append(captured.rows, cells)
		captured.hasCellError = captured.hasCellError || rowHasCellError
	}
}

func readPLDebugCursorPreview(ctx context.Context, rows driver.Rows, budget int) (*plDebugCursorPreview, int, error) {
	columns := rows.Columns()
	if len(columns) == 0 || len(columns) > plDebugCursorPreviewColumns {
		return nil, 0, fmt.Errorf("cursor preview supports between 1 and %d columns", plDebugCursorPreviewColumns)
	}
	preview := &plDebugCursorPreview{Columns: columns, Rows: []json.RawMessage{}}
	header, err := json.Marshal(preview)
	if err != nil || len(header) > budget {
		return nil, 0, err
	}
	used := len(header)
	types := make([]string, len(columns))
	if metadata, ok := rows.(driver.RowsColumnTypeDatabaseTypeName); ok {
		for i := range columns {
			types[i] = metadata.ColumnTypeDatabaseTypeName(i)
			if strings.Contains(strings.ToUpper(types[i]), "CURSOR") {
				return nil, 0, errors.New("nested cursor columns are unavailable in the cursor preview")
			}
		}
	}
	values := make([]driver.Value, len(columns))
	cells := make([]*string, len(columns))
	for {
		if err := ctx.Err(); err != nil {
			return preview, used, err
		}
		err := rows.Next(values)
		if errors.Is(err, io.EOF) {
			preview.Complete = true
			return preview, used, nil
		}
		if err != nil {
			return preview, used, err
		}
		if len(preview.Rows) == plDebugCursorPreviewRows {
			return preview, used, nil
		}
		remaining := budget - used
		for i, value := range values {
			cells[i] = nil
			if value == nil {
				continue
			}
			switch v := value.(type) {
			case []byte:
				if len(v) > remaining {
					return preview, used, nil
				}
			case string:
				if len(v) > remaining {
					return preview, used, nil
				}
			case time.Time, int64, float64, bool, fmt.Stringer:
			default:
				return preview, used, fmt.Errorf("cursor column %d (%s) could not be displayed", i+1, types[i])
			}
			text := fmt.Sprint(normalizeValue(value, types[i]))
			remaining -= len(text)
			if remaining < 0 {
				return preview, used, nil
			}
			cells[i] = &text
		}
		row, err := json.Marshal(cells)
		if err != nil || used+len(row)+1 > budget {
			return preview, used, err
		}
		used += len(row) + 1
		preview.Rows = append(preview.Rows, row)
	}
}
