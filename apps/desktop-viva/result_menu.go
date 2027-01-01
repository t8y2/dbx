package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// menu is the context menu of the grid: of a cell, of a row by its heading, or of a
// column by its heading. The order is that of dataGridContextMenu.ts of the web client.
func (view *resultGrid) menu(menu *ui.MenuItems) {
	smallMenu(menu)
	at := view.grid.MenuCell()
	if len(view.grid.Selection.Area()) == 0 {
		return
	}
	if at.Row < 0 {
		view.headingItems(menu, at.Column)
	} else {
		view.cellItems(menu, at)
	}
	menu.Separator()
	if view.pane.tab.table != nil && at.Row >= 0 && len(view.set.result.Rows) > 0 && menu.Item(tr("Data quality report")).Icon(lucide.ChartColumn).Clicked() {
		view.pane.fields.show(&view.set.result)
	}
	menu.Sub(tr("Export"), view.exportItems).Icon(lucide.Upload)
	menu.Separator()
	idle := !view.pane.loading && !view.pane.saving
	if menu.Item(tr("Refresh")).Icon(lucide.RefreshCcw).Keys(ui.Primary, "r").Disabled(!idle).Clicked() {
		view.pane.refresh()
	}
	if table := view.pane.tab.table; table != nil && table.info != nil && table.object.Kind == tableKind && view.set.pending() == 0 {
		if menu.Item(tr("Quick refresh (reuse cached schema)")).Icon(lucide.RefreshCcw).Disabled(!idle).Clicked() {
			table.read(table.query, view.pane.current().page, false, nil)
		}
	}
}

func (view *resultGrid) cellItems(menu *ui.MenuItems, at datagrid.Cell) {
	set := &view.set
	inColumn := at.Column >= 0
	if inColumn {
		place := set.column(at.Column)
		view.sortItems(menu, place)
		if set.view.sort != nil && menu.Item(tr("Clear Sort")).Icon(lucide.Eraser).Clicked() {
			view.pane.sort(nil)
		}
		menu.Separator()
		menu.Sub(tr("Filter"), func(menu *ui.MenuItems) { smallMenu(menu); view.filterItems(menu, place, set.at(at)) }).Icon(lucide.Funnel)
		menu.Separator()
		menu.Sub(tr("Highlight"), func(menu *ui.MenuItems) { smallMenu(menu); view.highlightItems(menu, view.menuColumns(at)) }).Icon(lucide.Highlighter)
		menu.Separator()
		view.hideIdenticalItem(menu)
		if menu.Item(tr("Open Cell Details")).Icon(lucide.Maximize2).Clicked() {
			if !view.grid.Selection.Contains(at) || len(view.grid.Selection.Columns()) > 0 {
				view.grid.Selection.Select(at)
			}
			view.pane.detail.open = true
		}
		if menu.Item(tr("Open Column Details")).Icon(lucide.TableProperties).Clicked() {
			view.inFull(numbersTo(set.rows()), func() { view.pane.record.openColumn(view, place) })
		}
	}
	if menu.Item(tr("Open Row Details")).Icon(lucide.ListTree).Clicked() {
		view.inFull([]int{at.Row}, func() { view.pane.record.openRow(view, at.Row) })
	}
	if inColumn && view.looksUp(at) && menu.Item(tr("Look up this value in another table")).Icon(lucide.ArrowUpRight).Clicked() {
		view.pane.lookup.begin(view, set.column(at.Column), set.at(at))
	}
	menu.Separator()
	menu.Sub(tr("Copy"), func(menu *ui.MenuItems) { smallMenu(menu); view.copyItems(menu, at) }).Icon(lucide.Copy)
	if set.editable && inColumn {
		if menu.Item(tr("Paste text into this cell")).Icon(lucide.ClipboardPaste).Disabled(!set.canEdit(at)).Clicked() {
			view.pasteInto(at)
		}
	}
	view.changeItems(menu, inColumn)
	if menu.Item(tr("Transpose Row")).Icon(lucide.Rows3).Clicked() {
		view.transpose()
	}
	if inColumn && menu.Item(trIn("grid.clearSelection", "Clear Selection")).Icon(lucide.SquareDashed).Clicked() {
		view.grid.Selection.Clear()
	}
	if set.editable {
		menu.Separator()
		view.rowItems(menu)
	}
}

