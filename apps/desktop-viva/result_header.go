package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// headerMenus are the menus of the buttons in the columns' headings.
type headerMenus struct {
	column  int // of the result
	at      ui.Rect
	sorting bool // the menu of the sort button is open
	more    bool // that of the other one is
	filter  valueFilter
	format  formatDialog
}

const (
	sortButton = iota
	moreButton
)

// filteredInk is the web client's sky-600, and sky-400 in the dark.
var filteredInk gfx.Color

var _ = themed(func(pick shades) { filteredInk = pick(gfx.RGB(0, 132, 209), gfx.RGB(0, 188, 255)) })

// headerMarks tells in a column's heading that a rule of the filter builder is on it.
func (view *resultGrid) headerMarks(column int) []datagrid.HeaderMark {
	table := view.pane.tab.table
	if table == nil || !table.filter.filters(view.set.result.Columns[view.set.column(column)]) {
		return nil
	}
	return []datagrid.HeaderMark{{Icon: &lucide.Funnel, Color: filteredInk}}
}

// headerButtons are the buttons of a column's heading, as they stand.
func (view *resultGrid) headerButtons(column int) []datagrid.HeaderButton {
	name := view.columns[column].Title
	sort := datagrid.HeaderButton{Icon: &ArrowUpDown, Label: "Sort: " + name}
	if by := view.set.view.sort; by != nil && by.column == view.set.column(column) {
		sort.On, sort.Icon = true, &lucide.ArrowUp
		if by.descending {
			sort.Icon = &lucide.ArrowDown
		}
	}
	more := datagrid.HeaderButton{Icon: &ChevronDown, Label: "More: " + name}
	if place := view.set.column(column); len(view.set.view.values[place]) > 0 || view.set.view.conditions[place] != nil {
		more.On, more.Icon = true, &lucide.Funnel
	}
	buttons := []datagrid.HeaderButton{sort, more}
	if view.set.result.unsorted {
		buttons = buttons[1:]
	}
	if view.formatted(view.set.column(column)) {
		return append([]datagrid.HeaderButton{{Icon: &formattedBadge, Label: "Formatted display is active"}}, buttons...)
	}
	return buttons
}

// press opens the menu of a button in the heading of a column of the grid.
func (view *resultGrid) pressHeading(column, button int, at gfx.Rect) {
	h := &view.header
	h.column, h.at = view.set.column(column), at
	if view.formatted(h.column) {
		if button--; button < 0 {
			h.format.begin(view, h.column)
		}
	}
	if view.set.result.unsorted {
		button++ // there is no button to sort in front of the others
	}
	h.sorting, h.more, h.filter.open = button == sortButton, button == moreButton, false
}

func (h *headerMenus) declare(view *resultGrid) {
	ui.MenuAt(&h.sorting, h.at, func(menu *ui.MenuItems) {
		smallMenu(menu)
		menu.Align(ui.End)
		view.sortItems(menu, h.column)
		menu.Separator()
		sorted := view.set.view.sort != nil
		if menu.Item(tr("Clear Sort")).Icon(lucide.Eraser).Disabled(!sorted).Clicked() {
			view.pane.sort(nil)
		}
	})
	ui.MenuAt(&h.more, h.at, func(menu *ui.MenuItems) {
		smallMenu(menu)
		menu.Align(ui.End)
		if view.formatKeys(h.column) != nil {
			if menu.Item(tr("Column formatter")).Icon(lucide.CodeXml).Clicked() {
				h.format.begin(view, h.column)
			}
		}
		if menu.Item(tr("Local value filter")).Icon(lucide.Funnel).Clicked() {
			h.filter.begin(view, h.column)
		}
		menu.Separator()
		if menu.Item(tr("Clear")).Icon(lucide.Eraser).Disabled(!view.formatted(h.column) && len(view.set.view.values[h.column]) == 0 && view.set.view.conditions[h.column] == nil).Clicked() {
			if view.formatted(h.column) {
				view.clearFormat(h.column)
			}
			view.filterValues(h.column, nil)
			view.filterBy(h.column, nil)
		}
	})
	h.filter.declare(view, h.column, h.at)
	h.format.declare(view, h.at)
}

