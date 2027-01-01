package main

import (
	"slices"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// fullValues reads the rest of long values, of which a page has only the start. The
// cells take no input until then: what is saved or copied is never a shortened value.
type fullValues struct {
	loading   bool
	dismissed bool // the notice was closed
	// waiting is what to do once the values being read are there.
	waiting []func()
	// asked is the selection the values were last read for.
	asked datagrid.Range
}

// shortened reports whether a cell shows only the start of its value.
func (set *resultSet) shortened(cell datagrid.Cell) bool {
	_, drafted := set.drafts.cells[set.inResult(cell)]
	return !drafted && set.result.shortened[set.inResult(cell)]
}

// complete reads the full values of the cells of rows of the result, which is all of
// them for nil, and runs then once they are there.
func (f *fullValues) complete(t *tablePage, rows []int, then func()) {
	result := t.tab.results.current()
	if result == nil {
		return
	}
	if f.loading {
		f.waiting = append(f.waiting, func() { f.complete(t, rows, then) })
		return
	}
	set := &result.grid.set
	wanted := map[int]bool{}
	for cell := range set.result.shortened {
		if rows == nil || slices.Contains(rows, cell.Row) {
			wanted[cell.Row] = true
		}
	}
	if len(wanted) == 0 {
		if then != nil {
			then()
		}
		return
	}
	places := make([]int, 0, len(wanted))
	for row := range wanted {
		places = append(places, row)
	}
	slices.Sort(places)
	keys := make([][]value, len(places))
	for i, row := range places {
		keys[i] = set.keyOf(row, t.info.Table.PrimaryKeys)
	}
	f.loading = true
	run, core, at, table := t.tab.runs, t.tab.workspace.core, t.object.target, t.info.Table
	t.tab.workspace.background.run(func() func() {
		full, err := core.tableValues(at, table, keys)
		return func() {
			waiting := f.waiting
			if f.loading, f.waiting = false, nil; t.tab.runs != run {
				return
			}
			if err != nil {
				t.tab.results.say(trf("Failed to load the full large-field value: %s", err.Error()))
				return
			}
			for i, row := range places {
				for column := range set.result.Columns {
					if cell := (datagrid.Cell{Row: row, Column: column}); set.result.shortened[cell] && column < len(full[i]) {
						set.result.Rows[row][column] = full[i][column]
						delete(set.result.shortened, cell)
					}
				}
			}
			set.version++
			if then != nil {
				then()
			}
			for _, next := range waiting {
				next()
			}
		}
	})
}

// keyOf is the key of a row of the result.
func (set *resultSet) keyOf(row int, names []string) []value {
	key := make([]value, len(names))
	for i, name := range names {
		if column := slices.Index(set.result.Columns, name); column >= 0 {
			key[i] = set.result.Rows[row][column]
		}
	}
	return key
}

// holdsCopy reports whether a copy has to wait for full values. It is made then as soon
// as they are there.
func (f *fullValues) holdsCopy(t *tablePage, view *resultGrid, area datagrid.Area) bool {
	rows := view.shortenedRows(area)
	if len(rows) == 0 {
		return false
	}
	f.complete(t, rows, func() {
		if text, ok := view.copy(area); ok {
			t.tab.workspace.report(app.SetClipboardText(text))
		}
	})
	return true
}

// inFull calls then once the values of rows of the grid are here in full, which is at once
// unless a page of a table has only the start of some.
func (view *resultGrid) inFull(rows []int, then func()) {
	table, set := view.pane.tab.table, &view.set
	if table == nil || len(set.result.shortened) == 0 {
		then()
		return
	}
	places := make([]int, len(rows))
	for i, row := range rows {
		places[i] = set.place(row)
	}
	table.fill.complete(table, places, then)
}

// shortenedRows are the rows of the result with shortened values among cells.
func (view *resultGrid) shortenedRows(area datagrid.Area) []int {
	var rows []int
	if len(view.set.result.shortened) == 0 {
		return nil
	}
	area.Each(func(cell datagrid.Cell) bool {
		if row := view.set.place(cell.Row); view.set.shortened(cell) && !slices.Contains(rows, row) {
			rows = append(rows, row)
		}
		return true
	})
	return rows
}

// locate gives the changes the locators of the rows, as a column after the others.
func (changes *tableChanges) locate(locators []value) {
	name := "__DBX_ROWID" // the core's name of the column
	changes.Columns = append(slices.Clone(changes.Columns), name)
	changes.SourceColumns = append(changes.SourceColumns, &name)
	rows := make([][]value, len(changes.Rows))
	for i, row := range changes.Rows {
		rows[i] = append(slices.Clone(row), locators[i])
	}
	changes.Rows = rows
	for i, row := range changes.New {
		changes.New[i] = append(slices.Clone(row), value{})
	}
}

// follow reads the full values of the cells the user has come to, so that they can be
// edited and copied.
func (f *fullValues) follow(t *tablePage, view *resultGrid) {
	selected, ok := view.grid.Selection.Range()
	if rows := view.turned.rows; view.turned.open && len(rows) > 0 {
		selected.From, selected.To = datagrid.Cell{Row: rows[0]}, datagrid.Cell{Row: rows[len(rows)-1], Column: view.set.width() - 1}
		ok = true
	}
	if !ok || selected == f.asked || len(view.set.result.shortened) == 0 {
		return
	}
	f.asked = selected
	rows := view.shortenedRows(datagrid.Area{selected})
	if len(rows) > 0 {
		f.complete(t, rows, nil)
	}
}

var noticeInk, noticeFill, noticeLine gfx.Color

var _ = themed(func(pick shades) {
	noticeInk = pick(gfx.RGB(151, 60, 0), gfx.RGB(255, 210, 48))
	noticeFill = pick(gfx.RGBA(254, 154, 0, 0.1), gfx.RGBA(254, 154, 0, 0.1))
	noticeLine = gfx.RGBA(254, 154, 0, 0.2)
})

// declare is the notice over a page with shortened values.
func (f *fullValues) declare(t *tablePage) {
	result := t.tab.results.current()
	if result == nil {
		return
	}
	f.follow(t, &result.grid)
	if f.dismissed || len(result.result.shortened) == 0 {
		return
	}
	ui.Row().FillWidth().Height(30).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(noticeFill).Children(func() {
		ui.Icon(lucide.Info).Size(14, 14).Color(noticeInk)
		ui.Text(tr("This table is large, so only part of the long text was loaded to open it faster.")).FontSize(12).Color(noticeInk)
		load := ui.ButtonBase(tr("Load full text for this page")).Disabled(f.loading).Children(func() {
			ui.Text(tr("Load full text for this page")).FontSize(12).Weight(gfx.WeightMedium).Color(faint(noticeInk, !f.loading)).DrawOver(func(d *ui.DrawContext) {
				d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + d.Rect.Height - 1, Width: d.Rect.Width, Height: 1}, noticeInk)
			})
		})
		if load.Clicked() {
			f.complete(t, nil, nil)
		}
		ui.Spacer()
		dismiss := ui.ButtonBase(tr("Close")).Size(18, 18).Radius(6).Center().Hover(ui.Look{}.Background(noticeLine))
		dismiss.Children(func() { ui.Icon(lucide.X).Size(14, 14).Color(noticeInk.WithAlpha(0.7)) })
		if dismiss.Clicked() {
			f.dismissed = true
		}
	})
	ui.Row().FillWidth().Height(1).Shrink(0).Background(noticeLine)
}
