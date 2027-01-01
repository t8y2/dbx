package main

import (
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// resultTransfer is the dialog that writes a result to a table of any connection:
// QueryResultTransferDialog.vue.
type resultTransfer struct {
	open   bool
	result *statementResult
	to     placeFields
	table  string
	create bool
	// overwrite deletes the rows of a table that is there first.
	overwrite bool
	mapped    bool
	columns   []movedColumn

	review  transferLook
	task    *backgroundTask // the one that runs, or ran last
	failure string
	failed  ui.TextSelectionState
}

type transferLook uint8

const (
	notLooking    transferLook = iota
	lookOnly                   // the plan is shown to read
	lookToConfirm              // and here to agree to
)

// movedColumn is a column of the result with its name in the table.
type movedColumn struct {
	At   int    `json:"at"`
	Name string `json:"name"`
	Kind string `json:"kind"`
	// Origin is its name in the table that the result was read from.
	Origin string `json:"origin,omitempty"`

	source string // its name in the result
	left   bool   // it is not written
}

type resultTransferRequest struct {
	Source      target        `json:"source"`
	SQL         string        `json:"sql"`
	Rows        [][]value     `json:"rows"`
	Width       int           `json:"width"`
	Columns     []movedColumn `json:"columns"`
	SourceTable *movedTable   `json:"sourceTable,omitempty"`
	To          target        `json:"to"`
	Table       string        `json:"table"`
	Create      bool          `json:"create"`
	Overwrite   bool          `json:"overwrite"`
	Mapped      bool          `json:"mapped"`
}

type movedTable struct {
	Schema string `json:"schema"`
	Name   string `json:"name"`
}

// takesResults are the databases with a transaction for all of a transfer; takes_results in
// result_transfer.rs is the same list.
var takesResults = strings.Fields("mysql postgres sqlite sqlserver oracle oceanbase-oracle dameng yashandb kingbase highgo vastbase h2 db2 iris goldendb")

// transfer opens the dialog for the result on screen.
func (p *resultPane) transfer() {
	r, w := p.current(), p.tab.workspace
	if r == nil || !r.hasRows() {
		return
	}
	r.grid.finish()
	d := &w.resultTransfer
	*d = resultTransfer{open: true, result: r, create: true, table: "query_result", to: placeFields{loads: d.to.loads}}
	if source := r.grid.set.source; source != nil {
		d.table = tableNameOf(source.Name)
	}
	names := uniqueNames(r.result.Columns)
	for i, name := range r.result.Columns {
		column := movedColumn{At: i, Name: names[i], source: name}
		if i < len(r.result.ColumnTypes) {
			column.Kind = r.result.ColumnTypes[i]
		}
		if described := r.grid.set.described(i); described != nil {
			column.Origin = described.Name
		}
		d.columns = append(d.columns, column)
	}
}

// tableNameOf is a name for a table that needs no quotes anywhere.
func tableNameOf(name string) string {
	name = strings.Map(func(r rune) rune {
		if r < 0x80 && (r == '_' || r >= '0' && r <= '9' || r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z') {
			return r
		}
		return '_'
	}, name)
	if strings.Trim(name, "_") == "" {
		return "query_result"
	}
	return name
}

// uniqueNames gives each column of a result a name of its own, as a table needs.
func uniqueNames(columns []string) []string {
	taken := map[string]bool{}
	names := make([]string, len(columns))
	for i, name := range columns {
		name = strings.TrimSpace(name)
		if name == "" {
			name = fmt.Sprintf("column_%d", i+1)
		}
		unique := name
		for n := 2; taken[strings.ToLower(unique)]; n++ {
			unique = fmt.Sprintf("%s_%d", name, n)
		}
		taken[strings.ToLower(unique)] = true
		names[i] = unique
	}
	return names
}

// moved are the columns that are written.
func (d *resultTransfer) moved() []movedColumn {
	columns := slices.Clone(d.columns)
	if !d.mapped {
		names := uniqueNames(d.result.result.Columns)
		for i := range columns {
			columns[i].Name = names[i]
		}
		return columns
	}
	columns = slices.DeleteFunc(columns, func(column movedColumn) bool { return column.left })
	for i := range columns {
		columns[i].Name = strings.TrimSpace(columns[i].Name)
	}
	return columns
}

// problem is what is wrong with the names of the columns, or "".
func (d *resultTransfer) problem() string {
	columns, seen := d.moved(), map[string]bool{}
	if len(columns) == 0 {
		return "The result contains no columns that can be written to the target table."
	}
	for _, column := range columns {
		name := strings.ToLower(column.Name)
		if name == "" || seen[name] || strings.Contains(name, "\x00") {
			return "Target column names must be nonempty and unique."
		}
		seen[name] = true
	}
	return ""
}

func (d *resultTransfer) running() bool { return d.task != nil && d.task.state == taskRunning }

func (d *resultTransfer) ready() bool {
	at := d.to.at
	return !d.running() && !d.to.loading && at.ConnectionID != "" && at.Database != "" && (len(d.to.schemas) == 0 || at.Schema != "") &&
		strings.TrimSpace(d.table) != "" && d.problem() == ""
}

// request is what the core is asked for. A result that is here as a whole is not read again.
func (d *resultTransfer) request() resultTransferRequest {
	r := d.result
	request := resultTransferRequest{
		Source: r.at, SQL: r.SQL, Width: len(r.result.Columns), Columns: d.moved(), To: d.to.at, Table: strings.TrimSpace(d.table),
		Create: d.create, Overwrite: d.overwrite && !d.create, Mapped: d.mapped,
	}
	if r.whole() {
		request.Rows = r.exportRows(allResults, numbersTo(request.Width))
	}
	if source := r.grid.set.source; source != nil && len(r.grid.set.table) > 0 {
		request.SourceTable = &movedTable{source.Schema, source.Name}
	}
	return request
}

// place names a database, a schema and a table with their connection.
func placeName(w *workspace, at target, table string) string {
	parts := []string{w.connectionName(at.ConnectionID), at.Database, at.Schema, table}
	return strings.Join(slices.DeleteFunc(parts, func(part string) bool { return part == "" }), " / ")
}

func (d *resultTransfer) start(w *workspace) {
	if !d.ready() {
		return
	}
	if d.result.Writes && !d.result.whole() {
		d.failure = tr("This result uses an active cursor or manual transaction. Load all rows in the result grid before transferring it.")
		return
	}
	request := d.request()
	what := "INSERT INTO "
	if request.Overwrite {
		what = "DELETE FROM "
	}
	w.gate.ask(w, request.To, "Export to Database", what+request.Table, func() {
		d.failure = ""
		task := &backgroundTask{icon: lucide.ArrowRightLeft, title: tr("Export to Database") + ": " + request.Table}
		d.task = task
		runTask(w, task, "result.transfer", request, func(progress struct{ Rows, Total int }) {
			task.counts = trf("%s / %s rows", grouped(progress.Rows), grouped(progress.Total))
		}, func() {
			if request.Create && task.state == taskDone {
				w.tablesChanged(request.To)
			}
			w.tableChanged(objectRequest{target: request.To, Name: request.Table, Kind: tableKind})
			mine := d.open && d.task == task
			switch {
			case task.state == taskDone:
				w.toaster.Show(tr("Query result exported to database"), request.Table, ui.ToastSuccess)
				d.open = d.open && !mine
			case mine:
				d.failure = task.failure
			}
		})
	})
}

func (d *resultTransfer) declare(w *workspace) {
	if !d.open {
		return
	}
	at := &d.to.at
	running := d.running()
	cancelled, looked, started := false, false, false
	rows, columns := len(d.result.result.Rows), len(d.result.result.Columns)
	icon := lucide.ArrowRightLeft
	dismissed, closed := dialog{title: tr("Export to Database"), icon: &icon, calm: true, width: 560, compact: true, stays: true, foot: workFoot}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			smallText(trf("%s · %d columns · %d loaded rows", d.result.at.Database, columns, rows))
			titled("Target Connection", func() {
				w.connectionChoice("Target Connection", &at.ConnectionID, func(c *connection) bool { return slices.Contains(takesResults, c.DatabaseType) })
			}).FillWidth()
			ui.Row().FillWidth().Gap(12).Children(func() {
				titled("Target Database", func() {
					choice("Target Database", "Select database", &at.Database, d.to.databases, itself).Disabled(running || len(d.to.databases) == 0)
				}).Basis(0).Grow(1)
				if len(d.to.schemas) > 0 {
					titled("Target Schema", func() { choice("Target Schema", "Select schema", &at.Schema, d.to.schemas, itself).Disabled(running) }).Basis(0).Grow(1)
				}
			})
			if d.to.failure != "" {
				ui.Wrap(d.to.failure).FontSize(12).Color(danger).FillWidth()
			}
			titled("Target table", func() {
				ui.TextField(&d.table, tr("Target table"), "").FillWidth().Height(32).FontSize(12).Disabled(running)
			}).FillWidth()
			ui.Flow().FillWidth().Gap(16).Items(ui.Center).Children(func() {
				smallCheck(&d.create, "Create target table").Disabled(running)
				way := func(overwrite bool, label string) {
					line := radioLine(&d.overwrite, overwrite, tr(label), 14, func() ui.Box { return ui.Text(tr(label)).FontSize(12).LineHeight(16) })
					enabled(line, !running && !d.create)
				}
				way(false, "Append (INSERT)")
				way(true, "Overwrite (DELETE + INSERT)")
			})
			smallCheck(&d.mapped, "Column Mapping").Disabled(running)
			if d.mapped {
				d.declareMapping(running)
			}
			if running {
				smallText(tr("Writing query result to the target database…") + " " + d.task.counts)
			}
			if d.failure != "" {
				failureLine(d.failure, &d.failed)
			}
		})
	}, func() {
		ui.Spacer()
		cancelled = workButton("Cancel", outlineButton, nil).Clicked()
		looked = enabled(workButton("Execution preview", outlineButton, nil), d.ready()).Clicked()
		started = enabled(workButton("Start Transfer", primaryButton, &icon), d.ready()).Clicked()
	})
	d.to.follow(w, func() {
		if len(d.to.schemas) > 0 {
			at.Schema = usualSchema(d.to.schemas, at.Schema)
			d.to.shown = *at
		}
	})
	switch {
	case looked:
		d.review = lookOnly
	case started:
		d.review = lookToConfirm
	case cancelled && running:
		d.task.stop()
	case cancelled || dismissed || closed:
		d.open = running && !closed && !dismissed // it goes on in the list of tasks
	}
	d.declareReview(w)
}

