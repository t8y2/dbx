package main

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// columnPanels are the list of columns to show, hide and reorder, and the search that
// goes to one.
type columnPanels struct {
	open   bool
	search ui.Field
	width  ui.Field

	finding bool
	find    ui.Field
}

// arrangeColumns shows these columns of the result, in this order.
func (view *resultGrid) arrangeColumns(columns []int) {
	set := &view.set
	if set.columns = columns; slices.Equal(columns, numbersTo(len(set.result.Columns))) {
		set.columns = nil
	}
	view.measured = false
	view.finish()
	view.grid.Selection.Clear()
}

func (view *resultGrid) shownColumns() []int {
	columns := make([]int, view.set.width())
	for i := range columns {
		columns[i] = view.set.column(i)
	}
	return columns
}

// hide takes columns out of the grid, but never the last one.
func (view *resultGrid) hide(places []int) {
	kept := slices.DeleteFunc(view.shownColumns(), func(place int) bool { return slices.Contains(places, place) })
	if len(kept) > 0 {
		view.arrangeColumns(kept)
	}
}

// reveal puts a hidden column back where it was: after the shown ones that come before it
// in the order of all columns.
func (view *resultGrid) reveal(place int) {
	order, shown := view.columnOrder(), view.shownColumns()
	view.order = order
	view.arrangeColumns(slices.DeleteFunc(slices.Clone(order), func(other int) bool { return other != place && !slices.Contains(shown, other) }))
}

func (view *resultGrid) showAllColumns() { view.arrangeColumns(slices.Clone(view.columnOrder())) }

// columnOrder is every column of the result in the user's order, the hidden ones too.
func (view *resultGrid) columnOrder() []int {
	if view.order == nil {
		view.order = numbersTo(len(view.set.result.Columns))
	}
	return view.order
}

// move puts the column at one place of the order at another.
func (view *resultGrid) move(from, to int) {
	order := slices.Clone(view.columnOrder())
	if from == to || from < 0 || to < 0 || from >= len(order) || to >= len(order) {
		return
	}
	column := order[from]
	view.reorder(slices.Insert(slices.Delete(order, from, from+1), to, column))
}

// reorder arranges all columns; the hidden ones stay hidden.
func (view *resultGrid) reorder(order []int) {
	shown := view.shownColumns()
	view.order = order
	view.arrangeColumns(slices.DeleteFunc(slices.Clone(order), func(place int) bool { return !slices.Contains(shown, place) }))
}

// identical are the shown columns with one value in all rows of the grid.
func (view *resultGrid) identical() []int {
	set := &view.set
	if set.rows() < 2 {
		return nil
	}
	return slices.DeleteFunc(view.shownColumns(), func(place int) bool {
		first := set.valueAt(datagrid.Cell{Row: set.place(0), Column: place})
		for row := 1; row < set.rows(); row++ {
			if set.valueAt(datagrid.Cell{Row: set.place(row), Column: place}) != first {
				return true
			}
		}
		return false
	})
}

func (view *resultGrid) hideIdenticalItem(menu *ui.MenuItems) {
	columns := view.identical()
	label := tr("Hide Columns with Identical Values")
	if len(columns) > 0 {
		label = trf("Hide Columns with Identical Values (%d)", len(columns))
	}
	if menu.Item(label).Disabled(len(columns) == 0 || len(columns) == view.set.width()).Clicked() {
		view.hide(columns)
	}
}

// declareColumnButtons are at the right end of the tabs of the results.
func (p *resultPane) declareColumnButtons(view *resultGrid) {
	if p.tab.documents == nil { // whose heading in the web client has none
		p.declareCopyFormat()
	}
	panels, shown, all := &p.columns, view.set.width(), len(view.set.result.Columns)
	label := trIn("grid.columnVisibility", "Columns")
	if shown < all {
		label = trf("Columns %d/%d", shown, all)
	}
	trigger := p.actionButton(label, lucide.ListChecks, ink)
	if panels.open || shown < all {
		trigger.Background(accent)
	}
	if trigger.Clicked() {
		panels.open = !panels.open
		panels.search.SetText("")
	}
	ui.Popover(trigger, &panels.open, ui.PopoverSpec{Width: 352, Align: ui.End, NoPadding: true}, func() {
		ui.Column().FillWidth().Children(func() { panels.declareList(view) }) // closer together than a popover sets its content
	})
	named := p.actionButton
	if p.tab.documents != nil { // which the web client shows as an icon in their heading
		named = bareButton
	}
	find := named("Go to column", lucide.Columns3, ink)
	if panels.finding {
		find.Background(accent)
	}
	if find.Clicked() {
		panels.finding = !panels.finding
		panels.find.SetText("")
	}
	if view.set.source != nil && p.tab.kind() == queryKind && p.tab.documents == nil && p.tab.asker == nil && p.current().Documents == nil {
		ddl := p.actionButton("DDL", lucide.Table2, ink).Tooltip(tr("View DDL"))
		if p.beside != nil && p.beside.drawer.open && p.beside.drawer.tab == ddlTab {
			ddl.Background(accent)
		}
		if ddl.Clicked() {
			ui.After(func() { p.toggleDDL(p.current()) })
		}
	}
}

