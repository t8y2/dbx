package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"
)

type plDebugTestCursorRows struct {
	values   [][]driver.Value
	closed   bool
	closes   int
	err      error
	closeErr error
}

func (*plDebugTestCursorRows) Columns() []string { return []string{"ID", "LABEL"} }
func (r *plDebugTestCursorRows) Close() error {
	r.closed = true
	r.closes++
	return r.closeErr
}
func (r *plDebugTestCursorRows) Next(values []driver.Value) error {
	if len(r.values) == 0 {
		if r.err != nil {
			return r.err
		}
		return io.EOF
	}
	copy(values, r.values[0])
	r.values = r.values[1:]
	return nil
}

func TestPLDebugCursorOutputTransfer(t *testing.T) {
	for _, test := range []struct {
		name       string
		values     [][]driver.Value
		readErr    error
		receipt    int64
		state      string
		wantRows   []string
		isComplete bool
	}{
		{name: "rows", receipt: 1, state: "value", values: [][]driver.Value{{int64(17), nil}, {"12345678901234567890.123", "Alpha"}}, wantRows: []string{`["17",null]`, `["12345678901234567890.123","Alpha"]`}, isComplete: true},
		{name: "empty", receipt: 1, state: "value", wantRows: []string{}, isComplete: true},
		{name: "closed", state: "not_open"},
		{name: "fetch fails after one row", receipt: 1, state: "partial", values: [][]driver.Value{{int64(17), "Alpha"}}, readErr: errors.New("cursor fetch failed"), wantRows: []string{`["17","Alpha"]`}},
		{name: "byte cap", receipt: 1, state: "partial", values: [][]driver.Value{{int64(17), strings.Repeat("x", plDebugCursorPreviewBytes)}}, wantRows: []string{}},
	} {
		t.Run(test.name, func(t *testing.T) {
			rows := &plDebugTestCursorRows{values: test.values, err: test.readErr}
			receipt := sql.NullInt64{Int64: test.receipt, Valid: true}
			output := newPLDebugCursorOutput(true, &receipt)
			*output.bind.(sql.Out).Dest.(*driver.Rows) = rows
			output.collect(context.Background(), &plDebugAllocation{}, plDebugCursorPreviewBytes)
			if !output.released || !rows.closed || output.state != test.state || !errors.Is(output.err, test.readErr) {
				t.Fatalf("cursor state=%s released=%v closed=%v err=%v", output.state, output.released, rows.closed, output.err)
			}
			if test.wantRows == nil {
				if output.preview != nil {
					t.Fatal("an unopened cursor must not be displayed as an empty result set")
				}
				return
			}
			var got = []string{}
			for _, row := range output.preview.Rows {
				got = append(got, string(row))
			}
			if !reflect.DeepEqual(got, test.wantRows) || output.preview.Complete != test.isComplete {
				t.Fatalf("cursor preview=%v rows=%v", output.preview, got)
			}
			encoded, err := json.Marshal(output.preview)
			if err != nil || len(encoded) > output.previewBytes {
				t.Fatalf("cursor preview size=%d budget used=%d err=%v", len(encoded), output.previewBytes, err)
			}
		})
	}
}

func TestPLDebugCursorOutputPreviewRowLimit(t *testing.T) {
	for _, total := range []int{plDebugCursorPreviewRows, plDebugCursorPreviewRows + 1} {
		rows := &plDebugTestCursorRows{values: make([][]driver.Value, total)}
		preview, _, err := readPLDebugCursorPreview(context.Background(), rows, plDebugCursorPreviewBytes)
		if err != nil || len(preview.Rows) != plDebugCursorPreviewRows || preview.Complete != (total == plDebugCursorPreviewRows) {
			t.Fatalf("%d database rows yielded %v, %v", total, preview, err)
		}
	}
}