// changeItems change the selected cells.
func (view *resultGrid) changeItems(menu *ui.MenuItems, setNull bool) {
	set, area := &view.set, view.grid.Selection.Area()
	if !set.editable {
		return
	}
	writable := false
	area.Each(func(cell datagrid.Cell) bool { writable = set.canEdit(cell); return !writable })
	if len(view.grid.Selection.Rows()) > 0 {
		return
	}
	if setNull && menu.Item(tr("Set NULL")).Icon(lucide.X).Disabled(!writable).Clicked() {
		set.clear(area)
	}
	if menu.Item(tr("Bulk Edit Selection")).Icon(lucide.Pencil).Disabled(!writable).Clicked() {
		view.pane.changes.ask(view, false)
	}
	menu.Sub(tr("Generate Value"), func(menu *ui.MenuItems) { smallMenu(menu); view.generateItems(menu) }).Icon(lucide.WandSparkles).Disabled(!writable)
	if edited := set.edited(area); len(edited) > 0 {
		label := "Revert Cell"
		if len(edited) > 1 {
			label = trf("Revert Selected Cells (%d)", len(edited))
		}
		if menu.Item(tr(label)).Icon(lucide.RotateCcw).Disabled(set.saving).Clicked() {
			set.revertAll(edited)
		}
	}
}

// rowItems are the commands for the rows the selection is in.
func (view *resultGrid) rowItems(menu *ui.MenuItems) {
	set, rows := &view.set, view.targetRows()
	deletable := set.deletable(rows)
	several := func(one, many string, count int) string {
		if count > 1 {
			return trf(many, count)
		}
		return one
	}
	if set.grows() && menu.Item(tr(several("Clone as New Row", "Clone %d as New Rows", len(rows)))).Icon(lucide.CopyPlus).Disabled(set.saving).Clicked() {
		view.inFull(rows, func() {
			set.clone(rows)
			view.last = true
		})
	}
	edited := map[int]bool{}
	var cells []datagrid.Cell
	for _, row := range rows {
		whole := datagrid.Area{{From: datagrid.Cell{Row: row}, To: datagrid.Cell{Row: row, Column: set.width() - 1}}}
		for _, cell := range set.edited(whole) {
			edited[row] = true
			cells = append(cells, cell)
		}
	}
	if len(cells) > 0 && menu.Item(tr(several("Revert Row Changes", "Revert Changes in %d Rows", len(edited)))).Icon(lucide.RotateCcw).Disabled(set.saving).Clicked() {
		set.revertAll(cells)
	}
	if deleted := len(rows) - len(deletable); deleted > 0 && !set.saving {
		if menu.Item(tr(several("Restore Row", "Restore %d Rows", deleted))).Icon(lucide.Undo2).Clicked() {
			set.restoreRows(rows)
		}
	}
	if len(deletable) == 0 {
		return
	}
	menu.Separator()
	menu.Sub(tr("Dangerous Operation"), func(menu *ui.MenuItems) {
		smallMenu(menu)
		if menu.Item(tr(deleteLabel(len(deletable)))).Icon(lucide.Trash2).Destructive().Clicked() {
			view.askToDelete(rows)
		}
	}).Icon(lucide.TriangleAlert).Destructive()
}

// menuColumns are the columns of the result a command of a column is for: those selected
// by their headings when at is in one of them, and otherwise its own.
func (view *resultGrid) menuColumns(at datagrid.Cell) []int {
	columns := view.grid.Selection.Columns()
	if !slices.Contains(columns, at.Column) {
		columns = []int{at.Column}
	}
	places := make([]int, len(columns))
	for i, column := range columns {
		places[i] = view.set.column(column)
	}
	return places
}

