package main

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// exportScope is which part of a result goes to a file.
type exportScope uint8

const (
	selectedColumns exportScope = iota
	selectedCells
	selectedRows
	currentPage
	allResults
)

func (s exportScope) String() string {
	return [...]string{"Selected columns", "Selected cells", "Selected rows", "Current page", "All results"}[s]
}

// exportFormat is a kind of file, in the order of the web client's list.
type exportFormat struct {
	id, extension string // as the core and as files name it
	label         string
	kind          string // what the file dialog calls it
	withSQL       bool
}

var exportFormats = []exportFormat{
	{id: "csv", extension: "csv", label: "CSV", kind: "CSV"},
	{id: "xlsx", extension: "xlsx", label: "XLSX", kind: "Excel"},
	{id: "xlsx", extension: "xlsx", label: "XLSX (with SQL)", kind: "Excel", withSQL: true},
	{id: "json", extension: "json", label: "JSON", kind: "JSON"},
	{id: "markdown", extension: "md", label: "Markdown", kind: "Markdown"},
	{id: "html", extension: "html", label: "HTML", kind: "HTML"},
	{id: "sql", extension: "sql", label: "SQL INSERT", kind: "SQL"},
	{id: "txt", extension: "txt", label: "TXT", kind: "Text"},
}

// exportRequest is what the core writes to a file. Without rows it runs the statement
// again for all of them.
type exportRequest struct {
	target
	Path        string       `json:"path"`
	Format      string       `json:"format"`
	SQL         string       `json:"sql"`
	Rows        [][]value    `json:"rows"`
	Documents   *exportFound `json:"documents,omitempty"`
	Shown       *exportShown `json:"shown,omitempty"`
	Columns     []string     `json:"columns"`
	ColumnTypes []string     `json:"columnTypes"`
	Table       string       `json:"table"`
	Sheet       string       `json:"sheet"`

	Headers      []*string `json:"headers"`
	HeaderRows   bool      `json:"headerRows"`
	AutoFilter   bool      `json:"autoFilter"`
	BigintAsText bool      `json:"bigintAsText"`
	IncludeSQL   bool      `json:"includeSql"`

	InsertMode   string         `json:"insertMode"`
	InsertSchema string         `json:"insertSchema,omitempty"`
	Selected     []insertColumn `json:"selectedColumns"`

	// Transaction is the open one of the tab, which sees what is not committed.
	Transaction string `json:"transactionId,omitempty"`

	into *insertTarget // that the user gave, in place of the table of the result
}

// exportFound is what finds documents of MongoDB: the conditions of a collection, or a
// find() of the shell.
type exportFound struct {
	Collection *exportConditions `json:"collection,omitempty"`
	Index      *exportConditions `json:"index,omitempty"` // of Elasticsearch
	Command    string            `json:"command,omitempty"`
}

type exportConditions struct {
	Name string `json:"name"`
	mongoQuery
}

// insertColumn is a column of a result that INSERT statements are to have.
type insertColumn struct {
	Index int    `json:"sourceIndex"`
	Name  string `json:"name"`
	// Occurrence counts the columns before it with the same name.
	Occurrence int `json:"nameOccurrence"`
}

// exportProgress is what the core says of an export that is written.
type exportProgress struct {
	Rows int `json:"rows"`
}

// export writes rows that are in memory.
func (core *coreSession) export(request exportRequest) error {
	news := followTask(context.Background(), core.call, "export.run", request, func([]exportProgress) {})
	if news.State != taskDone {
		return errors.New(news.Error)
	}
	return nil
}

// scopes are the parts of the result that can be exported now: what is selected, and
// always the page and all of it.
func (view *resultGrid) scopes() []exportScope {
	selection := &view.grid.Selection
	var scopes []exportScope
	switch {
	case len(selection.Columns()) > 0:
		scopes = append(scopes, selectedColumns)
	case len(selection.Rows()) > 0:
		scopes = append(scopes, selectedRows)
	case len(selection.Area()) > 0:
		scopes = append(scopes, selectedCells)
	}
	scopes = append(scopes, currentPage)
	if r := view.pane.current(); (r.Writes || r.Cells != nil && r.CountSQL == "") && !r.whole() {
		return scopes // the rows that are not here are out of reach
	}
	return append(scopes, allResults)
}