// sortItems are the ways to sort by a column.
func (view *resultGrid) sortItems(menu *ui.MenuItems, column int) {
	by := view.set.view.sort
	item := func(label string, icon gfx.Icon, wanted columnSort) {
		wanted.column = column
		if menu.Item(tr(label)).Icon(icon).Clicked() && (by == nil || *by != wanted) {
			view.pane.sort(&wanted)
		}
	}
	if r := view.pane.current(); r.CountSQL != "" && r.Cursors == nil && view.databaseType != "victoriametrics" { // the SQL of Elasticsearch cannot sort the rows of a SELECT
		item("Sort Database Ascending", lucide.Database, columnSort{})
		item("Sort Database Descending", lucide.Database, columnSort{descending: true})
		menu.Separator()
	}
	item("Sort Current Page Ascending", lucide.ArrowUp, columnSort{local: true})
	item("Sort Current Page Descending", lucide.ArrowDown, columnSort{local: true, descending: true})
}

// filterValues shows only the rows with one of the values in a column; nil shows them
// all.
func (view *resultGrid) filterValues(column int, values map[value]bool) {
	set := &view.set
	if set.view.values == nil {
		set.view.values = map[int]map[value]bool{}
	}
	if values == nil {
		delete(set.view.values, column)
	} else {
		set.view.values[column] = values
	}
	set.arrange()
	view.grid.Selection.Clear()
}

// valueFilter is the panel that chooses which values of a column are shown.
type valueFilter struct {
	open    bool
	search  ui.Field
	byCount bool
	reverse bool
	options []filterOption
	chosen  map[value]bool
	list    ui.ListState
}

type filterOption struct {
	value value
	count int
}

func (f *valueFilter) begin(view *resultGrid, column int) {
	counts := map[value]int{}
	var order []value
	for _, row := range view.set.result.Rows {
		if counts[row[column]]++; counts[row[column]] == 1 {
			order = append(order, row[column])
		}
	}
	*f = valueFilter{open: true, chosen: map[value]bool{}}
	allowed := view.set.view.values[column]
	for _, v := range order {
		f.options = append(f.options, filterOption{v, counts[v]})
		if len(allowed) == 0 || allowed[v] {
			f.chosen[v] = true
		}
	}
	f.sort()
}

// sort orders the options by value, NULL first, or by how often each occurs.
func (f *valueFilter) sort() {
	slices.SortStableFunc(f.options, func(a, b filterOption) int {
		compared := 0
		switch {
		case f.byCount:
			compared = a.count - b.count
		case a.value.kind == nullValue || b.value.kind == nullValue:
			if a.value.kind == nullValue {
				return -1
			}
			return 1
		default:
			compared = compareNatural(a.value.text, b.value.text)
		}
		if f.reverse {
			return -compared
		}
		return compared
	})
}

// matching are the options the search finds: by a part of the value, or by how often
// it occurs, as in >1 and =1.
func (f *valueFilter) matching() []filterOption {
	search := strings.ToLower(strings.TrimSpace(f.search.Text()))
	if search == "" {
		return f.options
	}
	return slices.DeleteFunc(slices.Clone(f.options), func(option filterOption) bool {
		return !countMatches(search, option.count) && !strings.Contains(strings.ToLower(option.value.String()), search)
	})
}

func countMatches(search string, count int) bool {
	for _, operator := range []string{">=", "<=", "!=", "<>", "==", ">", "<", "="} {
		number, found := strings.CutPrefix(search, operator)
		if !found {
			continue
		}
		wanted, err := strconv.Atoi(strings.TrimSpace(number))
		if err != nil {
			return false
		}
		switch operator {
		case ">=":
			return count >= wanted
		case "<=":
			return count <= wanted
		case "!=", "<>":
			return count != wanted
		case ">":
			return count > wanted
		case "<":
			return count < wanted
		}
		return count == wanted
	}
	return false
}

func (f *valueFilter) declare(view *resultGrid, column int, at ui.Rect) {
	if !f.open || column >= len(view.set.result.Columns) {
		return
	}
	// The panel hangs off a box over the button, which the grid paints itself.
	grid := view.grid.Bounds()
	anchor := ui.Column().Absolute().Left(at.X-grid.X).Top(at.Y-grid.Y).Size(at.Width, at.Height)
	ui.Popover(anchor, &f.open, ui.PopoverSpec{Width: 360, Align: ui.Start, NoPadding: true}, func() {
		ui.Column().FillWidth().Children(func() { f.declareChoices(view, column) }) // closer together than a popover sets its content
	})
}