func (panels *columnPanels) declareList(view *resultGrid) {
	set, order := &view.set, view.columnOrder()
	shown := map[int]bool{}
	for _, place := range view.shownColumns() {
		shown[place] = true
	}
	search := strings.ToLower(strings.TrimSpace(panels.search.Text()))
	var matching []int // places in the order
	visible := 0
	for i, place := range order {
		if strings.Contains(strings.ToLower(set.result.Columns[place]), search) {
			matching = append(matching, i)
			if shown[place] {
				visible++
			}
		}
	}
	small := func(label string, enabled bool) bool {
		return ui.Button(tr(label)).Ghost().Small().FontSize(12).Disabled(!enabled).Clicked()
	}
	ui.Row().FillWidth().Height(29).Shrink(0).PadX(8).Items(ui.Center).Background(barFill).Children(func() {
		ui.Text(trIn("grid.columnVisibility", "Columns")).FontSize(12).Weight(gfx.WeightSemibold).Basis(0).Grow(1)
		ui.Text(fmt.Sprintf("%d/%d", set.width(), len(order))).FontSize(10).FontFace(gridFace).Color(mutedInk)
	})
	rule()
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(8).Gap(6).Items(ui.Center).Children(func() {
		ui.Icon(lucide.Search).Size(14, 14).Color(mutedInk)
		ui.TextFieldBase(&panels.search, tr("Search columns"), tr("Search columns...")).Basis(0).Grow(1).FontSize(12).AutoFocus()
	})
	rule()
	// choose shows some of the matching columns and leaves the others as they are.
	choose := func(wanted func(place int) bool) {
		var columns []int
		for i, place := range order {
			if slices.Contains(matching, i) && wanted(place) || !slices.Contains(matching, i) && shown[place] {
				columns = append(columns, place)
			}
		}
		if len(columns) == 0 {
			columns = order[:1] // one column stays
		}
		view.arrangeColumns(columns)
	}
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(8).Gap(6).Items(ui.Center).Background(barFill).Children(func() {
		every, label := visible == len(matching) && visible > 0, "Select all"
		if search != "" {
			label = "Select matched"
		}
		if checked := every; ui.Checkbox(&checked, tr(label)).Clicked() {
			choose(func(int) bool { return !every })
		}
		ui.Text(fmt.Sprintf("%d/%d", visible, len(matching))).FontSize(12).FontFace(gridFace).Color(mutedInk)
		ui.Spacer()
		if small("Invert", len(matching) > 0) {
			choose(func(place int) bool { return !shown[place] })
		}
	})
	rule()
	ui.Scroll().FillWidth().MaxHeight(260).Children(func() {
		for _, i := range matching {
			place := order[i]
			ui.KeyInt(place)
			row := ui.Row().FillWidth().Height(26).PadX(4).Gap(4).Items(ui.Center).Hover(ui.Look{}.Background(accent))
			row.Children(func() {
				step := func(label string, icon gfx.Icon, to int) {
					if stepButton(label, icon, search == "" && to >= 0 && to < len(order)).Clicked() {
						view.move(i, to)
					}
				}
				step("Move up", lucide.ArrowUp, i-1)
				step("Move down", lucide.ArrowDown, i+1)
				checked := shown[place]
				if ui.Checkbox(&checked, set.result.Columns[place]).Basis(0).Grow(1).Clicked() {
					if shown[place] {
						view.hide([]int{place})
					} else {
						view.reveal(place)
					}
				}
			})
		}
	})
	if len(matching) == 0 {
		ui.Text(tr("No matching columns")).FontSize(12).Color(mutedInk).Pad(24)
	}
	rule()
	ui.Column().FillWidth().PadX(8).PadY(6).Gap(4).Background(barFill).Children(func() {
		ui.Row().FillWidth().Items(ui.Center).Children(func() {
			ui.Text(tr("Column Width")).FontSize(11).Color(mutedInk).Basis(0).Grow(1)
			if small("Fit columns to content", true) {
				view.fitting = numbersTo(set.width())
			}
		})
		ui.Row().FillWidth().Justify(ui.End).Children(func() {
			if small("Clear remembered column widths", len(view.widths) > 0) {
				view.widths, view.measured = nil, false
			}
		})
		ui.Row().FillWidth().Gap(6).Items(ui.Center).Justify(ui.End).Children(func() {
			width, err := strconv.Atoi(strings.TrimSpace(panels.width.Text()))
			valid := err == nil && width >= minColumnWidth && width <= 1200
			apply := ui.TextField(&panels.width, tr("Column width"), tr("px")).Width(80).Height(28).FontSize(12).Submitted()
			if ui.Button(tr("Apply width to matching columns")).Outline().Small().FontSize(12).Disabled(!valid).Clicked() || apply && valid {
				for column := range set.width() {
					if slices.ContainsFunc(matching, func(i int) bool { return order[i] == set.column(column) }) {
						view.resize(column, float32(width))
					}
				}
			}
		})
	})
	rule()
	ui.Column().FillWidth().PadX(8).PadY(6).Gap(4).Background(barFill).Children(func() {
		ui.Text(tr("At least one column stays visible.")).FontSize(11).Color(mutedInk)
		ui.Row().FillWidth().Gap(4).Items(ui.Center).Justify(ui.End).Children(func() {
			if small(trIn("grid.resetColumnOrder", "Reset order"), !slices.Equal(order, numbersTo(len(order)))) {
				view.order = nil
				view.arrangeColumns(slices.Sorted(slices.Values(view.shownColumns())))
			}
			if small("Show all", set.width() < len(order)) {
				view.showAllColumns()
			}
			if small("Show selected", search != "" && len(matching) > 0) {
				var columns []int
				for _, i := range matching {
					columns = append(columns, order[i])
				}
				view.arrangeColumns(columns)
			}
		})
	})
}

