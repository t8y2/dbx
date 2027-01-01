package main

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// tableDump is the dialog with the options of a format that has some, before the rows of
// a table are written to a file.
type tableDump struct {
	open     bool
	nodes    []*treeNode
	format   string
	standard bool // INSERT statements in standard SQL

	columns  [][]treeColumn // of each table for a workbook, for its header
	header   headerMode
	filters  bool
	asText   bool // whole numbers of 64 bits
	single   bool
	advanced bool
	batch    string // rows, as typed
	usual    int
}

// exportTables exports the rows of tables, at once or after the options.
func (w *workspace) exportTables(nodes []*treeNode, format string, standard, advanced bool) {
	settings := readExportSettings(w.settings.stored.Editor)
	d := &w.tableDump
	*d = tableDump{nodes: nodes, format: format, standard: standard, advanced: advanced, usual: settings.BatchSize, batch: strconv.Itoa(settings.BatchSize)}
	switch format {
	case "sql":
		d.open = true
	case "xlsx":
		w.background.run(func() func() {
			columns := make([][]treeColumn, len(nodes))
			for i, n := range nodes {
				// Without them the header has the names alone.
				_ = w.core.call("tree.columns", n.request(), &columns[i])
			}
			return func() {
				if slices.Equal(d.nodes, nodes) && d.format == format {
					d.columns, d.open = columns, true
				}
			}
		})
	default:
		if d.open = advanced || len(nodes) > 1; !d.open {
			d.export(w)
		}
	}
}

func (d *tableDump) commented() bool {
	return slices.ContainsFunc(d.columns, func(columns []treeColumn) bool {
		return slices.ContainsFunc(columns, func(column treeColumn) bool { return strings.TrimSpace(column.Comment) != "" })
	})
}

// describe adds what a workbook needs to know of the columns.
func (d *tableDump) describe(w *workspace, request *tableExport, columns []treeColumn) {
	request.AutoFilter, request.BigintAsText = d.filters, d.asText
	request.CommentRows = d.header == twoRowHeader
	c := w.connection(request.ConnectionID)
	comments := make([]*string, len(columns))
	types := make([]*string, len(columns))
	typed, commented := d.asText, false
	for i, column := range columns {
		request.Columns = append(request.Columns, column.Name)
		if column.PrimaryKey {
			request.PrimaryKeys = append(request.PrimaryKeys, column.Name)
		}
		if d.asText || c.DatabaseType == "postgres" && strings.EqualFold(strings.TrimSpace(column.DataType), "bytea") {
			types[i], typed = &column.DataType, true
		}
		comment := strings.TrimSpace(column.Comment)
		if comment == "" || d.header == nameHeader {
			continue
		}
		if d.header == nameAndCommentHeader {
			comment = fmt.Sprintf("%s (%s)", column.Name, comment)
		}
		comments[i], commented = &comment, true
	}
	if typed {
		request.ColumnTypes = types
	}
	if commented {
		request.ColumnComments = comments
	}
}

func (d *tableDump) export(w *workspace) {
	if len(d.nodes) > 1 {
		d.exportSeveral(w)
		return
	}
	n := d.nodes[0]
	kind := map[string]string{"csv": "CSV", "json": "JSON", "sql": "SQL", "xlsx": "Excel"}[d.format]
	path, err := app.SaveFile(app.SaveFileOptions{
		SuggestedName: safeFileName(n.object.Name) + "." + d.format, DefaultExtension: d.format,
		Filters: []app.FileFilter{{Name: kind, Pattern: "*." + d.format}},
	})
	if err != nil {
		w.reportPicker(err)
		return
	}
	d.open = false
	w.runExport(d.request(w, 0, path), func(done bool) {
		if done {
			w.tasks.say(w, "Exported", path)
		}
	})
}

