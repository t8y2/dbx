package main

import (
	"fmt"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// condition is what the values of a column have to be for their rows to be shown. As in
// gridClientFilter.ts of the web client it works on the rows that were read.
type condition struct {
	mode  conditionMode
	value value
}

type conditionMode uint8

const (
	isEqual conditionMode = iota
	isNotEqual
	contains
	containsNot
	isLess
	isGreater
	isNull
	isNotNull
)

// conditionLabels are the modes in words, with "" between their groups.
var conditionLabels = []struct {
	mode  conditionMode
	label string
}{
	{isEqual, "Filter by This Value"}, {isNotEqual, "Exclude This Value"}, {contains, "Contains Value"},
	{containsNot, "Does Not Contain"}, {isLess, "Less Than Value"}, {isGreater, "Greater Than Value"},
	{0, ""}, {isNull, "Show NULL Values"}, {isNotNull, "Show Non-NULL Values"},
}

// holds compares as SQL does: NULL is not text, equals no value and is not unequal to
// one, and text is no number unless its column is of numbers.
func (c *condition) holds(v value, typeName string) bool {
	null, wantsNull := v.kind == nullValue, c.value.kind == nullValue
	switch {
	case c.mode == isNull || c.mode == isEqual && wantsNull:
		return null
	case c.mode == isNotNull || c.mode == isNotEqual && wantsNull:
		return !null
	case null || wantsNull:
		return false
	}
	switch c.mode {
	case contains, containsNot:
		return strings.Contains(strings.ToLower(v.text), strings.ToLower(c.value.text)) == (c.mode == contains)
	}
	compared, ok := 0, true
	if isNumeric(typeName) || v.kind == numberValue && c.value.kind == numberValue {
		left, right := numberOf(v), numberOf(c.value)
		if ok = left != nil && right != nil; ok {
			compared = left.Cmp(right)
		}
	} else {
		compared = compareNatural(v.text, c.value.text)
		if c.mode == isEqual || c.mode == isNotEqual {
			compared = strings.Compare(v.text, c.value.text)
		}
	}
	switch c.mode {
	case isEqual:
		return ok && compared == 0
	case isNotEqual:
		return !ok || compared != 0
	case isLess:
		return ok && compared < 0
	}
	return ok && compared > 0
}

// filterBy shows only the rows for which the condition holds; nil shows them all.
func (view *resultGrid) filterBy(column int, wanted *condition) {
	set := &view.set
	if set.view.conditions == nil {
		set.view.conditions = map[int]*condition{}
	}
	if wanted == nil {
		delete(set.view.conditions, column)
	} else {
		set.view.conditions[column] = wanted
	}
	set.arrange()
	view.grid.Selection.Clear()
}

func (view *resultGrid) filterItems(menu *ui.MenuItems, column int, v value) {
	for _, item := range conditionLabels {
		if item.label == "" {
			menu.Separator()
		} else if menu.Item(tr(item.label)).Icon(lucide.Funnel).Clicked() {
			view.filterBy(column, &condition{item.mode, v})
		}
	}
	menu.Separator()
	if menu.Item(tr("Clear Filter")).Icon(lucide.Funnel).Clicked() {
		view.filterBy(column, nil)
	}
}

// declareConditions tells in the toolbar that rows are hidden, and shows them again.
func (view *resultGrid) declareConditions() {
	view.declareEditWhere()
	count := len(view.set.view.conditions)
	if count == 0 {
		return
	}
	chip := ui.ButtonBase(tr("Clear Filter")).Height(20).Shrink(0).PadX(6).Gap(4).Radius(6).Border(1, hairline).Background(accent).Items(ui.Center).
		Tooltip(tr("Clear Filter")).Children(func() {
		ui.Icon(lucide.Funnel).Size(12, 12)
		ui.Text(fmt.Sprint(count)).FontSize(12)
		ui.Icon(lucide.X).Size(12, 12).Color(mutedInk)
	})
	if chip.Clicked() {
		view.set.view.conditions = nil
		view.set.arrange()
		view.grid.Selection.Clear()
	}
}

// highlights are the columns whose repeated values or NULLs are marked.
type highlights struct {
	duplicates, nulls map[int]bool
	// repeated are the values that occur more than once, as of a version of the drafts.
	repeated map[int]map[value]bool
	version  int
}

var duplicateFill, nullFill gfx.Color

var _ = themed(func(pick shades) {
	duplicateFill = pick(gfx.RGB(254, 237, 204), gfx.RGBA(245, 158, 11, 0.25))
	nullFill = pick(gfx.RGB(224, 242, 254), gfx.RGBA(14, 165, 233, 0.25))
})

// highlight is the fill of a cell that is marked, and false for one that is not.
func (view *resultGrid) highlight(cell datagrid.Cell) (gfx.Color, bool) {
	marks, column := &view.marks, view.set.column(cell.Column)
	if marks.nulls[column] && view.set.at(cell).kind == nullValue {
		return nullFill, true
	}
	if !marks.duplicates[column] {
		return gfx.Color{}, false
	}
	return duplicateFill, view.repeatedIn(column)[view.set.at(cell)]
}

func (view *resultGrid) repeatedIn(column int) map[value]bool {
	marks, set := &view.marks, &view.set
	if marks.version != set.version || marks.repeated == nil {
		marks.repeated, marks.version = map[int]map[value]bool{}, set.version
	}
	if repeated, ok := marks.repeated[column]; ok {
		return repeated
	}
	repeated, seen := map[value]bool{}, map[value]bool{}
	for row := range set.rows() {
		v := set.valueAt(datagrid.Cell{Row: set.place(row), Column: column})
		if v.kind == nullValue {
			continue
		}
		if seen[v] {
			repeated[v] = true
		}
		seen[v] = true
	}
	marks.repeated[column] = repeated
	return repeated
}

func (view *resultGrid) highlightItems(menu *ui.MenuItems, columns []int) {
	marks, set := &view.marks, &view.set
	toggle := func(marked *map[int]bool) bool {
		on := !(*marked)[columns[0]]
		if *marked == nil {
			*marked = map[int]bool{}
		}
		for _, column := range columns {
			(*marked)[column] = on
		}
		return on
	}
	count := func(matches func(column int, v value) bool) int {
		found := 0
		for row := range set.rows() {
			for _, column := range columns {
				if matches(column, set.valueAt(datagrid.Cell{Row: set.place(row), Column: column})) {
					found++
				}
			}
		}
		return found
	}
	if menu.Item(tr("Highlight Duplicate Values")).Icon(lucide.Highlighter).Chosen(marks.duplicates[columns[0]]).Clicked() && toggle(&marks.duplicates) {
		message := "No duplicate values found"
		if found := count(func(column int, v value) bool { return view.repeatedIn(column)[v] }); found > 0 {
			message = trf("Highlighted %d duplicate values", found)
		}
		view.pane.say(tr(message))
	}
	if menu.Item(tr("Highlight NULL Values")).Icon(lucide.Highlighter).Chosen(marks.nulls[columns[0]]).Clicked() && toggle(&marks.nulls) {
		message := "No NULL values found"
		if found := count(func(_ int, v value) bool { return v.kind == nullValue }); found > 0 {
			message = trf("Highlighted %d NULL values", found)
		}
		view.pane.say(tr(message))
	}
	menu.Separator()
	if menu.Item(tr("Clear Highlights")).Icon(lucide.Highlighter).Disabled(!marks.duplicates[columns[0]] && !marks.nulls[columns[0]]).Clicked() {
		for _, column := range columns {
			delete(marks.duplicates, column)
			delete(marks.nulls, column)
		}
	}
}