// found are the columns of the grid whose name has the letters of the search in their
// order: those with the search as it is come first.
func (view *resultGrid) found(search string) []int {
	search = strings.ToLower(strings.TrimSpace(search))
	var whole, scattered []int
	for column := range view.set.width() {
		name := strings.ToLower(view.set.result.Columns[view.set.column(column)])
		if strings.Contains(name, search) {
			whole = append(whole, column)
			continue
		}
		rest := []rune(search)
		for _, letter := range name {
			if len(rest) > 0 && letter == rest[0] {
				rest = rest[1:]
			}
		}
		if len(rest) == 0 {
			scattered = append(scattered, column)
		}
	}
	return append(whole, scattered...)
}

// declareFind is the panel beside the grid that goes to a column.
func (p *resultPane) declareFind(view *resultGrid) {
	panels := &p.columns
	if !panels.finding {
		return
	}
	goTo := func(column int) {
		view.grid.Selection.SelectColumn(column, false, false)
		view.grid.RevealColumn(column)
	}
	ui.Column().Width(268).Shrink(0).FillHeight().Background(paper).Children(func() {
		ui.Row().FillWidth().Height(40).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Children(func() {
			ui.Icon(lucide.Columns3).Size(14, 14)
			ui.Text(tr("Go to column")).FontSize(12).Weight(gfx.WeightMedium).Basis(0).Grow(1)
			if iconButton("Close", lucide.X).Clicked() {
				panels.finding = false
			}
		})
		rule()
		columns := view.found(panels.find.Text())
		ui.Row().FillWidth().Shrink(0).Pad(8).Children(func() {
			field := ui.TextField(&panels.find, tr("Search column"), tr("Search column/comment")).Icon(lucide.Search).FillWidth().Height(30).FontSize(12).AutoFocus()
			if field.Submitted() && len(columns) > 0 {
				goTo(columns[0])
			}
		})
		rule()
		ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
			for _, column := range columns {
				ui.KeyInt(column)
				name := view.set.result.Columns[view.set.column(column)]
				row := ui.ButtonBase(name).FillWidth().Height(28).PadX(12).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Children(func() {
					ui.Text(name).FontSize(12).Ellipsis().Basis(0).Grow(1)
					ui.Text("#" + strconv.Itoa(column+1)).FontSize(11).FontFace(gridFace).Color(mutedInk)
				})
				if row.Clicked() {
					goTo(column)
				}
			}
			if len(columns) == 0 {
				ui.Text(tr("No matching columns")).FontSize(12).Color(mutedInk).Pad(12)
			}
		})
	})
}
