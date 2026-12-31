package main

import (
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
	ID          string    `json:"id"`
	Path        string    `json:"path"`
	Format      string    `json:"format"`
	SQL         string    `json:"sql"`
	Rows        [][]value `json:"rows"`
	Columns     []string  `json:"columns"`
	ColumnTypes []string  `json:"columnTypes"`
	Table       string    `json:"table"`
	Sheet       string    `json:"sheet"`

	Headers      []*string `json:"headers"`
	HeaderRows   bool      `json:"headerRows"`
	AutoFilter   bool      `json:"autoFilter"`
	BigintAsText bool      `json:"bigintAsText"`
	IncludeSQL   bool      `json:"includeSql"`

	InsertMode string         `json:"insertMode"`
	Selected   []insertColumn `json:"selectedColumns"`
}

// insertColumn is a column of a result that INSERT statements are to have.
type insertColumn struct {
	Index int    `json:"sourceIndex"`
	Name  string `json:"name"`
	// Occurrence counts the columns before it with the same name.
	Occurrence int `json:"nameOccurrence"`
}

func (core *coreSession) export(request exportRequest) (rows int, err error) {
	var reply struct {
		Rows int `json:"rows"`
	}
	err = core.call("export.run", request, &reply)
	return reply.Rows, err
}

func (core *coreSession) exported(id string) (rows int, err error) {
	var reply struct {
		Rows int `json:"rows"`
	}
	err = core.call("export.progress", map[string]string{"id": id}, &reply)
	return reply.Rows, err
}