func TestPLDebugRetainedCursorPagesAtLimit(t *testing.T) {
	for _, total := range []int{0, plDebugCursorRetainedRows, plDebugCursorRetainedRows + 1} {
		rows := &plDebugTestCursorRows{values: make([][]driver.Value, total)}
		for i := range rows.values {
			rows.values[i] = []driver.Value{int64(i + 1), nil}
		}
		receipt := sql.NullInt64{Valid: true, Int64: 1}
		output := newPLDebugCursorOutput(true, &receipt)
		output.paged, output.oci = true, rows
		output.collect(context.Background(), &plDebugAllocation{}, plDebugTypedResultBytes)
		if !output.released || !rows.closed || output.err != nil || output.preview != nil || output.rows == nil {
			t.Fatalf("unexpected paged result: %+v", output)
		}
		var cache plDebugResultCache
		reference, err := cache.retainCursor(output.rows, "OUT.ROWS", output.err, output.released)
		if err != nil {
			t.Fatal(err)
		}
		want := total
		if want > plDebugCursorRetainedRows {
			want = plDebugCursorRetainedRows
		}
		if reference["length"] != want || reference["complete"] != (want == total) || reference["truncated"] != (want < total) {
			t.Fatalf("rows %d: %+v", total, reference)
		}
		generation, id := reference["generation"].(string), reference["resultId"].(string)
		if _, err := cache.page(generation, id, 0, plDebugCursorPageRows+1); err == nil {
			t.Fatal("oversized page was accepted")
		}
		if _, err := cache.page(generation+"-foreign", id, 0, plDebugCursorPageRows); err == nil {
			t.Fatal("foreign generation was accepted")
		}
		if want == 0 {
			page, err := cache.page(generation, id, 0, plDebugCursorPageRows)
			if err != nil || len(page["rows"].([]json.RawMessage)) != 0 || page["eof"] != true {
				t.Fatalf("verified empty cursor: %v %v", page, err)
			}
			continue
		}
		for offset := 0; offset < want; {
			page, err := cache.page(generation, id, offset, plDebugCursorPageRows)
			if err != nil {
				t.Fatal(err)
			}
			data := page["rows"].([]json.RawMessage)
			body, err := json.Marshal(data)
			if err != nil || len(body) > plDebugCursorPageBytes || len(data) != plDebugCursorPageRows {
				t.Fatalf("bad result page at %d: data=%d/%d err=%v", offset, len(data), len(body), err)
			}
			if offset == 0 && string(data[0]) != "[{\"state\":\"value\",\"value\":\"1\"},{\"state\":\"null\"}]" {
				t.Fatalf("first row: %s", data[0])
			}
			offset = page["nextOffset"].(int)
			if page["eof"] != (offset == want) {
				t.Fatalf("incorrect EOF at %d", offset)
			}
		}
	}
}

func TestPLDebugRetainedCursorKeepsWideCellAndFollowingPages(t *testing.T) {
	wideText := strings.Repeat("中😀", 16000)
	values := make([][]driver.Value, 151)
	values[0] = []driver.Value{int64(1), []byte(wideText)}
	for i := 1; i < len(values); i++ {
		values[i] = []driver.Value{int64(i + 1), "after"}
	}
	rows := &plDebugTestCursorRows{values: values}
	output := newPLDebugCursorOutput(true, &sql.NullInt64{Valid: true, Int64: 1})
	output.paged, output.oci = true, rows
	output.collect(context.Background(), &plDebugAllocation{}, plDebugTypedResultBytes)
	if output.err != nil || !output.released || rows.closes != 1 {
		t.Fatalf("capture did not release the cursor once: %+v", output)
	}

	var cache plDebugResultCache
	ref, err := cache.retainCursor(output.rows, "OUT.ROWS", output.err, output.released)
	if err != nil || ref["length"] != len(values) || ref["complete"] != true {
		t.Fatalf("wide result lost its rows: %v, %v", ref, err)
	}
	generation, id := ref["generation"].(string), ref["resultId"].(string)
	first, err := cache.page(generation, id, 0, plDebugCursorPageRows)
	if err != nil {
		t.Fatal(err)
	}
	data := first["rows"].([]json.RawMessage)
	var cells []plDebugCursorCell
	if err := json.Unmarshal(data[0], &cells); err != nil {
		t.Fatal(err)
	}
	child := cells[1].ResultRef
	if child["generation"] != generation || child["encoding"] != "utf16" || child["complete"] != true {
		t.Fatalf("wide cell did not get a same-generation text reference: %v", child)
	}
	var got strings.Builder
	for offset := 0; ; {
		page, err := cache.page(generation, child["resultId"].(string), offset, 32000)
		if err != nil {
			t.Fatal(err)
		}
		got.WriteString(page["data"].(string))
		if page["eof"] == true {
			break
		}
		offset = page["nextOffset"].(int)
	}
	if got.String() != wideText {
		t.Fatal("retained cell was truncated or corrupted")
	}
	next, err := cache.page(generation, id, first["nextOffset"].(int), plDebugCursorPageRows)
	if err != nil || next["eof"] != true || len(next["rows"].([]json.RawMessage)) != 51 {
		t.Fatalf("later page was lost: %v, %v", next, err)
	}
}