// exportSeveral writes a file for each table into a folder, one after the other.
func (d *tableDump) exportSeveral(w *workspace) {
	directory, err := app.OpenDirectory(app.OpenDirectoryOptions{Title: tr("Select export folder")})
	if err != nil {
		w.reportPicker(err)
		return
	}
	d.open = false
	requests := make([]tableExport, len(d.nodes))
	taken := map[string]bool{}
	for i, n := range d.nodes {
		requests[i] = d.request(w, i, freePath(filepath.Join(directory, safeFileName(n.object.Name)), d.format, taken))
	}
	exported := 0
	var next func(i int)
	next = func(i int) {
		if i == len(requests) {
			if exported > 0 {
				w.toast(trf("Exported %d tables", exported))
			}
			return
		}
		w.runExport(requests[i], func(done bool) {
			if done {
				exported++
			}
			next(i + 1)
		})
	}
	next(0)
}

// freePath is a path that no file has and that was not given to another table.
func freePath(base, extension string, taken map[string]bool) string {
	path := base + "." + extension
	for i := 2; ; i++ {
		_, err := os.Lstat(path)
		if os.IsNotExist(err) && !taken[strings.ToLower(path)] { // names can differ in case alone
			taken[strings.ToLower(path)] = true
			return path
		}
		path = fmt.Sprintf("%s (%d).%s", base, i, extension)
	}
}

// request is what the core is asked to write for table i.
func (d *tableDump) request(w *workspace, i int, path string) tableExport {
	n := d.nodes[i]
	request := tableExport{
		target: n.at, Table: n.object.Name, Path: path, Format: d.format, Mode: insertMode(d.single), Dialect: insertDialect(d.standard),
		BatchSize: typedNumber(d.batch, minBatchRows, maxBatchRows, d.usual),
	}
	readExportSettings(w.settings.stored.Editor).apply(&request)
	// To count the rows of a view the server may have to make all of them first.
	mysql := w.connection(n.at.ConnectionID).DatabaseType == "mysql"
	request.SkipCount = d.format == "sql" || mysql && n.of == viewKind
	if d.format == "xlsx" {
		d.describe(w, &request, d.columns[i])
	}
	return request
}

func (w *workspace) runExport(request tableExport, finished func(done bool)) {
	task := &backgroundTask{icon: lucide.LoaderCircle, spins: true, title: filepath.Base(request.Path), path: request.Path}
	runTask(w, task, "export.table", request, func(progress tableProgress) {
		if progress.Total != nil && *progress.Total > 0 {
			task.share = float32(progress.Rows) / float32(*progress.Total)
			task.counts = grouped(progress.Rows) + " / " + grouped(*progress.Total)
		} else {
			task.counts = trf("%s rows", grouped(progress.Rows))
		}
	}, func() {
		switch task.state {
		case taskFailed:
			w.toaster.Show(trf("Export failed: %s", task.failure), "", ui.ToastError)
		case taskCancelled:
			task.detail = func() { smallText(tr("No file was written.")) }
		}
		finished(task.state == taskDone)
	})
}

func (w *workspace) declareTableExport() {
	d := &w.tableDump
	if !d.open {
		return
	}
	frame := dialog{title: tr("Export Options"), width: 384, compact: true, stays: true}
	switch d.format {
	case "sql":
		frame.title, frame.width = tr("SQL INSERT Export Mode"), 448
	case "csv", "json":
		frame.title, frame.width = trf("Export %s", strings.ToUpper(d.format)), 448
	}
	frame.focus = dialogPart("table export", "confirm")
	confirmed, cancelled := false, false
	_, closed := frame.declare(func() {
		gap := float32(12)
		if d.format == "xlsx" {
			gap = 20
		}
		ui.Column().FillWidth().PadY(8).Gap(gap).Children(func() {
			switch d.format {
			case "sql":
				d.declareInsert()
			case "xlsx":
				d.declareWorkbook()
			}
			d.declareAdvanced()
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		confirmed = textButton(tr("Confirm"), primaryButton, nil).Hit(frame.focus, tr("Confirm")).Clicked()
	})
	if confirmed {
		ui.After(func() { d.export(w) })
	} else if cancelled || closed {
		d.open = false
	}
}

func (d *tableDump) declareInsert() {
	ui.Text(tr("Choose how rows are written to the SQL INSERT file:")).FontSize(14).LineHeight(20).Color(mutedInk)
	card := func(single bool, label, about string) {
		card := ui.RadioBase(&d.single, single, label).Row().FillWidth().Pad(12).Gap(12).Radius(6).Border(1, hairline).Justify(ui.Start).
			Items(ui.Start).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.5))).Focus(focusLook())
		card.Children(func() {
			radioDisc(d.single == single, 16).MarginTop(2)
			ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
				ui.Text(tr(label)).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
				ui.Wrap(tr(about)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
			})
		})
	}
	card(false, "Batch append", "Combine multiple rows into each INSERT statement for smaller files and faster execution.")
	card(true, "One row per statement", "Write one complete INSERT statement per row for easier individual execution and troubleshooting.")
}

