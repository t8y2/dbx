package main

import (
	"slices"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// tabMenu is the context menu of a tab, as the user arranged it.
func (w *workspace) tabMenu(menu *ui.MenuItems, tab tabPage) {
	menu.RowHeight(24)
	menu.FontSize(13)
	menu.WidthRange(300, 0)
	arranged := w.panes.layout.TabMenu.arrange(w.tabMenuEntries(tab), menuEntry{label: "More", icon: &lucide.Ellipsis})
	declareEntries(menu, arranged)
	menu.Separator()
	if menu.Item(tr("Customize Tab Menu…")).Icon(lucide.Blocks).Clicked() {
		w.menuEditor.start(w.panes.layout.TabMenu)
	}
}

func declareEntries(menu *ui.MenuItems, entries []menuEntry) {
	for _, entry := range entries {
		switch {
		case entry.separator:
			menu.Separator()
			continue
		case entry.entries != nil:
			menu.Sub(tr(entry.label), func(menu *ui.MenuItems) {
				menu.RowHeight(24)
				menu.FontSize(13)
				declareEntries(menu, entry.entries)
			}).Icon(*entry.icon)
			continue
		}
		item := menu.Item(tr(entry.label)).Disabled(entry.disabled)
		if entry.icon != nil {
			item.Icon(*entry.icon)
		}
		if entry.id == reopenAction {
			item.Keys(ui.Primary|gfx.ModifierShift, "t")
		}
		if item.Clicked() {
			ui.After(entry.act)
		}
	}
}

// tabMenuEntries is what can be done with a tab, in the web client's order.
func (w *workspace) tabMenuEntries(tab tabPage) []menuEntry {
	var entries []menuEntry
	add := func(id tabAction, label string, icon *gfx.Icon, act func()) *menuEntry {
		entries = append(entries, menuEntry{id: id, label: label, icon: icon, act: act})
		return &entries[len(entries)-1]
	}
	separate := func() { entries = append(entries, menuEntry{separator: true}) }
	if tab.kind() == queryKind {
		add(renameAction, "Rename Tab", &lucide.Pencil, func() { w.startRename(tab) })
	}
	if tab.kind() != searchKind {
		add(duplicateAction, "Duplicate Tab", &lucide.Copy, func() { w.duplicateTab(tab) })
	}
	if tab.kind() != queryKind {
		add(suffixAction, "Set Tab Suffix", &lucide.Tag, func() { w.suffixEditor.start(tab) })
	}
	add(copyNameAction, "Copy Tab Name", &lucide.Copy, func() {
		if err := app.SetClipboardText(fullTitle(tab)); err != nil {
			w.toaster.Show(trf("Copy failed: %s", err.Error()), "", ui.ToastError)
		} else {
			w.toaster.Show(tr("Copied"), "", ui.ToastDefault)
		}
	})
	entries = append(entries, menuEntry{label: "Split", icon: &lucide.ArrowRight, entries: w.splitEntries(tab)})
	separate()
	pin := "Pin Tab"
	if tab.head().pinned {
		pin = "Unpin Tab"
	}
	add(pinAction, pin, &lucide.Pin, func() { w.pinTab(tab, !tab.head().pinned) })
	add(saveAllAction, "Save All Tabs", &lucide.Save, w.saveAllTabs).disabled = !slices.ContainsFunc(w.tabs, holdsText)
	add(reopenAction, "Reopen Closed Tab", &lucide.RotateCcw, w.reopenClosedTab).disabled = len(w.closed) == 0
	add(recentTabsAction, "Recent Tabs…", nil, func() { w.recents.start(recentTabs) })
	add(recentTablesAction, "Recent Tables…", nil, func() { w.recents.start(recentTables) })
	add(closeAction, "Close Tab", &lucide.X, func() { w.closeTabs([]tabPage{tab}) })
	entries = append(entries, menuEntry{label: "Close multiple tabs", icon: &lucide.X, entries: w.closeEntries(tab)})
	separate()
	full := w.panes.layout.FullTabTitles
	titles, icon := "Show Full Tab Titles", &lucide.Maximize2
	if full {
		titles, icon = "Shorten Tab Titles", &lucide.Minimize2
	}
	add(titlesAction, titles, icon, func() {
		w.keepLayout(func(l *layout) { l.FullTabTitles = !full })
		numberTabs(w.tabs)
	})
	if query, ok := tab.(*queryTab); ok {
		add(locateAction, "Locate in sidebar", &lucide.Crosshair, func() {
			if w.panes.layout.SidebarHidden {
				w.showSidebar(true)
			}
			w.sidebar.locate(query)
		})
		if query.savedQuery() != nil {
			add(locateFileAction, "Locate current file", &lucide.Crosshair, func() {
				if w.dock.open != libraryDock {
					w.openDock(libraryDock)
				}
				w.library.panel.locate(query.savedID)
			})
		}
	}
	return entries
}

func (w *workspace) splitEntries(tab tabPage) []menuEntry {
	entries := []menuEntry{
		{id: splitRightAction, label: "Split Right", icon: &lucide.ArrowRight, disabled: !w.canSplit(), act: func() { w.splitTab(tab, false) }},
		{id: splitDownAction, label: "Split Down", icon: &lucide.ArrowDown, disabled: !w.canSplit(), act: func() { w.splitTab(tab, true) }},
	}
	if len(w.groups) > 1 {
		entries = append(entries, menuEntry{id: directionAction, label: "Change Split Direction", icon: &lucide.RotateCw, act: func() { w.stacked = !w.stacked }})
	}
	if tab.head().group != w.groups[0] {
		entries = append(entries, menuEntry{id: unsplitAction, label: "Unsplit", icon: &lucide.ArrowRight, act: func() { w.moveToGroup(tab, w.groups[0]) }})
	}
	return entries
}

// closeEntries close several tabs. Pinned tabs and the others leave each other alone.
func (w *workspace) closeEntries(tab tabPage) []menuEntry {
	group := tab.head().group
	section := slices.DeleteFunc(w.sortTabs(w.tabsOf(group)), func(other tabPage) bool { return other.head().pinned != tab.head().pinned })
	index := slices.Index(section, tab)
	entries := []menuEntry{{id: closeOthersAction, label: "Close Other Tabs", icon: &lucide.X, act: func() { w.closeOtherTabs(tab) }}}
	add := func(id tabAction, label string, tabs []tabPage) {
		entries = append(entries, menuEntry{id: id, label: label, icon: &lucide.X, disabled: len(tabs) == 0, act: func() { w.closeTabs(tabs) }})
	}
	add(closeLeftAction, "Close Tabs to the Left", section[:index])
	add(closeRightAction, "Close Tabs to the Right", section[index+1:])
	add(closeAllAction, "Close All Tabs", section)
	if w.panes.layout.TabGrouping == noGrouping {
		return entries
	}
	for _, row := range w.tabRows(group) {
		for _, entry := range row.entries {
			if entry.tab == tab {
				add(closeGroupOthersAction, "Close Other Tabs in Group", slices.DeleteFunc(slices.Clone(entry.group.tabs), func(other tabPage) bool { return other == tab }))
				add(closeGroupAction, "Close Tab Group", entry.group.tabs)
			}
		}
	}
	return entries
}

// tabOrderMenu is the part of the web client's tab organization menu that this client has.
func (w *workspace) tabOrderMenu(menu *ui.MenuItems) {
	menu.RowHeight(28)
	menu.Label(tr("Tab bar position"))
	bottom := w.panes.layout.TabsAtBottom
	if menu.Item(trIn("settings.tabPlacementTop", "Top")).Icon(lucide.PanelTop).Chosen(!bottom).Toggled() {
		w.keepLayout(func(l *layout) { l.TabsAtBottom = false })
	}
	if menu.Item(trIn("settings.tabPlacementBottom", "Bottom")).Icon(lucide.PanelBottom).Chosen(bottom).Toggled() {
		w.keepLayout(func(l *layout) { l.TabsAtBottom = true })
	}
	menu.Separator()
	menu.Label(tr("Group by"))
	for _, choice := range []struct {
		grouping tabGrouping
		label    string
		icon     gfx.Icon
	}{
		{noGrouping, "No grouping", lucide.Ungroup}, {byDatabaseType, "Group by database type", lucide.Database},
		{byDatabase, "Group by database", lucide.Database}, {byConnection, "Group by connection", lucide.Server},
		{byTree, "Group by connection, database and table", lucide.Server},
	} {
		if menu.Item(tr(choice.label)).Icon(choice.icon).Chosen(w.panes.layout.TabGrouping == choice.grouping).Toggled() {
			w.keepLayout(func(l *layout) { l.TabGrouping = choice.grouping })
		}
	}
	menu.Separator()
	menu.Label(tr("Sort by"))
	for _, order := range []struct {
		sort  tabSort
		label string
		icon  gfx.Icon
	}{
		{manualOrder, "Manual order", lucide.ListOrdered}, {sortByCreation, "Creation time", lucide.Clock3},
		{sortByUse, "Recently used", lucide.Clock3}, {sortByTitle, "Tab name", lucide.ArrowDownAZ},
	} {
		if menu.Item(tr(order.label)).Icon(order.icon).Chosen(w.panes.layout.TabSort == order.sort).Toggled() {
			w.keepLayout(func(l *layout) { l.TabSort = order.sort })
		}
	}
	menu.Separator()
	menu.Label(tr("Maximum tab width"))
	for _, limit := range []struct {
		width float32
		label string
	}{{0, "Unlimited (adaptive)"}, {160, "Compact (160px)"}, {200, "Medium (200px)"}, {240, "Standard (240px)"}, {320, "Wide (320px)"}} {
		icon := lucide.FoldHorizontal
		if limit.width == 0 {
			icon = lucide.Maximize2
		}
		if menu.Item(tr(limit.label)).Icon(icon).Chosen(w.panes.layout.TabMaxWidth == limit.width).Toggled() {
			w.keepLayout(func(l *layout) { l.TabMaxWidth = limit.width })
		}
	}
}