// whole reports whether every row of the result has been read.
func (r *statementResult) whole() bool {
	return r.CountSQL == "" && !r.result.Truncated || r.page.Offset == 0 && r.counted && len(r.result.Rows) == r.total
}

// exportColumns are the columns of the result in a scope.
func (r *statementResult) exportColumns(scope exportScope) []int {
	selection, set := &r.grid.grid.Selection, &r.grid.set
	var columns []int
	if scope == allResults {
		for i := range r.result.Columns {
			columns = append(columns, i)
		}
		return columns
	}
	for i := range set.width() {
		within := func(part datagrid.Range) bool { return part.From.Column <= i && i <= part.To.Column }
		if scope == selectedColumns && !slices.Contains(selection.Columns(), i) || scope == selectedCells && !slices.ContainsFunc(selection.Area(), within) {
			continue
		}
		columns = append(columns, set.column(i))
	}
	return columns
}

// exportPlaces are the rows of a scope by their place in the result. The changes of a grid
// are in a selection and in the page; all results are what the database returned.
func (r *statementResult) exportPlaces(scope exportScope) []int {
	set, selection := &r.grid.set, &r.grid.grid.Selection
	if scope == allResults {
		return numbersTo(len(r.result.Rows))
	}
	var places []int
	for row := range set.rows() {
		if added := set.added(row); added != nil && !added.touched {
			continue
		}
		switch scope {
		case selectedRows:
			if !slices.Contains(selection.Rows(), row) {
				continue
			}
		case selectedCells:
			if !slices.ContainsFunc(selection.Area(), func(part datagrid.Range) bool { return part.From.Row <= row && row <= part.To.Row }) {
				continue
			}
		}
		places = append(places, set.place(row))
	}
	return places
}

// exportRows are the values of a scope that are in memory.
func (r *statementResult) exportRows(scope exportScope, columns []int) [][]value {
	rows := [][]value{}
	for _, place := range r.exportPlaces(scope) {
		values := make([]value, len(columns))
		for i, column := range columns {
			if scope == allResults {
				values[i] = r.result.Rows[place][column]
			} else {
				values[i] = r.grid.set.valueAt(datagrid.Cell{Row: place, Column: column})
			}
		}
		rows = append(rows, values)
	}
	return rows
}

// exportShown is the documents that rows of an export were made of, whose values have
// types the grid does not keep. The document of a row the user added is nil.
type exportShown struct {
	mongoSource
	Places []*int   `json:"places"`
	Edited [][2]int `json:"edited"`
}

func (r *statementResult) exportShown(source *mongoSource, scope exportScope, columns []int) *exportShown {
	shown := &exportShown{mongoSource: *source, Places: []*int{}, Edited: [][2]int{}}
	for row, place := range r.exportPlaces(scope) {
		if place >= len(r.result.Rows) {
			shown.Places = append(shown.Places, nil)
			continue
		}
		shown.Places = append(shown.Places, &place)
		for i, column := range columns {
			if _, edited := r.grid.set.drafts.cells[datagrid.Cell{Row: place, Column: column}]; edited && scope != allResults {
				shown.Edited = append(shown.Edited, [2]int{row, i})
			}
		}
	}
	return shown
}

// exportJob is an export the user has chosen.
type exportJob struct {
	result  *statementResult
	format  exportFormat
	scope   exportScope
	label   string // what the result is called
	columns []int
	// again runs the statement for the rows that were not read.
	again bool
	found *exportFound // of MongoDB
	shown *mongoSource // the documents in memory
}

func (p *resultPane) newExport(format exportFormat, scope exportScope) exportJob {
	r := p.current()
	label := r.title(p.shown)
	if table := p.tab.table; table != nil {
		label = table.object.Name
	}
	if documents := p.tab.documents; documents != nil {
		label = documents.object.Name
	}
	job := exportJob{
		result: r, format: format, scope: scope, label: label, columns: r.exportColumns(scope),
		again: scope == allResults && !r.whole() && !r.Writes,
	}
	switch documents := p.tab.documents; {
	case !job.again && documents != nil:
		job.shown = &documents.shown.Source
	case !job.again && r.Documents != nil:
		job.shown = &r.Documents.mongoSource
	case !job.again:
	case documents != nil:
		conditions := &exportConditions{documents.object.Name, documents.query}
		if !documents.mongo() {
			job.found = &exportFound{Index: conditions}
		} else {
			job.found = &exportFound{Collection: conditions}
		}
	case r.Cells != nil:
		job.found = &exportFound{Command: r.ExecutedSQL}
	}
	return job
}

