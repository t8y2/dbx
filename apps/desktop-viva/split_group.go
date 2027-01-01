package main

import (
	"math"
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// The limits of the web client: panes beside each other, and the least part of the room
// that one has.
const (
	maxGroups     = 4
	minGroupShare = 0.1
)

// editorGroup is one of the panes that share the room for the pages. Each has tabs of its
// own and shows one of them.
type editorGroup struct {
	id     int
	active tabPage // nil in the only group, when no tab is open
	strip  tabStrip

	share    float32 // of the room for all groups
	splitter ui.SplitterState
	ratio    float32 // given to the splitter, to see that the user moved it
	area     gfx.Rect
	hit      gfx.ID
}

// group is the pane in use: where a tab opens and what the window's keys act on.
func (w *workspace) group() *editorGroup {
	if len(w.groups) == 0 {
		w.newGroup(0)
	}
	if w.focused == nil {
		w.focused = w.groups[0]
	}
	return w.focused
}

func (w *workspace) newGroup(index int) *editorGroup {
	w.nextGroup++
	group := &editorGroup{id: w.nextGroup}
	w.groups = slices.Insert(w.groups, index, group)
	w.evenGroups()
	return group
}

func (w *workspace) evenGroups() {
	for _, group := range w.groups {
		group.share = 1 / float32(len(w.groups))
	}
}

// tabsOf are the tabs of a group in their own order: that of w.tabs, which has the pinned
// ones first.
func (w *workspace) tabsOf(group *editorGroup) []tabPage {
	return slices.DeleteFunc(slices.Clone(w.tabs), func(tab tabPage) bool { return tab.head().group != group })
}

func (w *workspace) focusGroup(group *editorGroup) {
	w.focused, w.settings.front, w.drivers.front, w.plugins.front, w.sidebar.used = group, false, false, false, false
}

func (w *workspace) canSplit() bool { return len(w.groups) < maxGroups && len(w.tabs) > 1 }

// splitTab moves tab to a pane of its own beside the one it is in, or below it.
func (w *workspace) splitTab(tab tabPage, below bool) {
	if !w.canSplit() {
		return
	}
	w.stacked = below
	w.moveToGroup(tab, w.newGroup(slices.Index(w.groups, tab.head().group)+1))
}

// moveToGroup puts tab behind the tabs of another group. One that has no tabs left goes.
func (w *workspace) moveToGroup(tab tabPage, group *editorGroup) {
	source := tab.head().group
	if source != group {
		tab.head().group = group
		w.tabs = append(slices.DeleteFunc(w.tabs, func(other tabPage) bool { return other == tab }), tab)
		w.pinnedFirst()
		if left := w.tabsOf(source); len(left) > 0 && source.active == tab {
			source.active = left[0]
		}
	}
	w.activate(tab)
	w.dropEmptyGroups()
}

func (w *workspace) dropEmptyGroups() {
	count := len(w.groups)
	if count == 1 || len(w.tabs) == 0 { // the last one stays, without tabs
		return
	}
	w.groups = slices.DeleteFunc(w.groups, func(group *editorGroup) bool { return len(w.tabsOf(group)) == 0 })
	if len(w.groups) == count {
		return
	}
	w.evenGroups()
	if w.focused != nil && !slices.Contains(w.groups, w.focused) {
		w.focused = w.groups[0]
	}
}

// resizeGroups gives the first group its new part of the room for groups. What it takes or
// leaves is the next one's, which pushes those behind it when it cannot get smaller.
func resizeGroups(groups []*editorGroup, ratio float32) {
	room := roomOf(groups)
	change := groups[0].share - room*ratio
	groups[0].share = room * ratio
	for i, group := range groups[1:] {
		group.share += change
		if group.share >= minGroupShare || i == len(groups)-2 {
			return
		}
		change = group.share - minGroupShare
		group.share = minGroupShare
	}
}

func roomOf(groups []*editorGroup) (room float32) {
	for _, group := range groups {
		room += group.share
	}
	return room
}

// followPointer makes the pane that is pressed the one in use, before what is in it acts
// on the press. The results belong to the tab they are of.
func (w *workspace) followPointer(results *queryTab) {
	keyboard := ui.Canvas().Focused()
	w.keyboardMoved = keyboard != w.keyboard
	w.keyboard = keyboard
	page := ui.CurrentPage()
	pressed := page.PointerDown()
	began := pressed && !w.pressing
	w.pressing = pressed
	if !began || page.Overlay() || w.aside() {
		return
	}
	for _, group := range w.groups {
		if group != w.focused && page.PointerOver(group.area) {
			w.use(group)
			return
		}
	}
	if results != nil && results != w.tab() && page.PointerOver(w.panes.results) {
		w.activate(results)
	}
}

// outputTab is the tab whose results are shown below all panes: the one in use, or, beside
// the rows of a table, the query used last of those on screen.
func (w *workspace) outputTab() *queryTab {
	if tab := w.tab(); tab != nil && tab.output && tab.table == nil {
		return tab
	}
	if page := w.page(); page == nil || page.kind() != dataKind {
		return nil
	}
	for _, page := range slices.Backward(w.recent) {
		if tab, ok := page.(*queryTab); ok && tab.output && tab.table == nil && tab.head().group.active == page {
			return tab
		}
	}
	return nil
}

// declareGroups shows groups beside or below each other. Each splitter has the group
// before it on one side and all that follow on the other.
func (w *workspace) declareGroups(groups []*editorGroup) {
	group := groups[0]
	if len(groups) == 1 {
		w.declareGroup(group).Basis(0).Grow(1).FillWidth()
		return
	}
	split, room := &group.splitter, roomOf(groups)
	if group.ratio != 0 && math.Abs(float64(split.Ratio-group.ratio)) > 1e-4 {
		resizeGroups(groups, split.Ratio)
	}
	group.ratio = group.share / room
	split.Ratio = group.ratio
	box := ui.Row()
	if w.stacked {
		box = ui.Column()
	}
	box.Fill().Children(func() {
		pane := w.declareGroup(group).Shrink(0)
		if w.stacked {
			pane.Height(split.Pos).FillWidth()
		} else {
			pane.Width(split.Pos).FillHeight()
		}
		least := split.Span * minGroupShare / room
		ui.SplitterBase(split).Mins(least, least*float32(len(groups)-1)).Label(tr("Resize panes")).
			SplitterThickness(splitterThickness).Draw(func(d *ui.DrawContext) { drawPaneSplitter(d, w.stacked) })
		rest := ui.Column().Basis(0).Grow(1).MinWidth(0).MinHeight(0)
		if w.stacked {
			rest.FillWidth()
		} else {
			rest.FillHeight()
		}
		rest.Children(func() { w.declareGroups(groups[1:]) })
	})
}

// declareGroup is a pane: its tabs and the page of the one it shows. A tab that is dropped
// on it moves there.
func (w *workspace) declareGroup(group *editorGroup) ui.Box {
	ui.KeyInt(group.id)
	group.hit = ui.ID()
	drag := &w.tabDrag.state
	pane := ui.Column().Hit(group.hit, "").DropTarget(drag, w.takesTab, w.dropTab)
	pane.Draw(func(d *ui.DrawContext) { group.area = d.Rect })
	pane.Clip().Children(func() {
		bottom := w.panes.layout.TabsAtBottom
		if !bottom {
			w.declareTabBar(group)
		}
		if page := group.active; page != nil {
			ui.KeyInt(page.head().id)
			ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(page.declare)
		}
		if bottom {
			w.declareTabBar(group)
		}
	})
	if focused := pane.StateWithin().Focused; focused && w.keyboardLeaves {
		ui.Canvas().ReleaseFocus(ui.Canvas().Focused())
	} else if focused && w.keyboardMoved {
		w.sidebar.used = false
		if group != w.focused {
			w.use(group)
			ui.Canvas().RequestFrame()
		}
	}
	return pane
}

// use makes a pane that the user went to the one in use.
func (w *workspace) use(group *editorGroup) {
	w.focusGroup(group)
	w.recentlyUsed(group.active)
}

// takesTab reports whether the tab that is dragged can go to the group under the pointer.
func (w *workspace) takesTab(source, target gfx.ID) bool {
	for _, tab := range w.tabs {
		if tab.head().hit == source {
			return tab.head().group.hit != target
		}
	}
	return false
}

// declareSettingsPage shows the settings or the drivers below the tabs of all groups.
func (w *workspace) declareSettingsPage() {
	bars := func() {
		for _, group := range slices.Clone(w.groups) {
			ui.KeyInt(group.id)
			w.declareTabBar(group)
		}
	}
	bottom := w.panes.layout.TabsAtBottom
	if !bottom {
		bars()
	}
	if w.drivers.front {
		w.declareDrivers()
	} else if w.plugins.front {
		w.declarePlugins()
	} else if w.settings.front {
		w.declareSettings()
	}
	if bottom {
		bars()
	}
}
