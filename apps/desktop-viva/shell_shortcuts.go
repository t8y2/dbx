package main

import (
	"slices"
	"strconv"
)

// declareShortcuts are the window's keys.
func (w *workspace) declareShortcuts() {
	if w.settings.keys.record != nil { // the keys are to be chosen, not to act
		return
	}
	if pressed("newQuery") {
		w.newQuery()
	}
	if pressed("quickOpen") {
		w.openQuick()
	}
	if pressed("globalSearch") {
		w.openQuick()
		w.quick.category = quickFileContent
	}
	if pressed("toggleSidebar") {
		w.showSidebar(w.panes.layout.SidebarHidden)
	}
	if pressed("reopenClosedTab") {
		w.reopenClosedTab()
	}
	if pressed("openSettings") {
		w.openSettings()
	}
	if pressed("navigateTabHistoryBack") {
		w.goBack(-1)
	}
	if pressed("navigateTabHistoryForward") {
		w.goBack(1)
	}
	if pressed("focusSearch") {
		w.focusSearch()
	}
	if pressed("toggleAiPanel") {
		w.toggleDock(aiDock)
	}
	if pressed("openRecentTabs") {
		w.recents.start(recentTabs)
	}
	if pressed("openRecentTables") {
		w.recents.start(recentTables)
	}
	w.switcher.shortcuts(w)
	page, tab := w.page(), w.tab()
	if w.aside() {
		if pressed("closeTab") {
			w.closeAside()
		}
	} else if page != nil && pressed("closeTab") && (tab == nil || !tab.clearResults()) {
		w.closeTabs([]tabPage{page})
	}
	if page == nil {
		return
	}
	if tab != nil && !w.aside() {
		// The editor has the key to itself while it is typed in.
		if pressed("commitTransaction") && tab.uncommitted() {
			tab.endTransaction(true)
		}
		if tab.output && pressed("refreshData") {
			tab.refreshResults()
		}
		bar := &tab.editor.target
		for id, picker := range map[shortcutID]*picker{"openConnectionPicker": &bar.connection, "openDatabasePicker": &bar.database, "openSchemaPicker": &bar.schema} {
			if pressed(id) {
				picker.toggle()
			}
		}
		if tab.output && tab.table == nil && pressed("toggleResultsPane") {
			tab.hidden = !tab.hidden
		}
		if tab.output && !tab.hidden && pressed("focusResultGrid") {
			tab.results.current().grid.focus = true
		}
		if tab.table == nil && pressed("focusSqlEditor") {
			tab.editor.focus = true
		}
	}
	if pressed("closeOtherTabs") {
		w.closeOtherTabs(page)
	}
	if pressed("closeAllTabs") {
		w.closeTabs(w.shownTabs())
	}
	if pressed("switchToPreviousTab") {
		w.stepTab(-1)
	}
	if pressed("switchToNextTab") {
		w.stepTab(1)
	}
	for i := range 9 {
		if pressed(shortcutID(switchToTab + strconv.Itoa(i+1))) {
			if shown := w.shownTabs(); i < len(shown) {
				w.activate(shown[i])
			}
		}
	}
}

// refreshResults reads again what the tab shows of the database.
func (tab *queryTab) refreshResults() {
	switch t := tab.table; {
	case t == nil && tab.output:
		tab.results.refresh()
	case t == nil:
	case t.waiting:
		t.open()
	case t.structure == nil:
		t.refresh()
	case !t.structure.loading && !t.structure.saving && !t.structure.changed(): // which would drop the changes
		t.structure.load()
	}
}

// focusSearch goes to the search of the page on screen, or else to that of the sidebar,
// which has the key to itself while the keyboard is in it.
func (w *workspace) focusSearch() {
	if !w.aside() {
		switch tab := w.page().(type) {
		case *queryTab:
			tab.editor.openFind()
			return
		case *searchTab:
			tab.focus = true
			return
		case interface{ focusSearch() }:
			tab.focusSearch()
			return
		}
	}
	w.sidebar.focusSearch()
}

// newQuery opens an empty tab where the user is working: on what is selected in the tree
// when they were there last, or else on the database of the tab shown.
func (w *workspace) newQuery() {
	var tab, node target
	if page := w.page(); page != nil {
		tab = page.place()
	}
	if w.sidebar.selected != nil {
		node = w.sidebar.selected.at
	}
	if w.sidebar.used {
		tab, node = node, tab
	}
	if !slices.ContainsFunc(w.connections, func(c connection) bool { return c.takesQueries() }) {
		return
	}
	w.openQuery("", newQueryTarget(w.connections, w.open, tab, node), "")
}

// newQueryTarget is the first of the places that takes a query, or else the connection
// there is no doubt about. Without one the user has to choose.
func newQueryTarget(connections []connection, open []string, places ...target) target {
	connections = slices.DeleteFunc(slices.Clone(connections), func(c connection) bool { return !c.takesQueries() })
	for _, at := range places {
		if i := slices.IndexFunc(connections, func(c connection) bool { return c.ID == at.ConnectionID }); i >= 0 {
			if at.Database == "" {
				at.Database = connections[i].Database
			}
			return at
		}
	}
	if len(connections) != 1 {
		connections = slices.DeleteFunc(connections, func(c connection) bool { return !slices.Contains(open, c.ID) })
	}
	if len(connections) != 1 {
		return target{}
	}
	return target{ConnectionID: connections[0].ID, Database: connections[0].Database}
}

func (w *workspace) openConnectionQuery(c *connection) {
	if !c.takesQueries() {
		w.sidebar.reveal(w, target{ConnectionID: c.ID})
		return
	}
	w.openQuery("", target{ConnectionID: c.ID, Database: c.Database}, "")
}