func (d *resultTransfer) declareMapping(running bool) {
	ui.Column().FillWidth().Radius(6).Border(1, hairline).Clip().Children(func() {
		ui.Row().FillWidth().Height(28).PadX(8).Gap(12).Items(ui.Center).Background(muted).Children(func() {
			for _, title := range []string{"Source column", "Target column"} {
				ui.Key(title)
				ui.Text(tr(title)).FontSize(12).Basis(0).Grow(1)
			}
		})
		ui.Scroll().FillWidth().MaxHeight(min(160, max(68, ui.PageBounds().Height-500))).Lazy().Children(func() {
			for i := range d.columns {
				column := &d.columns[i]
				ui.KeyInt(i)
				ui.Row().FillWidth().Height(34).Shrink(0).PadX(8).Gap(12).Items(ui.Center).Children(func() {
					on := !column.left
					label := fmt.Sprintf("%d · %s", column.At+1, column.source)
					if ui.Checkbox(&on, label).FontSize(12).Basis(0).Grow(1).Disabled(running).Changed() {
						column.left = !on
					}
					ui.TextField(&column.Name, fmt.Sprintf("%s %d", tr("Target column"), column.At+1), "").Basis(0).Grow(1).Height(28).FontSize(12).Disabled(running || column.left)
				})
			}
		})
	})
	if problem := d.problem(); problem != "" {
		ui.Wrap(tr(problem)).FontSize(12).Color(danger).FillWidth()
	}
}