// export begins an export: with the options of the format, when it has some.
func (p *resultPane) export(format exportFormat, scope exportScope) {
	view := &p.current().grid
	view.finish()
	job := p.newExport(format, scope)
	if !job.again {
		view.inFull(numbersTo(len(view.set.result.Rows)), func() { p.choose(job) })
		return
	}
	p.choose(job)
}

// choose asks for the options of an export, when its format has some, and writes it.
func (p *resultPane) choose(job exportJob) {
	switch job.format.id {
	case "xlsx", "sql":
		p.exports.options.ask(job)
	default:
		p.saveExport(job, exportRequest{})
	}
}

// request fills in what is to be written to path; the options are in it already.
func (job exportJob) request(path string, request exportRequest) exportRequest {
	r := job.result
	request.target, request.Path, request.Format, request.SQL = r.at, path, job.format.id, r.SQL
	request.IncludeSQL, request.Documents = job.format.withSQL, job.found
	request.Sheet, request.Table = job.label, "Query Result"
	if target := request.into; target != nil {
		request.InsertSchema, request.Table = target.schema, target.table
	} else if source := r.grid.set.source; source != nil {
		target := insertTargetOf(source)
		request.InsertSchema, request.Table = target.schema, target.table
	} else if job.format.id == "sql" {
		request.Table = job.label
	}
	if request.InsertMode == "" {
		request.InsertMode = "batch"
	}
	if !job.again {
		if job.format.withSQL && job.scope != allResults {
			request.SQL = r.ExecutedSQL
		}
		if request.Selected != nil {
			job.columns = nil
			for _, column := range request.Selected {
				job.columns = append(job.columns, column.Index)
			}
			request.Selected = nil
		}
		request.Rows = r.exportRows(job.scope, job.columns)
		if job.shown != nil {
			request.Shown = r.exportShown(job.shown, job.scope, job.columns)
		}
	}
	for _, column := range job.columns {
		request.Columns = append(request.Columns, r.result.Columns[column])
		kind := ""
		if column < len(r.result.ColumnTypes) {
			kind = r.result.ColumnTypes[column]
		}
		request.ColumnTypes = append(request.ColumnTypes, kind)
	}
	return request
}

// fileName is what the file dialog suggests, as the web client names its files.
func (job exportJob) fileName(now time.Time) string {
	parts := []string{safeFileName(job.label)}
	if job.scope == currentPage {
		parts = append(parts, "page")
	}
	return strings.Join(append(parts, now.Format("060102150405")), "_") + "." + job.format.extension
}

func safeFileName(name string) string {
	name = strings.Map(func(r rune) rune {
		if r < ' ' || strings.ContainsRune(`\/:*?"<>|`, r) {
			return '_'
		}
		return r
	}, name)
	if name = strings.TrimLeft(name, ". "); name == "" {
		return "export"
	}
	return name
}

// exportRun is an export that is written, or was, in the dialog over the window.
type exportRun struct {
	open     bool
	path     string
	rows     int
	started  time.Time
	took     time.Duration
	finished bool
	stop     context.CancelFunc
	err      error
}

// exports is what the pane has of exports: the open list, the options and the one that
// runs.
type exports struct {
	open    bool
	options exportOptions
	run     *exportRun
}

// askForFile lets the user name a file to write to, and is false when there is none.
func (w *workspace) askForFile(options app.SaveFileOptions) (path string, ok bool) {
	path, err := app.SaveFile(options)
	if err != nil && !errors.Is(err, app.ErrCanceled) {
		w.toaster.Show(trf("Export failed: %s", err.Error()), "", ui.ToastError)
	}
	return path, err == nil
}