func TestPLDebugCaptureSharesTypedResultBudgetAcrossRetainedCursors(t *testing.T) {
	wideText := strings.Repeat("x", 128*1024)
	for _, test := range []struct {
		name                  string
		firstRows, secondRows int
		secondTruncated       bool
	}{
		{name: "both cursors fit", firstRows: 18, secondRows: 18},
		{name: "second cursor reaches shared limit", firstRows: 55, secondRows: 90, secondTruncated: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			allocation := &plDebugAllocation{}
			refs := &plDebugCaptureReferences{readAttempted: true, releaseAttempted: true, released: true, statementCloseAttempted: true}
			var sources []*plDebugTestCursorRows
			for _, size := range []int{test.firstRows, test.secondRows} {
				source := &plDebugTestCursorRows{values: make([][]driver.Value, size)}
				for i := range source.values {
					source.values[i] = []driver.Value{int64(i + 1), wideText}
				}
				out := newPLDebugCursorOutput(true, &sql.NullInt64{Valid: true, Int64: 1})
				out.paged, out.oci = true, source
				sources = append(sources, source)
				refs.cursors = append(refs.cursors, out)
			}
			capture := &plDebugNativeCapture{references: refs, ReferencesPending: true}
			capture.finishReferences(context.Background(), allocation)
			capture.finishReferences(context.Background(), allocation)
			var cache plDebugResultCache
			for i, cursor := range refs.cursors {
				if cursor.err != nil || !cursor.released || sources[i].closes != 1 || capture.ReferencesPending {
					t.Fatalf("cursor %d was not released exactly once: %v", i, cursor.err)
				}
				ref, err := cache.retainCursor(cursor.rows, "OUT.ROWS", cursor.err, cursor.released)
				want := []int{test.firstRows, test.secondRows}[i]
				if err != nil || ref["generation"] != cache.generation {
					t.Fatalf("cursor %d could not be published: %v, %v", i, ref, err)
				}
				length := ref["length"].(int)
				if i == 1 && test.secondTruncated {
					if length == 0 || length >= want || ref["truncated"] != true || ref["complete"] != false {
						t.Fatalf("shared cap did not retain a partial second cursor: %v", ref)
					}
				} else if length != want || ref["complete"] != true {
					t.Fatalf("cursor %d ended prematurely: %v", i, ref)
				}
				page, err := cache.page(cache.generation, ref["resultId"].(string), length-1, 1)
				if err != nil || page["nextOffset"] != length || len(page["rows"].([]json.RawMessage)) != 1 {
					t.Fatalf("cursor %d lost its last retained page: %v, %v", i, page, err)
				}
			}
			if cache.used > plDebugTypedResultBytes {
				t.Fatalf("combined cached results exceed the shared limit: %d", cache.used)
			}
		})
	}
}

func TestPLDebugRetainedCursorDistinguishesUnopenedAndReadFailure(t *testing.T) {
	unopened := sql.NullInt64{Valid: true, Int64: 0}
	output := newPLDebugCursorOutput(false, &unopened)
	output.paged = true
	output.collect(context.Background(), &plDebugAllocation{}, plDebugTypedResultBytes)
	if output.state != "not_open" || !output.released || output.rows != nil || output.err != nil {
		t.Fatalf("closed cursor looked like a result: %+v", output)
	}

	errRead := errors.New("read failed after first row")
	rows := &plDebugTestCursorRows{values: [][]driver.Value{{int64(7), "seven"}}, err: errRead}
	opened := sql.NullInt64{Valid: true, Int64: 1}
	output = newPLDebugCursorOutput(true, &opened)
	output.paged, output.oci = true, rows
	output.collect(context.Background(), &plDebugAllocation{}, plDebugTypedResultBytes)
	var cache plDebugResultCache
	reference, err := cache.retainCursor(output.rows, "OUT.ROWS", output.err, output.released)
	if err != nil || !output.released || !errors.Is(output.err, errRead) || reference["length"] != 1 ||
		reference["state"] != "partial" || reference["truncated"] != false || reference["error"] == nil {
		t.Fatalf("read failure lost its rows or status: %+v %+v %v", output, reference, err)
	}
}

