package main

import (
	"bytes"
	"cmp"
	"compress/gzip"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
)

// A .dbxresults file has the results of a tab, to be opened later or in another DBX
// client without running anything. The format is that of queryResultArchive.ts and
// resultCodec.ts of the web client.
const (
	archiveMagic, archiveCodec   = "DBX_QUERY_RESULT_ARCHIVE", "msgpack-tab-result-snapshot"
	snapshotMagic, snapshotCodec = "DBX_TAB_RESULT_CACHE", "msgpack-columnar"
)

var archiveFiles = []app.FileFilter{{Name: "DBX Result Archive", Pattern: "*.dbxresults"}}

// archive is what a file of results holds.
type archive struct {
	title   string
	at      target
	editor  string // the SQL in the editor
	ran     string // the script the results are of
	results []statementRun
	shown   int
}

func (p *resultPane) archive() archive {
	a := archive{title: fullTitle(p.tab), at: p.ranAt, editor: p.tab.editor.text(), ran: p.script, shown: p.shown}
	for _, result := range p.results {
		a.results = append(a.results, result.statementRun)
	}
	return a
}

// encode writes the file. The compact one, which older versions of DBX do not open, has
// the result that is shown only once.
func (a archive) encode(now time.Time, compact bool) ([]byte, error) {
	var results []any
	for i, run := range a.results {
		results = append(results, packResult(i, run))
	}
	created, version, first := float64(now.UnixMilli()), 1, results[a.shown]
	if compact {
		version, results[a.shown] = 2, 0 // the number of the first that was written
	}
	shown := &a.results[a.shown].result
	snapshot := packed{
		{"magic", snapshotMagic}, {"version", version}, {"codec", snapshotCodec}, {"cachedAt", created},
		{"rowCount", len(shown.Rows)}, {"columnCount", len(shown.Columns)},
		{"payload", packed{{"result", first}, {"results", results}, {"activeResultIndex", a.shown}, {"cachedAt", created}}},
	}
	envelope := packed{
		{"magic", archiveMagic}, {"version", version}, {"codec", archiveCodec}, {"createdAt", created},
		{"tab", packed{
			{"title", a.title}, {"connectionId", a.at.ConnectionID}, {"database", a.at.Database}, {"schema", a.at.Schema},
			{"sql", a.editor}, {"lastExecutedSql", a.ran}, {"resultBaseSql", a.ran},
		}},
		{"snapshot", pack(nil, snapshot)},
	}
	var file bytes.Buffer
	zip := gzip.NewWriter(&file)
	_, err := zip.Write(pack(nil, envelope))
	err = errors.Join(err, zip.Close()) // which writes the end of the file
	return file.Bytes(), err
}

// packResult writes a result column by column.
func packResult(index int, run statementRun) packed {
	result := &run.result
	columns, types, values := []any{}, []any{}, []any{}
	for i, name := range result.Columns {
		columns = append(columns, name)
		column := make([]any, len(result.Rows))
		for j, row := range result.Rows {
			column[j] = packValue(row[i])
		}
		values = append(values, column)
	}
	for _, name := range result.ColumnTypes {
		types = append(types, name)
	}
	return packed{
		{"columns", columns}, {"column_types", types}, {"affected_rows", float64(result.AffectedRows)}, {"execution_time_ms", result.ExecutionMS},
		{"truncated", result.Truncated}, {"execution_error", run.Error != ""}, {"statement_index", index},
		{"sourceLabel", (&statementResult{statementRun: run}).title(index)}, {"sourceStatement", run.SQL}, {"executedStatement", run.ExecutedSQL}, {"rowCount", len(result.Rows)}, {"columnValues", values},
	}
}

func packValue(v value) any {
	switch v.kind {
	case nullValue:
		return nil
	case boolValue:
		return v.text == "true"
	case numberValue:
		// A number that a double cannot hold stays exact as a text.
		if number, err := strconv.ParseFloat(v.text, 64); err == nil && (strconv.FormatFloat(number, 'f', -1, 64) == v.text || strconv.FormatFloat(number, 'g', -1, 64) == v.text) {
			if whole := int(number); float64(whole) == number && math.Abs(number) < 1<<53 {
				return whole
			}
			return number
		}
	}
	return v.text
}

var errArchive = errors.New("This result archive could not be opened")

// maxArchive is the most bytes a file of results may hold.
const maxArchive = 2 << 30

