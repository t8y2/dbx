package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// rowPlace is where new rows go: beside the row that is selected, or after the last
// (the insert position of DataGrid.vue).
type rowPlace uint8

const (
	rowBelow rowPlace = iota
	rowAbove
	rowAtEnd
)

// rowAnchor is the row of the result that an added row is shown next to, counted from
// one; 0 is after the last.
type rowAnchor struct {
	by    int
	above bool
}

// insertRows adds count empty rows beside the row of the grid, or after the last when
// there is none, and returns the place of the first of them in the grid.
func (set *resultSet) insertRows(count, beside int, where rowPlace) int {
	if set.view.status == editedRows || set.view.status == deletedRows {
		set.view.status = allRows // or the rows would not be seen
	}
	at, anchor := len(set.drafts.added), rowAnchor{}
	if where != rowAtEnd && beside >= 0 {
		if added := set.added(beside); added != nil {
			at, anchor = set.place(beside)-len(set.result.Rows), added.rowAnchor
			if where == rowBelow {
				at++
			}
		} else {
			anchor = rowAnchor{by: set.place(beside) + 1, above: where == rowAbove}
			// The newest is the nearest to its row: before those that are below it already.
			if first := slices.IndexFunc(set.drafts.added, func(row addedRow) bool { return row.rowAnchor == anchor }); first >= 0 && where == rowBelow {
				at = first
			}
		}
	}
	set.change(func() bool {
		rows := make([]addedRow, count)
		for i := range rows {
			rows[i] = addedRow{values: make([]value, len(set.result.Columns)), rowAnchor: anchor}
		}
		set.drafts.added = slices.Insert(set.drafts.added, at, rows...)
		return true
	})
	place := len(set.result.Rows) + at
	if set.order != nil {
		return slices.Index(set.order, place)
	}
	return place
}

// anchored reports whether an added row is not shown after the last.
func (set *resultSet) anchored() bool {
	return slices.ContainsFunc(set.drafts.added, func(row addedRow) bool { return row.by > 0 })
}

// withAdded puts the added rows into the order of the rows of the result: beside the
// rows they were inserted at, and the others at the end, as those of a row not shown.
func (set *resultSet) withAdded(order []int) []int {
	shown := map[int]bool{}
	for _, row := range order {
		shown[row] = true
	}
	above, below := map[int][]int{}, map[int][]int{}
	var last []int
	for i, added := range set.drafts.added {
		switch row, place := added.by-1, len(set.result.Rows)+i; {
		case added.by == 0 || !shown[row]:
			last = append(last, place)
		case added.above:
			above[row] = append(above[row], place)
		default:
			below[row] = append(below[row], place)
		}
	}
	placed := make([]int, 0, len(order)+len(set.drafts.added))
	for _, row := range order {
		placed = append(append(append(placed, above[row]...), row), below[row]...)
	}
	return append(placed, last...)
}

// room is how many more rows can be added (dataGridPendingRowLimit).
func (set *resultSet) room() int {
	return max(min(100_000, 1_000_000/max(len(set.result.Columns), 1))-len(set.drafts.added), 0)
}

// appendRows adds a row for each row of fields, which go into the given columns of the
// grid in turn. Columns that take no input stay empty.
func (set *resultSet) appendRows(rows [][]field, columns []int) (dropped int) {
	if room := set.room(); len(rows) > room {
		rows, dropped = rows[:room], len(rows)-room
	}
	set.change(func() bool {
		for _, fields := range rows {
			values := make([]value, len(set.result.Columns))
			for i, input := range fields[:min(len(fields), len(columns))] {
				if column := set.column(columns[i]); set.takesInput(column) {
					values[column] = set.readField(datagrid.Cell{Row: -1, Column: columns[i]}, input)
				}
			}
			set.drafts.added = append(set.drafts.added, addedRow{values: values, touched: true})
		}
		return len(rows) > 0
	})
	return dropped
}

// selectedHeading is the row that new rows can go beside: the only one that is selected
// by its heading, or -1.
func (view *resultGrid) selectedHeading() int {
	if rows := view.grid.Selection.Rows(); len(rows) == 1 && rows[0] < view.set.rows() {
		return rows[0]
	}
	return -1
}

// addRows inserts empty rows and edits the first cell of the first.
func (view *resultGrid) addRows(count int, where rowPlace) {
	view.finish()
	row := view.set.insertRows(count, view.selectedHeading(), where)
	for column := range view.columns {
		if cell := (datagrid.Cell{Row: row, Column: column}); view.set.canEdit(cell) {
			view.grid.Edit(cell)
			return
		}
	}
}