func (view *resultGrid) headingItems(menu *ui.MenuItems, column int) {
	set, page := &view.set, ui.CurrentPage()
	if table := view.pane.tab.table; table != nil && table.info != nil {
		if menu.Item(tr("Add rule")).Icon(lucide.Funnel).Disabled(set.pending() > 0 || view.pane.loading).Clicked() {
			table.filter.addFor(set.result.Columns[set.column(column)])
		}
	}
	place, places := set.column(column), view.menuColumns(datagrid.Cell{Column: column})
	names := make([]string, len(places))
	for i, place := range places {
		names[i] = set.result.Columns[place]
	}
	label := "Copy Column Name"
	if len(names) > 1 {
		label = trf("Copy Selected Column Names (%d)", len(names))
	}
	if menu.Item(tr(label)).Icon(lucide.Copy).Clicked() {
		view.put(page, strings.Join(names, "\n"), nil)
	}
	if menu.Item(tr("Copy Column Metadata")).Icon(lucide.Copy).Clicked() {
		view.put(page, view.columnMetadata(places), nil)
	}
	menu.Sub(tr("Copy Column Names"), func(menu *ui.MenuItems) { smallMenu(menu); view.columnNameItems(menu) }).Icon(lucide.Copy)
	if menu.Item(tr("Open Column Details")).Icon(lucide.TableProperties).Clicked() {
		view.inFull(numbersTo(set.rows()), func() { view.pane.record.openColumn(view, place) })
	}
	menu.Separator()
	if view.formatKeys(place) != nil && menu.Item(tr("Column formatter")).Icon(lucide.CodeXml).Clicked() {
		view.header.at = view.grid.HeadingRect(column)
		view.header.at.Height = 28 // below the title, as from its button
		view.header.format.begin(view, place)
	}
	menu.Sub(tr("Highlight"), func(menu *ui.MenuItems) { smallMenu(menu); view.highlightItems(menu, places) }).Icon(lucide.Highlighter)
	menu.Separator()
	if menu.Item(tr("Hide This Column")).Disabled(set.width() < 2).Clicked() {
		view.hide([]int{place})
	}
	if len(places) > 1 && menu.Item(trf("Hide Selected Columns (%d)", len(places))).Disabled(len(places) >= set.width()).Clicked() {
		view.hide(places)
	}
	view.hideIdenticalItem(menu)
	if set.width() < len(set.result.Columns) && menu.Item(tr("Show All Columns")).Clicked() {
		view.showAllColumns()
	}
	if len(view.widths) > 0 && menu.Item(tr("Clear remembered column widths")).Icon(lucide.RotateCcw).Clicked() {
		view.widths, view.measured = nil, false
	}
	view.freezeItems(menu, column, places)
	menu.Separator()
	view.changeItems(menu, false)
	if menu.Item(trIn("grid.clearSelection", "Clear Selection")).Icon(lucide.SquareDashed).Clicked() {
		view.grid.Selection.Clear()
	}
}

// columnMetadata is a table of what is known of columns, for a spreadsheet.
func (view *resultGrid) columnMetadata(places []int) string {
	set := &view.set
	rows := [][]string{{"Name", "Type", "Source", trIn("contextMenu.structureDocNullable", "Nullable"), "Comment"}}
	for _, place := range places {
		row := []string{set.result.Columns[place], set.typeOf(place), "", "", ""}
		if described := set.described(place); described != nil {
			row[1], row[2], row[3], row[4] = described.typeLabel(view.databaseType), set.source.Schema+"."+set.source.Name+"."+described.Name, "NO", described.Comment
			if described.Nullable {
				row[3] = "YES"
			}
		}
		rows = append(rows, row)
	}
	return datagrid.FormatTSV(rows)
}

// pasteInto puts the text of the clipboard in one cell as it is, tabs and lines too.
func (view *resultGrid) pasteInto(cell datagrid.Cell) {
	text, err := app.ClipboardText()
	if err != nil {
		view.pane.say(trf("Could not paste text into the cell: %s", err.Error()))
		return
	}
	view.set.fill(datagrid.Area{{From: cell, To: cell}}, func(cell datagrid.Cell) value { return view.set.read(cell, text, pastedInput) })
}