func readArchive(file []byte) (archive, error) {
	if zip, err := gzip.NewReader(bytes.NewReader(file)); err == nil {
		if file, err = io.ReadAll(io.LimitReader(zip, maxArchive)); err != nil {
			return archive{}, errArchive
		}
	}
	envelope := unpackFields(file, archiveMagic, archiveCodec)
	tab, _ := envelope["tab"].(map[string]any)
	inner, _ := envelope["snapshot"].([]byte)
	payload, _ := unpackFields(inner, snapshotMagic, snapshotCodec)["payload"].(map[string]any)
	if tab == nil || payload == nil {
		return archive{}, errArchive
	}
	a := archive{
		title: textField(tab, "title"), editor: textField(tab, "sql"), ran: cmp.Or(textField(tab, "lastExecutedSql"), textField(tab, "sql")),
		at: target{ConnectionID: textField(tab, "connectionId"), Database: textField(tab, "database"), Schema: textField(tab, "schema")},
	}
	// The newest version keeps a result once and refers to it by its number elsewhere,
	// counted in this order.
	var known []statementRun
	failed := false
	read := func(stored any) (run statementRun, ok bool) {
		if number, isNumber := stored.(int); isNumber {
			if number < 0 || number >= len(known) {
				failed = true
				return run, false
			}
			return known[number], true
		}
		fields, _ := stored.(map[string]any)
		if fields == nil {
			return run, false
		}
		if run, ok = unpackResult(fields); !ok {
			failed = true
		}
		known = append(known, run)
		return run, ok
	}
	place := func(holder map[string]any) (runs []statementRun, shown int) {
		if one, ok := read(holder["result"]); ok {
			runs = append(runs, one)
		}
		if several, _ := holder["results"].([]any); len(several) > 0 {
			runs = nil
			for _, stored := range several {
				if run, ok := read(stored); ok {
					runs = append(runs, run)
				}
			}
		}
		shown, _ = holder["activeResultIndex"].(int)
		return runs, shown
	}
	a.results, a.shown = place(payload)
	// A tab that keeps the results of several runs has them here; the shown ones are taken.
	kept, _ := payload["resultRuns"].([]any)
	for i, stored := range kept {
		run, _ := stored.(map[string]any)
		runs, shown := place(run)
		if id := textField(run, "id"); len(runs) > 0 && (id == textField(payload, "activeResultRunId") || i == 0 && len(a.results) == 0) {
			a.results, a.shown = runs, shown
		}
	}
	if failed || len(a.results) == 0 {
		return archive{}, errArchive
	}
	a.shown = min(max(a.shown, 0), len(a.results)-1)
	return a, nil
}

func unpackFields(data []byte, magic, codec string) map[string]any {
	value, _ := unpack(data)
	fields, _ := value.(map[string]any)
	version, _ := fields["version"].(int)
	if fields["magic"] != magic || fields["codec"] != codec || version != 1 && version != 2 {
		return nil
	}
	return fields
}

func textField(fields map[string]any, name string) string {
	text, _ := fields[name].(string)
	return text
}

func numberField(fields map[string]any, name string) float64 {
	switch number := fields[name].(type) {
	case int:
		return float64(number)
	case float64:
		return number
	}
	return 0
}

func unpackResult(fields map[string]any) (statementRun, bool) {
	run := statementRun{SQL: textField(fields, "sourceStatement"), ExecutedSQL: textField(fields, "executedStatement"), ran: true}
	// Nobody has looked at what the statement does, so nothing runs it by itself.
	run.Writes = true
	result := &run.result
	names, _ := fields["columns"].([]any)
	types, _ := fields["column_types"].([]any)
	columns, _ := fields["columnValues"].([]any)
	rows := int(numberField(fields, "rowCount"))
	if len(columns) != len(names) || rows < 0 {
		return run, false
	}
	for _, name := range names {
		text, _ := name.(string)
		result.Columns = append(result.Columns, text)
	}
	for _, name := range types {
		text, _ := name.(string)
		result.ColumnTypes = append(result.ColumnTypes, text)
	}
	if len(columns) > 0 {
		result.Rows = make([][]value, rows)
	}
	for i := range result.Rows {
		result.Rows[i] = make([]value, len(columns))
	}
	for i, column := range columns {
		values, _ := column.([]any)
		if len(values) != rows {
			return run, false
		}
		for j, stored := range values {
			result.Rows[j][i] = unpackValue(stored)
		}
	}
	result.AffectedRows, result.ExecutionMS = uint64(numberField(fields, "affected_rows")), numberField(fields, "execution_time_ms")
	result.Truncated, _ = fields["truncated"].(bool)
	if wrong, _ := fields["execution_error"].(bool); wrong {
		run.Error = tr("The statement failed")
		if rows > 0 && len(columns) > 0 {
			run.Error = result.Rows[0][0].text
		}
	}
	return run, true
}

