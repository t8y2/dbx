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
	if ui.Shortcut(ui.Primary, "b") {
		w.showSidebar(w.panes.layout.SidebarHidden)
	}
	if ui.Shortcut(ui.Primary|gfx.ModifierShift, "t") {
		w.reopenClosedTab()
	}
	if ui.Shortcut(ui.Primary, ",") {
		w.openSettings()
	}
	tab := w.tab()
	if w.settings.front {
		if ui.Shortcut(ui.Primary, "w") {
			w.closeSettings()
		}
	} else if tab != nil && ui.Shortcut(ui.Primary, "w") && !tab.clearResults() {
		w.closeTabs([]*queryTab{tab})
	}
	if tab == nil {
		return
	}
	if ui.Shortcut(gfx.ModifierShift|gfx.ModifierAlt, "w") {
		w.closeOtherTabs(tab)
	}
	if ui.Shortcut(ui.Primary|gfx.ModifierShift, "[") {
		w.stepTab(-1)
	}
	if ui.Shortcut(ui.Primary|gfx.ModifierShift, "]") {
		w.stepTab(1)
	}
	// The web client lists the tabs while Control is held. A quick press goes to the
	// one used before, which is all there is here.
	if ui.Shortcut(gfx.ModifierControl, "tab") && len(w.recent) > 1 {
		w.activate(w.recent[len(w.recent)-2])
	}
	for i := range 9 {
		if ui.Shortcut(ui.Primary, strconv.Itoa(i+1)) {
			if shown := w.shownTabs(); i < len(shown) {
				w.activate(shown[i])
			}
		}
	}
}

// newQuery opens an empty tab where the user is working: on the database of the tab
// shown, or else on the first connection.
func (w *workspace) newQuery() {
	if tab := w.tab(); tab != nil && slices.ContainsFunc(w.connections, func(c connection) bool { return c.ID == tab.at.ConnectionID }) {
		w.openQuery("", tab.at, "", false)
	} else if len(w.connections) > 0 {
		w.openConnectionQuery(&w.connections[0])
	}
}

func (w *workspace) openConnectionQuery(c *connection) {
	w.openQuery("", target{ConnectionID: c.ID, Database: c.Database}, "", false)
}