// saveExport asks for a file and writes to it. Rows that are in memory are written at
// once; running the statement again shows how far it is.
func (p *resultPane) saveExport(job exportJob, options exportRequest) {
	if p.tab.inSession(job.result.at) {
		options.Transaction = p.tab.session.transaction.ID
	}
	path, ok := p.tab.workspace.askForFile(app.SaveFileOptions{
		SuggestedName: job.fileName(time.Now()), DefaultExtension: job.format.extension,
		Filters: []app.FileFilter{{Name: job.format.kind, Pattern: "*." + job.format.extension}},
	})
	if !ok {
		return
	}
	p.follow("export.run", job.request(path, options), path, job.again)
}

// follow runs an export, and shows how far it is when it takes long.
func (p *resultPane) follow(method string, request any, path string, long bool) {
	w := p.tab.workspace
	toaster := &w.toaster
	ctx, stop := context.WithCancel(context.Background())
	run := &exportRun{open: long, stop: stop, path: path, started: time.Now()}
	p.exports.run = run
	hear := func(updates []exportProgress) {
		for _, update := range updates {
			run.rows = update.Rows
		}
	}
	w.background.run(func() func() {
		news := followTask(ctx, w.core.call, method, request, func(updates []exportProgress) {
			w.background.post(func() { hear(updates) })
		})
		took := time.Since(run.started)
		stop()
		return func() {
			hear(news.Updates)
			run.finished, run.took = true, took
			switch news.State {
			case taskCancelled:
				p.say(tr("Export cancelled."))
			case taskFailed:
				if run.err = errors.New(news.Error); !run.open {
					toaster.Show(trf("Export failed: %s", news.Error), "", ui.ToastError)
				}
			default:
				if !run.open {
					toaster.Show(tr("Exported"), filepath.Base(path), ui.ToastSuccess)
				}
			}
		}
	})
}

// declareExports is the button with the list of formats, at the end of the status bar.
func (p *resultPane) declareExports(r *statementResult) {
	exports := &p.exports
	trigger := ui.ButtonBase(tr("Export")).Height(24).Shrink(0).PadX(8).Gap(4).Radius(6).Items(ui.Center).
		Hover(ui.Look{}.Background(accent)).Children(func() {
		ui.Icon(lucide.Download).Size(14, 14).Color(ink.WithAlpha(0.8))
		ui.Text(tr("Export")).FontSize(12).Color(ink.WithAlpha(0.8))
		ui.Icon(ChevronDown).Size(12, 12).Color(faint(ink, false))
	})
	if trigger.Clicked() {
		exports.open = !exports.open
	}
	scopes := r.grid.scopes()
	columnWidth := func(scope exportScope) float32 {
		if scope == allResults {
			return 88
		}
		return 80
	}
	width := float32(84 + 24)
	for _, scope := range scopes {
		width += columnWidth(scope) + 4
	}
	ui.Popover(trigger, &exports.open, ui.PopoverSpec{Width: max(width, 300), Side: ui.PopoverTop, Align: ui.End, Padding: 4}, func() {
		ui.Column().FillWidth().PadX(8).PadY(6).Children(func() {
			ui.Row().FillWidth().MinHeight(32).Gap(4).Items(ui.Center).Children(func() {
				ui.Text(tr("Format")).FontSize(12).Color(mutedInk).Basis(0).Grow(1)
				for _, scope := range scopes {
					ui.Wrap(tr(scope.String())).FontSize(12).Color(mutedInk).Width(columnWidth(scope)).TextCenter()
				}
			})
			for i, format := range exportFormats {
				ui.KeyInt(i)
				ui.Row().FillWidth().MinHeight(36).Gap(4).Items(ui.Center).Children(func() {
					ui.Wrap(tr(format.label)).FontSize(14).Basis(0).Grow(1)
					for _, scope := range scopes {
						ui.Key(scope.String())
						label := exportLabel(format, scope)
						button := ui.ButtonBase(tr(label)).Size(columnWidth(scope), 32).Radius(4).Items(ui.Center).Justify(ui.Center).
							Hover(ui.Look{}.Background(accent)).Tooltip(tr(label)).Children(func() { ui.Icon(lucide.Download).Size(14, 14) })
						if button.Clicked() {
							exports.open = false
							ui.After(func() { p.export(format, scope) })
						}
					}
				})
			}
		})
		if p.tab.table == nil && p.tab.documents == nil {
			rule()
			ui.Column().FillWidth().PadX(4).PadTop(4).Children(p.transferRow)
		}
		if places := p.tabular(); len(places) > 1 && p.tab.table == nil && r.grid.databaseType != "mongodb" {
			rule()
			label := tr("Export all results from this run to one SQL INSERT file")
			all := ui.ButtonBase(label).FillWidth().MinHeight(36).PadX(8).PadY(4).MarginSides(4, 0, 4, 0).Gap(8).Radius(4).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Children(func() {
				ui.Wrap(label).FontSize(14).Basis(0).Grow(1)
				ui.Icon(lucide.Download).Size(14, 14)
			})
			if all.Clicked() {
				exports.open = false
				ui.After(p.askInserts)
			}
		}
		if !r.whole() && !r.Writes {
			ui.Wrap(tr("All results re-executes the SQL query because only the current page is loaded. Load all rows or increase the page size to export directly from memory.")).
				FontSize(12).LineHeight(19).Color(mutedInk).MarginSides(0, 8, 8, 8)
		}
	})
}