func (d *tableDump) declareWorkbook() {
	quiet := func(text string) {
		ui.Wrap(tr(text)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}
	if d.commented() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			quiet("Choose the header format for the exported Excel file:")
			for mode, label := range headerModes {
				ui.KeyInt(mode)
				radioLine(&d.header, headerMode(mode), label, 16, func() ui.Box {
					return ui.Wrap(tr(label)).FontSize(14).LineHeight(20).Color(ink).Basis(0).Grow(1)
				}).FillWidth()
			}
			if d.header == twoRowHeader {
				ui.Wrap(tr("Row 1 keeps the column names, row 2 lists the comments, and data starts at row 3 — delete the comment row before re-importing to match the column names.")).
					FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
			}
		})
	}
	ui.Column().FillWidth().Gap(12).Children(func() {
		quiet("Choose whether the exported Excel file includes filters:")
		ui.Row().Gap(6).Items(ui.Center).Children(func() {
			checkLine(&d.filters, "Include filters")
			helpMark("Adds filter dropdown buttons to the exported Excel header without changing the exported data.")
		})
	})
	checkLine(&d.asText, "Export BIGINT as text")
}

func (d *tableDump) declareAdvanced() {
	batch := typedNumber(d.batch, minBatchRows, maxBatchRows, d.usual)
	ui.Column().FillWidth().Children(func() {
		rule()
		summary := ui.DisclosureBase(&d.advanced, "Advanced settings").Row().Height(20).MarginTop(12).Gap(5).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
		summary.Children(func() {
			disclosureMark(d.advanced)
			ui.Text(tr("Advanced settings")).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
			if batch != d.usual {
				ui.Text(trf("%s rows per batch", grouped(batch))).FontSize(14).Color(mutedInk).MarginLeft(3)
			}
		})
		if !d.advanced {
			return
		}
		ui.Row().FillWidth().MarginTop(12).Items(ui.Center).Gap(4).Children(func() {
			ui.Text(tr("Export batch size")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			helpMark("Rows fetched per batch when exporting data (100-100000).")
			ui.Spacer()
			ui.TextField(&d.batch, tr("Export batch size"), "").Width(112).Height(32)
		})
		if batch != d.usual {
			ui.Row().FillWidth().MarginTop(12).Justify(ui.End).Children(func() {
				if workButton("Reset to defaults", quietButton, nil).Clicked() {
					d.batch = strconv.Itoa(d.usual)
				}
			})
		}
	})
}

// tableExportMenu is the entries of the sidebar's menu that export the rows of a table.
func (s *sidebar) tableExportMenu(menu *ui.MenuItems, n *treeNode) {
	nodes := s.several(n, hasRows)
	item := func(label, format string, standard, advanced bool) {
		name := trf("Export Data · %s", tr(label))
		if len(nodes) > 1 {
			name = trf("Export Data (%d tables)", len(nodes)) + " · " + tr(label)
		}
		if menu.Item(name).Icon(lucide.Upload).Clicked() {
			ui.After(func() { s.workspace.exportTables(nodes, format, standard, advanced) })
		}
	}
	item("CSV", "csv", false, false)
	item("JSON", "json", false, false)
	item("SQL INSERT", "sql", false, false)
	item("Standard SQL INSERT", "sql", true, false)
	item("XLSX", "xlsx", false, false)
	if len(nodes) > 1 { // the options are asked for anyway
		return
	}
	item("Export CSV (Advanced settings)", "csv", false, true)
	item("Export JSON (Advanced settings)", "json", false, true)
}