// declareChoices lists the values of the column that match the search, to choose from.
func (f *valueFilter) declareChoices(view *resultGrid, column int) {
	matching := f.matching()
	ui.Row().FillWidth().Height(29).Shrink(0).Items(ui.Center).Justify(ui.Center).Background(barFill).Children(func() {
		ui.Text(trf("Local Values For '%s'", view.set.result.Columns[column])).FontSize(12).Weight(gfx.WeightSemibold)
	})
	rule()
	ui.Row().FillWidth().Height(41).Shrink(0).PadX(8).Gap(6).Items(ui.Center).Children(func() {
		ui.Icon(lucide.Search).Size(14, 14).Color(mutedInk)
		ui.TextFieldBase(&f.search, tr("Search values"), tr("Search values...")).Basis(0).Grow(1).FontSize(12).AutoFocus()
		for _, quick := range []string{">1", "=1"} {
			ui.Key(quick)
			if ui.Button(tr(quick)).Outline().XSmall().Clicked() {
				if f.search.Text() == quick {
					quick = ""
				}
				f.search.SetText(quick)
			}
		}
	})
	rule()
	ui.Row().FillWidth().Height(25).Shrink(0).PadX(8).Gap(12).Items(ui.Center).Background(barFill).Children(func() {
		every := len(matching) > 0 && !slices.ContainsFunc(matching, func(option filterOption) bool { return !f.chosen[option.value] })
		checked := every
		if ui.Checkbox(&checked, "").Clicked() {
			for _, option := range matching {
				f.choose(option.value, !every)
			}
		}
		f.heading("Value", false)
		ui.Spacer()
		f.heading("Count", true)
	})
	rule()
	ui.List(&f.list, len(matching), func(row ui.ListRow) {
		option := matching[row.Index]
		row.Element.Height(24).PadX(8).Gap(12).Items(ui.Center).Children(func() {
			checked := f.chosen[option.value]
			ui.Checkbox(&checked, "").Unselectable()
			text := ui.Text(option.value.String()).FontSize(12).Mono().Ellipsis().Basis(0).Grow(1)
			if option.value.kind == nullValue {
				text.Color(mutedInk)
			}
			ui.Text(strconv.Itoa(option.count)).FontSize(12).FontFace(gridFace).Color(mutedInk)
		})
		if row.Element.Clicked() {
			f.choose(option.value, !f.chosen[option.value])
		}
	}).FillWidth().Height(min(float32(len(matching))*24+4, 288))
	if len(matching) == 0 {
		ui.Text(tr("No matching values")).FontSize(12).Color(mutedInk).Pad(24)
	}
	rule()
	ui.Row().FillWidth().Height(41).Shrink(0).PadX(8).Gap(8).Items(ui.Center).Background(barFill).Children(func() {
		if ui.Button(tr("Clear")).Ghost().Small().Clicked() {
			f.open = false
			view.filterValues(column, nil)
		}
		ui.Spacer()
		if ui.Button(tr("Cancel")).Outline().Small().Clicked() {
			f.open = false
		}
		if ui.Button(tr("Apply")).Small().Clicked() {
			f.apply(view, column)
		}
	})
}

func (f *valueFilter) heading(label string, byCount bool) {
	icon := ArrowUpDown
	if f.byCount == byCount {
		if icon = lucide.ArrowUp; f.reverse {
			icon = lucide.ArrowDown
		}
	}
	heading := ui.ButtonBase(tr(label)).Gap(2).Items(ui.Center).Children(func() {
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
		ui.Icon(icon).Size(12, 12).Color(mutedInk)
	})
	if heading.Clicked() {
		if f.byCount == byCount {
			f.reverse = !f.reverse
		} else {
			f.byCount, f.reverse = byCount, byCount // the most frequent first
		}
		f.sort()
	}
}

func (f *valueFilter) choose(v value, on bool) {
	if on {
		f.chosen[v] = true
	} else {
		delete(f.chosen, v)
	}
}

// apply shows the rows with a chosen value. Every value, or none, is no filter.
func (f *valueFilter) apply(view *resultGrid, column int) {
	f.open = false
	if len(f.chosen) == 0 || len(f.chosen) == len(f.options) {
		view.filterValues(column, nil)
		return
	}
	view.filterValues(column, f.chosen)
}