func (core *coreSession) cancelExport(id string) error {
	return core.call("export.cancel", map[string]string{"id": id}, new(bool))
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
	if r := view.pane.current(); r.Writes && !r.whole() {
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

// exportRows are the values of a scope that are in memory. A selection and the page are
// what the grid shows, with its changes; all results are what the database returned.
func (r *statementResult) exportRows(scope exportScope, columns []int) [][]value {
	set := &r.grid.set
	rows := [][]value{}
	if scope == allResults {
		for _, row := range r.result.Rows {
			values := make([]value, len(columns))
			for i, column := range columns {
				values[i] = row[column]
			}
			rows = append(rows, values)
		}
		return rows
	}
	selection := &r.grid.grid.Selection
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
		values := make([]value, len(columns))
		for i, column := range columns {
			values[i] = set.valueAt(datagrid.Cell{Row: set.place(row), Column: column})
		}
		rows = append(rows, values)
	}
	return rows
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
}

func (p *resultPane) newExport(format exportFormat, scope exportScope) exportJob {
	r := p.current()
	label := r.title(p.shown)
	if table := p.tab.table; table != nil {
		label = table.object.Name
	}
	return exportJob{
		result: r, format: format, scope: scope, label: label, columns: r.exportColumns(scope),
		again: scope == allResults && !r.whole() && !r.Writes,
	}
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
	request.IncludeSQL = job.format.withSQL
	request.Sheet, request.Table = job.label, "Query Result"
	if source := r.grid.set.source; source != nil {
		request.Table = source.Name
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
	id       string
	path     string
	rows     int
	started  time.Time
	took     time.Duration
	finished bool
	stopped  bool // the user has cancelled it
	err      error
}

// exports is what the pane has of exports: the open list, the options and the one that
// runs.
type exports struct {
	open    bool
	options exportOptions
	run     *exportRun
	count   int
}

// askForFile lets the user name a file to write to, and is false when there is none.
func (w *workspace) askForFile(options app.SaveFileOptions) (path string, ok bool) {
	path, err := app.SaveFile(options)
	if err != nil && !errors.Is(err, app.ErrCanceled) {
		w.toaster.Show("Export failed: "+err.Error(), "", ui.ToastError)
	}
	return path, err == nil
}

// saveExport asks for a file and writes to it. Rows that are in memory are written at
// once; running the statement again shows how far it is.
func (p *resultPane) saveExport(job exportJob, options exportRequest) {
	path, ok := p.tab.workspace.askForFile(app.SaveFileOptions{
		SuggestedName: job.fileName(time.Now()), DefaultExtension: job.format.extension,
		Filters: []app.FileFilter{{Name: job.format.kind, Pattern: "*." + job.format.extension}},
	})
	if !ok {
		return
	}
	toaster := &p.tab.workspace.toaster
	request, core := job.request(path, options), p.tab.workspace.core
	p.exports.count++
	request.ID = fmt.Sprintf("viva-export-%d-%d", p.tab.id, p.exports.count)
	run := &exportRun{open: job.again, id: request.ID, path: path, started: time.Now()}
	p.exports.run = run
	p.tab.workspace.background.run(func() func() {
		rows, err := core.export(request)
		return func() {
			run.finished, run.err, run.took = true, err, time.Since(run.started)
			switch {
			case err != nil && run.stopped:
				p.say("Export cancelled.")
			case err != nil && !run.open:
				toaster.Show("Export failed: "+err.Error(), "", ui.ToastError)
			case err == nil:
				if run.rows = rows; !run.open {
					toaster.Show("Exported", filepath.Base(path), ui.ToastSuccess)
				}
			}
		}
	})
	if job.again {
		p.watchExport(run)
	}
}

// watchExport asks how many rows are written until the export is finished.
func (p *resultPane) watchExport(run *exportRun) {
	core := p.tab.workspace.core
	p.tab.workspace.background.run(func() func() {
		time.Sleep(200 * time.Millisecond)
		rows, err := core.exported(run.id)
		return func() {
			if run.finished {
				return
			}
			if err == nil {
				run.rows = rows
			}
			p.watchExport(run)
		}
	})
}

// declareExports is the button with the list of formats, at the end of the status bar.
func (p *resultPane) declareExports(r *statementResult) {
	exports := &p.exports
	trigger := ui.ButtonBase("Export").Height(24).Shrink(0).PadX(8).Gap(4).Radius(6).Items(ui.Center).
		Hover(ui.Look{}.Background(accent)).Children(func() {
		ui.Icon(lucide.Download).Size(14, 14).Color(ink.WithAlpha(0.8))
		ui.Text("Export").FontSize(12).Color(ink.WithAlpha(0.8))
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
				ui.Text("Format").FontSize(12).Color(mutedInk).Basis(0).Grow(1)
				for _, scope := range scopes {
					ui.Wrap(scope.String()).FontSize(12).Color(mutedInk).Width(columnWidth(scope)).TextCenter()
				}
			})
			for i, format := range exportFormats {
				ui.KeyInt(i)
				ui.Row().FillWidth().MinHeight(36).Gap(4).Items(ui.Center).Children(func() {
					ui.Wrap(format.label).FontSize(14).Basis(0).Grow(1)
					for _, scope := range scopes {
						ui.Key(scope.String())
						label := exportLabel(format, scope)
						button := ui.ButtonBase(label).Size(columnWidth(scope), 32).Radius(4).Items(ui.Center).Justify(ui.Center).
							Hover(ui.Look{}.Background(accent)).Tooltip(label).Children(func() { ui.Icon(lucide.Download).Size(14, 14) })
						if button.Clicked() {
							exports.open = false
							ui.After(func() { p.export(format, scope) })
						}
					}
				})
			}
		})
		if !r.whole() && !r.Writes {
			ui.Wrap("All results re-executes the SQL query because only the current page is loaded. Load all rows or increase the page size to export directly from memory.").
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
	return "Export " + what + " as " + name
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
	dismissed, closed := dialog{title: "Exporting Query Result", width: 448, focus: doneID}.declare(func() {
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
					ui.Wrap("Export failed: " + run.err.Error()).FontSize(14).Color(danger).Basis(0).Grow(1)
				case run.finished:
					ui.Icon(lucide.CircleCheck).Size(16, 16).Color(success)
					ui.Text("Export completed!").FontSize(14).Color(success)
				default:
					ui.Spinner().Size(16, 16).Color(mutedInk)
					ui.Text("Fetching data from database...").FontSize(14)
				}
			})
			took := run.took
			if !run.finished {
				took = time.Since(run.started)
			}
			ui.Text(fmt.Sprintf("%s rows exported   Elapsed: %s", grouped(run.rows), elapsed(took))).FontSize(12).Color(mutedInk)
		})
	}, func() {
		ui.Spacer()
		if !run.finished {
			pressed = textButton("Cancel", outlineButton, nil).Hit(doneID, "Cancel").Clicked()
			return
		}
		if run.err == nil {
			reveal = textButton("Open containing folder", outlineButton, &lucide.FolderOpen).Clicked()
		}
		pressed = textButton("Close", outlineButton, nil).Hit(doneID, "Close").Clicked()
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
		run.stopped = true
		core := p.tab.workspace.core
		p.tab.workspace.background.run(func() func() {
			err := core.cancelExport(run.id)
			return func() { p.tab.workspace.report(err) }
		})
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
		return fmt.Sprintf("%d ms", took.Milliseconds())
	}
	return fmt.Sprintf("%.1f s", took.Seconds())
}