// exportLabel is an export in words.
func exportLabel(format exportFormat, scope exportScope) string {
	name := strings.NewReplacer("(", "", ")", "").Replace(format.label)
	what := map[exportScope]string{
		selectedColumns: "Selected Columns", selectedCells: "Selected Cells", selectedRows: "Selected Rows",
		currentPage: "Current Page", allResults: "Current Result Set All Data",
	}[scope]
	return trf("Export %s as %s", tr(what), name)
}

// declareExportRun shows how an export that runs the statement again is going.
func (p *resultPane) declareExportRun() {
	run := p.exports.run
	if run == nil || !run.open {
		return
	}
	ui.Key("export")
	ui.Part("done")
	doneID := ui.ID()
	pressed, reveal := false, false
	dismissed, closed := dialog{title: tr("Exporting Query Result"), width: 448, focus: doneID}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Text(filepath.Base(run.path)).FontSize(14).Color(mutedInk).Ellipsis()
			fraction, bar := float32(1), success
			switch {
			case run.err != nil:
				bar = danger
			case !run.finished:
				bar = primaryInk
				fraction = 0.3 // how many there are is not known
			}
			ui.Row().FillWidth().Height(8).Radius(4).Background(accent).Children(func() {
				ui.Row().FillHeight().WidthPercent(fraction * 100).Radius(4).Background(bar)
			})
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				switch {
				case run.err != nil:
					ui.Icon(lucide.TriangleAlert).Size(16, 16).Color(danger)
					ui.Wrap(trf("Export failed: %s", run.err.Error())).FontSize(14).Color(danger).Basis(0).Grow(1)
				case run.finished:
					ui.Icon(lucide.CircleCheck).Size(16, 16).Color(success)
					ui.Text(tr("Export completed!")).FontSize(14).Color(success)
				default:
					ui.Spinner().Size(16, 16).Color(mutedInk)
					ui.Text(tr("Fetching data from database...")).FontSize(14)
				}
			})
			took := run.took
			if !run.finished {
				took = time.Since(run.started)
			}
			ui.Text(trf("%s rows exported   Elapsed: %s", grouped(run.rows), elapsed(took))).FontSize(12).Color(mutedInk)
		})
	}, func() {
		ui.Spacer()
		if !run.finished {
			pressed = textButton(tr("Cancel"), outlineButton, nil).Hit(doneID, tr("Cancel")).Clicked()
			return
		}
		if run.err == nil {
			reveal = textButton(tr("Open containing folder"), outlineButton, &lucide.FolderOpen).Clicked()
		}
		pressed = textButton(tr("Close"), outlineButton, nil).Hit(doneID, tr("Close")).Clicked()
	})
	if reveal {
		if err := app.RevealPath(run.path); err != nil {
			p.tab.workspace.report(fmt.Errorf("Failed to open folder: %w", err))
		}
	}
	if !pressed && !dismissed && !closed {
		return
	}
	run.open = false
	if !run.finished {
		run.stop()
	}
}

// grouped is a count with commas between its thousands.
func grouped(count int) string {
	digits := strconv.Itoa(count)
	for i := len(digits) - 3; i > 0; i -= 3 {
		digits = digits[:i] + "," + digits[i:]
	}
	return digits
}

func elapsed(took time.Duration) string {
	if took < time.Second {
		return trf("%d ms", took.Milliseconds())
	}
	return trf("%.1f s", took.Seconds())
}
