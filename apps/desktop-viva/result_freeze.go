package main

import (
	"fmt"
	"slices"

	"github.com/vivaui/viva/ui"
)

// frozenColumns are the first columns of the grid, which do not scroll. Freezing one that
// is not among them moves it to them.
type frozenColumns struct {
	count int
	// before is the order of all columns from before they were frozen, for when they no
	// longer are.
	before []int
}

// frozenCount is how many of the shown columns stay. A setting keeps the first one always.
func (view *resultGrid) frozenCount() int {
	count := view.frozen.count
	if prefs.FreezeFirst {
		count = max(count, 1)
	}
	return min(count, view.set.width())
}

// freezeFirst puts these columns before all others and freezes them. Without any the
// order of before comes back.
func (view *resultGrid) freezeFirst(places, others []int) {
	order := slices.Concat(places, others)
	if view.frozen.before == nil {
		view.frozen.before = view.columnOrder()
	}
	if view.frozen.count = len(places); len(places) == 0 {
		order, view.frozen.before = view.frozen.before, nil
	}
	view.reorder(order)
}

// freezeMore freezes these columns too, after the ones that are.
func (view *resultGrid) freezeMore(places []int) {
	frozen := view.shownColumns()[:view.frozen.count]
	for _, place := range places {
		if !slices.Contains(frozen, place) {
			frozen = append(frozen, place)
		}
	}
	view.freezeFirst(frozen, view.columnsBut(frozen))
}

// unfreeze lets these columns scroll again. They go behind all others, as in the web
// client.
func (view *resultGrid) unfreeze(places []int) {
	var kept, freed []int
	for _, place := range view.shownColumns()[:view.frozen.count] {
		if slices.Contains(places, place) {
			freed = append(freed, place)
		} else {
			kept = append(kept, place)
		}
	}
	if len(freed) > 0 {
		view.freezeFirst(kept, append(view.columnsBut(append(slices.Clone(kept), freed...)), freed...))
	}
}

// columnsBut are the other columns in the user's order.
func (view *resultGrid) columnsBut(places []int) []int {
	return slices.DeleteFunc(slices.Clone(view.columnOrder()), func(place int) bool { return slices.Contains(places, place) })
}

func (view *resultGrid) freezeItems(menu *ui.MenuItems, column int, places []int) {
	note := ""
	if prefs.FreezeFirst {
		note = " (first column remains globally frozen)"
	}
	if count := view.frozenCount(); count > 0 {
		if column < count && menu.Item("Unfreeze Current Column"+note).Clicked() {
			view.unfreeze(places)
		}
		if menu.Item(fmt.Sprintf("Unfreeze Columns (%d)%s", count, note)).Clicked() && view.frozen.count > 0 {
			view.freezeFirst(nil, nil)
		}
	}
	if len(view.grid.Selection.Columns()) > 0 && menu.Item(fmt.Sprintf("Freeze Selected Columns (%d)", len(places))).Clicked() {
		view.freezeFirst(places, view.columnsBut(places))
	}
	if menu.Item("Freeze Current Column").Clicked() {
		view.freezeMore(places)
	}
	if menu.Item("Freeze to This Column").Clicked() {
		view.frozen.count = column + 1
		view.grid.Selection.Clear()
	}
}

// dragColumn puts a shown column where another one is.
func (view *resultGrid) dragColumn(from, to int) {
	order := view.columnOrder()
	view.move(slices.Index(order, view.set.column(from)), slices.Index(order, view.set.column(to)))
}
