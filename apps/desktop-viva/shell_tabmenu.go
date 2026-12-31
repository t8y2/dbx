package main

import (
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// tabMenu is the context menu of a tab.
func (w *workspace) tabMenu(menu *ui.MenuItems, tab tabPage) {
	group := tab.head().group
	menu.RowHeight(24)
	menu.FontSize(13)
	menu.WidthRange(300, 0)
	if tab.kind() == queryKind && menu.Item("Rename Tab").Icon(lucide.Pencil).Clicked() {
		w.startRename(tab)
	}
	if (tab.kind() == queryKind || tab.kind() == dataKind) && menu.Item("Duplicate Tab").Icon(lucide.Copy).Clicked() {
		w.duplicateTab(tab)
	}
	if tab.kind() != queryKind && menu.Item("Set Tab Suffix").Icon(lucide.Tag).Clicked() {
		w.suffixEditor.start(tab)
	}
	if menu.Item("Copy Tab Name").Icon(lucide.Copy).Clicked() {
		if err := ui.SetClipboardText(fullTitle(tab)); err != nil {
			w.toaster.Show("Copy failed: "+err.Error(), "", ui.ToastError)
		} else {
			w.toaster.Show("Copied", "", ui.ToastDefault)
		}
	}
	menu.Sub("Split", func(menu *ui.MenuItems) { w.splitMenu(menu, tab) }).Icon(lucide.ArrowRight)
	menu.Separator()
	pin := "Pin Tab"
	if tab.head().pinned {
		pin = "Unpin Tab"
	}
	if menu.Item(pin).Icon(lucide.Pin).Clicked() {
		w.pinTab(tab, !tab.head().pinned)
	}
	changed := slices.ContainsFunc(w.tabs, holdsText)
	if menu.Item("Save All Tabs").Icon(lucide.Save).Disabled(!changed).Clicked() {
		w.saveAllTabs()
	}
	if menu.Item("Reopen Closed Tab").Icon(lucide.RotateCcw).Keys(ui.Primary|gfx.ModifierShift, "t").Disabled(len(w.closed) == 0).Clicked() {
		w.reopenClosedTab()
	}
	if menu.Item("Recent Tabs…").Clicked() {
		w.recents.start(recentTabs)
	}
	if menu.Item("Recent Tables…").Clicked() {
		w.recents.start(recentTables)
	}
	if menu.Item("Close Tab").Icon(lucide.X).Clicked() {
		w.closeTabs([]tabPage{tab})
	}
	menu.Sub("Close multiple tabs", func(menu *ui.MenuItems) { w.closeMenu(menu, group, tab) }).Icon(lucide.X)
	menu.Separator()
	full := w.panes.layout.FullTabTitles
	label, icon := "Show Full Tab Titles", lucide.Maximize2
	if full {
		label, icon = "Shorten Tab Titles", lucide.Minimize2
	}
	if menu.Item(label).Icon(icon).Clicked() {
		w.keepLayout(func(l *layout) { l.FullTabTitles = !full })
		numberTabs(w.tabs)
	}
	query, ok := tab.(*queryTab)
	if ok && menu.Item("Locate in sidebar").Icon(lucide.Crosshair).Clicked() {
		if w.panes.layout.SidebarHidden {
			w.showSidebar(true)
		}
		w.sidebar.locate(query)
	}
	if ok && query.savedQuery() != nil && menu.Item("Locate current file").Icon(lucide.Crosshair).Clicked() {
		if w.dock.open != libraryDock {
			w.openDock(libraryDock)
		}
		w.library.panel.locate(query.savedID)
	}
}

func (w *workspace) splitMenu(menu *ui.MenuItems, tab tabPage) {
	menu.RowHeight(24)
	menu.FontSize(13)
	if menu.Item("Split Right").Icon(lucide.ArrowRight).Disabled(!w.canSplit()).Clicked() {
		ui.After(func() { w.splitTab(tab, false) })
	}
	if menu.Item("Split Down").Icon(lucide.ArrowDown).Disabled(!w.canSplit()).Clicked() {
		ui.After(func() { w.splitTab(tab, true) })
	}
	if len(w.groups) > 1 && menu.Item("Change Split Direction").Icon(lucide.RotateCw).Clicked() {
		w.stacked = !w.stacked
	}
	if tab.head().group != w.groups[0] && menu.Item("Unsplit").Icon(lucide.ArrowRight).Clicked() {
		ui.After(func() { w.moveToGroup(tab, w.groups[0]) })
	}
}

// closeMenu closes several tabs. Pinned tabs and the others leave each other alone.
func (w *workspace) closeMenu(menu *ui.MenuItems, group *editorGroup, tab tabPage) {
	section := slices.DeleteFunc(w.sortTabs(w.tabsOf(group)), func(other tabPage) bool { return other.head().pinned != tab.head().pinned })
	index := slices.Index(section, tab)
	item := func(label string, tabs []tabPage) {
		if menu.Item(label).Icon(lucide.X).Disabled(len(tabs) == 0).Clicked() {
			w.closeTabs(tabs)
		}
	}
	if menu.Item("Close Other Tabs").Icon(lucide.X).Clicked() {
		w.closeOtherTabs(tab)
	}
	item("Close Tabs to the Left", section[:index])
	item("Close Tabs to the Right", section[index+1:])
	item("Close All Tabs", section)
	if w.panes.layout.TabGrouping == noGrouping {
		return
	}
	for _, row := range w.tabRows(group) {
		for _, entry := range row.entries {
			if entry.tab == tab {
				item("Close Other Tabs in Group", slices.DeleteFunc(slices.Clone(entry.group.tabs), func(other tabPage) bool { return other == tab }))
				item("Close Tab Group", entry.group.tabs)
			}
		}
	}
}

// tabOrderMenu is the part of the web client's tab organization menu that this client has.
func (w *workspace) tabOrderMenu(menu *ui.MenuItems) {
	menu.RowHeight(28)
	menu.Label("Tab bar position")
	bottom := w.panes.layout.TabsAtBottom
	if menu.Item("Top").Icon(lucide.PanelTop).Chosen(!bottom).Toggled() {
		w.keepLayout(func(l *layout) { l.TabsAtBottom = false })
	}
	if menu.Item("Bottom").Icon(lucide.PanelBottom).Chosen(bottom).Toggled() {
		w.keepLayout(func(l *layout) { l.TabsAtBottom = true })
	}
	menu.Separator()
	menu.Label("Group by")
	for _, choice := range []struct {
		grouping tabGrouping
		label    string
		icon     gfx.Icon
	}{
		{noGrouping, "No grouping", lucide.Ungroup}, {byDatabaseType, "Group by database type", lucide.Database},
		{byDatabase, "Group by database", lucide.Database}, {byConnection, "Group by connection", lucide.Server},
		{byTree, "Group by connection, database and table", lucide.Server},
	} {
		if menu.Item(choice.label).Icon(choice.icon).Chosen(w.panes.layout.TabGrouping == choice.grouping).Toggled() {
			w.keepLayout(func(l *layout) { l.TabGrouping = choice.grouping })
		}
	}
	menu.Separator()
	menu.Label("Sort by")
	for _, order := range []struct {
		sort  tabSort
		label string
		icon  gfx.Icon
	}{
		{manualOrder, "Manual order", lucide.ListOrdered}, {sortByCreation, "Creation time", lucide.Clock3},
		{sortByUse, "Recently used", lucide.Clock3}, {sortByTitle, "Tab name", lucide.ArrowDownAZ},
	} {
		if menu.Item(order.label).Icon(order.icon).Chosen(w.panes.layout.TabSort == order.sort).Toggled() {
			w.keepLayout(func(l *layout) { l.TabSort = order.sort })
		}
	}
	menu.Separator()
	menu.Label("Maximum tab width")
	for _, limit := range []struct {
		width float32
		label string
	}{{0, "Unlimited (adaptive)"}, {160, "Compact (160px)"}, {200, "Medium (200px)"}, {240, "Standard (240px)"}, {320, "Wide (320px)"}} {
		icon := lucide.FoldHorizontal
		if limit.width == 0 {
			icon = lucide.Maximize2
		}
		if menu.Item(limit.label).Icon(icon).Chosen(w.panes.layout.TabMaxWidth == limit.width).Toggled() {
			w.keepLayout(func(l *layout) { l.TabMaxWidth = limit.width })
		}
	}
}