// declareReview shows what a transfer would do, and asks for it where it is to start.
func (d *resultTransfer) declareReview(w *workspace) {
	if d.review == notLooking {
		return
	}
	title, about := "Execution preview", "Review this transfer. Preview does not write to the target database."
	if d.review == lookToConfirm {
		title, about = trIn("grid.exportDatabaseConfirmTitle", "Confirm transfer"), "Review the destination and operations. Confirming will start writing to the target database."
	}
	plan := "Append rows to the existing target table (INSERT), preserving existing data"
	switch {
	case d.create:
		plan = "Create target table → insert rows (stop if the table exists; do not delete it)"
	case d.overwrite:
		plan = "Delete ALL existing target rows (DELETE without WHERE) → insert this result"
	}
	var columns []string
	for _, column := range d.moved() {
		name := column.source
		if column.Name != column.source {
			name += " → " + column.Name
		}
		columns = append(columns, name)
	}
	source := ""
	if table := d.result.grid.set.source; table != nil {
		source = table.Name
	}
	back, agreed := false, false
	dismissed, closed := dialog{title: tr(title), width: 640, compact: true, stays: true, foot: workFoot}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Wrap(tr(about)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			for _, fact := range [][2]string{
				{trIn("grid.exportDatabaseSource", "Source"), placeName(w, d.result.at, source)},
				{trIn("grid.exportDatabaseTarget", "Destination"), placeName(w, d.to.at, strings.TrimSpace(d.table))},
				{"Data size", trf("Currently loaded: %d rows · %d columns", len(d.result.result.Rows), len(columns))},
				{trIn("grid.exportDatabaseOperations", "Planned operations"), tr(plan)},
				{"Source result columns", strings.Join(columns, ", ")},
			} {
				ui.Key(fact[0])
				ui.Row().FillWidth().Gap(12).Children(func() {
					ui.Text(tr(fact[0])).FontSize(12).LineHeight(16).Color(mutedInk).Width(140).Shrink(0)
					ui.Scroll().Basis(0).Grow(1).MaxHeight(112).Children(func() { ui.Wrap(fact[1]).FontSize(12).LineHeight(16).FillWidth() })
				})
			}
			noteText("This shows the currently loaded row count. Execution loads the full exportable result and checks row limits, the target table and column compatibility. The actual transferred row count depends on the complete result.")
			if d.overwrite && !d.create {
				ui.Row().FillWidth().Pad(12).Radius(6).Border(1, danger.WithAlpha(0.4)).Background(danger.WithAlpha(0.1)).Children(func() {
					ui.Wrap(tr("Overwrite deletes ALL existing rows in the target table, including data absent from this result. Verify the target connection, database and table.")).
						FontSize(14).LineHeight(20).Color(danger).Basis(0).Grow(1)
				})
			}
		})
	}, func() {
		ui.Spacer()
		back = workButton(trIn("grid.exportDatabaseBack", "Back to settings"), outlineButton, nil).Clicked()
		if d.review == lookToConfirm {
			kind := primaryButton
			if d.overwrite && !d.create {
				kind = dangerButton
			}
			agreed = workButton(trIn("grid.exportDatabaseConfirm", "Confirm transfer"), kind, nil).Clicked()
		}
	})
	if agreed {
		ui.After(func() { d.start(w) })
	}
	if agreed || back || dismissed || closed {
		d.review = notLooking
	}
}

// transferRow is the way to the dialog in the list of exports.
func (p *resultPane) transferRow() {
	label := tr("Export to Database")
	row := ui.ButtonBase(label).FillWidth().MinHeight(36).PadX(8).PadY(4).Gap(8).Radius(4).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Children(func() {
		ui.Text(label).FontSize(14).Basis(0).Grow(1).Color(gfx.Color(ink))
		ui.Icon(lucide.ArrowRightLeft).Size(14, 14)
	})
	if row.Clicked() {
		p.exports.open = false
		ui.After(p.transfer)
	}
}
