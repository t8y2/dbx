package main

import (
	"slices"
	"strconv"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// declareShortcuts are the window's keys, the defaults of shortcutRegistry.ts.
func (w *workspace) declareShortcuts() {
	if ui.Shortcut(ui.Primary, "t") {
		w.newQuery()
	}
	if ui.Shortcut(ui.Primary, "p") {
		w.openQuick()
	}
	if ui.Shortcut(ui.Primary, "b") {
		w.showSidebar(w.panes.layout.SidebarHidden)
	}
	if ui.Shortcut(ui.Primary|gfx.ModifierShift, "t") {
		w.reopenClosedTab()
	}
	if ui.Shortcut(ui.Primary, ",") {
		w.openSettings()
	}
	if ui.Shortcut(gfx.ModifierControl|gfx.ModifierAlt, "left") {
		w.goBack(-1)
	}
	if ui.Shortcut(gfx.ModifierControl|gfx.ModifierAlt, "right") {
		w.goBack(1)
	}
	if ui.Shortcut(ui.Primary, "f") {
		w.focusSearch()
	}
	w.switcher.shortcuts(w)
	page, tab := w.page(), w.tab()
	if w.settings.front {
		if ui.Shortcut(ui.Primary, "w") {
			w.closeSettings()
		}
	} else if page != nil && ui.Shortcut(ui.Primary, "w") && (tab == nil || !tab.clearResults()) {
		w.closeTabs([]tabPage{page})
	}
	if page == nil {
		return
	}
	if tab != nil && !w.settings.front {
		// The editor has the key to itself while it is typed in.
		if tab.output && ui.Shortcut(0, "f5") {
			tab.refreshResults()
		}
		bar := &tab.editor.target
		for i, picker := range []*picker{&bar.connection, &bar.database, &bar.schema} {
			if ui.Shortcut(ui.Primary|gfx.ModifierAlt, "cds"[i:i+1]) {
				picker.toggle()
			}
		}
	}
	if ui.Shortcut(closeOthersKeys(), "w") {
		w.closeOtherTabs(page)
	}
	if ui.Shortcut(ui.Primary|gfx.ModifierShift, "[") {
		w.stepTab(-1)
	}
	if ui.Shortcut(ui.Primary|gfx.ModifierShift, "]") {
		w.stepTab(1)
	}
	for i := range 9 {
		if ui.Shortcut(ui.Primary, strconv.Itoa(i+1)) {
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
	if !w.settings.front {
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

// newQuery opens an empty tab where the user is working: on the database of the tab
// shown, or else on the first connection.
func (w *workspace) newQuery() {
	if tab := w.page(); tab != nil && slices.ContainsFunc(w.connections, func(c connection) bool { return c.ID == tab.place().ConnectionID }) {
		w.openQuery("", tab.place(), "")
	} else if len(w.connections) > 0 {
		w.openConnectionQuery(&w.connections[0])
	}
}

func (w *workspace) openConnectionQuery(c *connection) {
	w.openQuery("", target{ConnectionID: c.ID, Database: c.Database}, "")
}