func TestPLDebugRetainedCursorUnknownReleaseKeepsRowsPartial(t *testing.T) {
	errRelease := errors.New("cursor close response lost")
	rows := &plDebugTestCursorRows{values: [][]driver.Value{{int64(7), "seven"}}, closeErr: errRelease}
	receipt := sql.NullInt64{Valid: true, Int64: 1}
	output := newPLDebugCursorOutput(true, &receipt)
	output.paged, output.oci = true, rows
	allocation := &plDebugAllocation{}
	output.collect(context.Background(), allocation, plDebugTypedResultBytes)
	if !rows.closed || output.released || !allocation.unknown || !errors.Is(output.err, errRelease) {
		t.Fatalf("uncertain release lost its resource disposition: %+v", output)
	}
	var cache plDebugResultCache
	reference, err := cache.retainCursor(output.rows, "OUT.ROWS", output.err, output.released)
	if err != nil || reference["length"] != 1 || reference["complete"] != false || reference["truncated"] != false || reference["cursorReleaseState"] != "unknown" {
		t.Fatalf("unknown release looked like a complete cursor: %+v %v", reference, err)
	}
}

type plDebugTypedCursorRows struct{ plDebugTestCursorRows }

func (*plDebugTypedCursorRows) ColumnTypeDatabaseTypeName(index int) string {
	return [...]string{"NUMBER", "VARCHAR2"}[index]
}

func TestPLDebugRetainedCursorInexactNumberIsPartialWithoutTruncation(t *testing.T) {
	rows := &plDebugTypedCursorRows{plDebugTestCursorRows{values: [][]driver.Value{{float64(1.25), "one"}}}}
	receipt := sql.NullInt64{Valid: true, Int64: 1}
	output := newPLDebugCursorOutput(true, &receipt)
	output.paged, output.oci = true, rows
	allocation := &plDebugAllocation{}
	output.collect(context.Background(), allocation, plDebugTypedResultBytes)
	output.collect(context.Background(), allocation, plDebugTypedResultBytes)
	if !output.released || rows.closes != 1 || output.err != nil {
		t.Fatalf("numeric cell error changed resource release: %+v, closes=%d", output, rows.closes)
	}

	var cache plDebugResultCache
	reference, err := cache.retainCursor(output.rows, "OUT.ROWS", output.err, output.released)
	if err != nil || reference["length"] != 1 {
		t.Fatalf("numeric cell error lost the row: %+v %v", reference, err)
	}
	if output.state != "partial" || reference["state"] != "partial" || reference["complete"] != false ||
		reference["truncated"] != false || reference["error"] == nil {
		t.Fatalf("numeric cell error looked complete or truncated: %+v", reference)
	}
	page, err := cache.page(reference["generation"].(string), reference["resultId"].(string), 0, 100)
	if err != nil || page["eof"] != true {
		t.Fatalf("numeric cell error lost the real EOF: %+v %v", page, err)
	}
	var cells []plDebugCursorCell
	if err := json.Unmarshal(page["rows"].([]json.RawMessage)[0], &cells); err != nil {
		t.Fatal(err)
	}
	if len(cells) != 2 || cells[0].State != "error" || !strings.Contains(cells[0].Error, "inexact floating-point") ||
		cells[1].State != "value" || cells[1].Value == nil || *cells[1].Value != "one" {
		t.Fatalf("cell error or companion value lost: %+v", cells)
	}
}

func TestPLDebugCursorOutputTransportRequiresAnOutParameter(t *testing.T) {
	argument := plDebugNativeArgument{Type: "REF CURSOR", Position: 3, Mode: "OUT"}
	if !argument.adapted() || !plDebugNativeTypedRootAdapter(argument) {
		t.Fatal("OUT REF CURSOR was blocked by preflight")
	}
	for _, mode := range []string{"IN", "IN OUT"} {
		argument.Mode = mode
		if argument.adapted() || plDebugNativeTypedRootAdapter(argument) {
			t.Fatalf("unsupported %s REF CURSOR was accepted", mode)
		}
	}
}