// pasteAsNewRows adds the rows on the clipboard after the last one: into the columns
// that are selected by their headings, or from the first one on.
func (view *resultGrid) pasteAsNewRows() {
	text, err := app.ClipboardText()
	if err != nil {
		view.pane.say(err.Error())
		return
	}
	if text == "" {
		return
	}
	view.finish()
	fields := fieldsOf(text)
	if view.copied.rows != nil && text == view.copied.text {
		fields = copiedFields(view.copied.rows)
	}
	columns := view.grid.Selection.Columns()
	if len(columns) == 0 {
		columns = numbersTo(view.set.width())
	}
	if dropped := view.set.appendRows(fields, columns); dropped > 0 {
		view.pane.say(trf("Pasted %d row(s); %d row(s) were not pasted because new rows cannot be inserted here or the pending-row limit was reached.", len(fields)-dropped, dropped))
	}
}

// rowMenu is the arrow beside Add Row, and the dialog that asks how many rows.
type rowMenu struct {
	open     bool
	where    rowPlace
	asking   *resultGrid // while the dialog is open
	count    ui.Field
	position rowPlace // chosen in the dialog
}

func (p *resultPane) declareRowMenu(view *resultGrid, idle bool) {
	m := &p.rows
	arrow := arrowButton("Add Row", faint(ink, idle)).Disabled(!idle)
	if arrow.Clicked() {
		m.open = !m.open
	}
	beside := view.selectedHeading() >= 0
	ui.Menu(arrow, &m.open, func(menu *ui.MenuItems) {
		menu.Align(ui.End)
		menu.WidthRange(200, 0)
		if menu.Item(tr("Insert Multiple Rows…")).Clicked() {
			ui.After(func() { m.ask(view) })
		}
		if menu.Item(tr("Paste as new rows")).Clicked() {
			ui.After(view.pasteAsNewRows)
		}
		menu.Separator()
		for _, place := range []struct {
			label string
			where rowPlace
		}{{"Above selected row", rowAbove}, {"Below selected row", rowBelow}, {"At the end of data", rowAtEnd}} {
			if menu.Item(tr(place.label)).Checked(m.where == place.where).Disabled(!beside && place.where != rowAtEnd).Clicked() {
				m.where = place.where
			}
		}
	})
}

func (m *rowMenu) ask(view *resultGrid) {
	m.asking, m.position = view, m.where
	if view.selectedHeading() < 0 {
		m.position = rowAtEnd
	}
	m.count.SetText("1")
}

func (m *rowMenu) declare() {
	view := m.asking
	if view == nil {
		return
	}
	room, typed := view.set.room(), strings.TrimSpace(m.count.Text())
	count, err := strconv.Atoi(typed)
	valid := err == nil && count >= 1 && count <= room
	beside := view.selectedHeading() >= 0
	entered, insert, cancel := false, false, false
	question := dialog{title: tr("Insert Multiple Rows"), width: 420, icon: &lucide.Rows3, calm: true,
		about: tr("Create this many unsaved draft rows. Empty rows are ignored when saving; after saving, the display order follows the current query.")}
	dismissed, closed := question.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Column().FillWidth().Gap(8).Items(ui.Start).Children(func() {
				ui.Text(tr("Row count")).FontSize(14).Weight(500).Color(ink)
				entered = ui.TextField(&m.count, tr("Row count"), "", ui.SelectAllOnFocus()).Width(160).Height(32).AutoFocus().Submitted()
				switch {
				case err == nil && count > room:
					ui.Text(trf("Only %d more rows fit in this grid. Save or discard pending rows before adding more.", room)).FontSize(14).Color(danger)
				case !valid && typed != "":
					ui.Text(tr("Enter a whole number greater than 0.")).FontSize(14).Color(danger)
				}
				ui.Text(trf("Room for %d more rows, based on columns and unsaved rows.", room)).FontSize(12).Color(mutedInk)
			})
			ui.Column().FillWidth().Gap(6).Items(ui.Start).Children(func() {
				ui.Text(tr("Position")).FontSize(14).Weight(500).Color(ink)
				ui.Radio(&m.position, rowAbove, tr("Above selected row")).Disabled(!beside)
				ui.Radio(&m.position, rowBelow, tr("Below selected row")).Disabled(!beside)
				ui.Radio(&m.position, rowAtEnd, tr("At the end of data"))
			})
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		insert = enabled(textButton(tr("Insert"), primaryButton, nil), valid).Clicked()
	})
	switch {
	case (insert || entered) && valid:
		m.asking = nil
		ui.After(func() { view.addRows(count, m.position) })
	case cancel || dismissed || closed:
		m.asking = nil
	}
}

// arrowWidth is how wide the arrow is that opens the menu of the button before it.
const arrowWidth = 20

func arrowButton(label string, tint ui.Color) ui.Box {
	arrow := ui.ButtonBase(tr(label)).Size(arrowWidth, 18).Shrink(0).Radius(5).Center().Hover(ui.Look{}.Background(accent))
	return arrow.Children(func() { ui.Icon(ChevronDown).Size(12, 12).Color(tint) })
}