func unpackValue(stored any) value {
	switch v := stored.(type) {
	case nil:
		return value{}
	case bool:
		return value{kind: boolValue, text: strconv.FormatBool(v)}
	case int:
		return value{kind: numberValue, text: strconv.Itoa(v)}
	case float64:
		return value{kind: numberValue, text: strconv.FormatFloat(v, 'f', -1, 64)}
	case string:
		return value{kind: textValue, text: v}
	}
	data, _ := json.Marshal(stored) // a list or a document
	return value{kind: jsonValue, text: string(data)}
}

var notInFileName = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

func archiveName(title string) string {
	name := strings.Trim(notInFileName.ReplaceAllString(strings.TrimSpace(title), "_"), "_")
	return cmp.Or(name[:min(len(name), 80)], "query-results") + ".dbxresults"
}

// declareArchiveMenu is the arrow beside Save Results.
func (p *resultPane) declareArchiveMenu() {
	arrow := arrowButton("Save compact results (older versions may not open them)", faint(mutedInk, !p.archiving)).Disabled(p.archiving).MarginLeft(-4)
	if arrow.Clicked() {
		p.archiveMenu = !p.archiveMenu
	}
	ui.Menu(arrow, &p.archiveMenu, func(menu *ui.MenuItems) {
		menu.Align(ui.End)
		menu.WidthRange(160, 0)
		if menu.Item(tr("Save Results")).Clicked() {
			ui.After(func() { p.saveArchive(false) })
		}
		if menu.Item(tr("Save compact results (older versions may not open them)")).Clicked() {
			ui.After(func() { p.saveArchive(true) })
		}
	})
}

// saveArchive writes the results of the tab, as the database returned them, to a file.
func (p *resultPane) saveArchive(compact bool) {
	w, a := p.tab.workspace, p.archive()
	path, ok := w.askForFile(app.SaveFileOptions{SuggestedName: archiveName(a.title), DefaultExtension: "dbxresults", Filters: archiveFiles})
	if !ok {
		return
	}
	p.archiving = true
	w.background.run(func() func() {
		data, err := a.encode(time.Now(), compact)
		if err == nil {
			err = os.WriteFile(path, data, 0o600)
		}
		return func() {
			if p.archiving = false; err != nil {
				w.toaster.Show(trf("Failed to export results: %s", err.Error()), "", ui.ToastError)
				return
			}
			w.toaster.Show(tr("Results exported"), "", ui.ToastDefault)
		}
	})
}

// openArchive shows the results of a file in a tab of their own.
func (w *workspace) openArchive() {
	paths, err := app.OpenFiles(app.OpenFileOptions{Filters: archiveFiles})
	if errors.Is(err, app.ErrCanceled) || err == nil && len(paths) == 0 {
		return
	}
	if err != nil {
		w.toaster.Show(trf("Failed to import results: %s", err.Error()), "", ui.ToastError)
		return
	}
	w.background.run(func() func() {
		var a archive
		data, err := os.ReadFile(paths[0])
		if err == nil {
			a, err = readArchive(data)
		}
		return func() {
			if err != nil {
				w.toaster.Show(trf("Failed to import results: %s", err.Error()), "", ui.ToastError)
				return
			}
			w.showArchive(a)
			w.toaster.Show(tr("Results imported"), "", ui.ToastDefault)
		}
	})
}

func (w *workspace) showArchive(a archive) *queryTab {
	tab := w.openQuery(cmp.Or(strings.TrimSpace(a.title), tr("Imported results")), a.at, a.editor)
	pane := &tab.results
	tab.output, pane.imported = true, true
	pane.show(a.at, a.ran, queryPageReply{Statements: a.results})
	pane.keepRun(false)
	pane.shown = a.shown
	pane.chooseView()
	return tab
}
