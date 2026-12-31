package main

import (
	"encoding/json"
	"slices"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
)

// connection is a saved DBX connection: what the interface reads of its
// ConnectionConfig.
type connection struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	DatabaseType string `json:"db_type"`
	Database     string `json:"database"`
	Host         string `json:"host"`
	Port         int    `json:"port"`
	Color        string `json:"color"`

	DriverProfile string `json:"driver_profile"`
}

// workspace is the window: the connections beside the open tabs. Each area keeps its
// own state in its own file and reaches the others only through the methods here.
type workspace struct {
	core        *coreSession
	background  background
	connections []connection
	open        []string // the connections in use, as of the last look
	resultFile  string

	metadata metadata
	sidebar  sidebar
	tabs     []*queryTab
	active   int
	nextTab  int
	recent   []*queryTab // in the order they were last shown
	closed   []closedTab
	closing  []*queryTab // asked to close, waiting for an answer
	trace    *trace

	look     appearance
	watching bool // the system's look
	panes    panes
	tabStrip tabStrip
	dialog   connectionDialog
	dock     dock
	library  sqlLibrary
	settings settingsPage
	toaster  ui.Toaster
}

func (w *workspace) connection(id string) *connection {
	for i := range w.connections {
		if w.connections[i].ID == id {
			return &w.connections[i]
		}
	}
	return nil
}

// tab is the active tab, or nil when none is open.
func (w *workspace) tab() *queryTab {
	if w.active < 0 || w.active >= len(w.tabs) {
		return nil
	}
	return w.tabs[w.active]
}

func (w *workspace) newTab(title string, at target, sql string) *queryTab {
	w.nextTab++
	tab := newQueryTab(w, w.nextTab, title, at)
	tab.editor.setText(sql)
	tab.saved = sql
	return tab
}

// openQuery opens a tab on a database with sql in its editor and shows it. A tab
// without a title is named after its connection. run executes the SQL at once and makes
// it a tab of table data, as opening a table does.
func (w *workspace) openQuery(title string, at target, sql string, run bool) *queryTab {
	tab := w.newTab(title, at, sql)
	tab.data = run
	tab.results.init(tab) // tables have a page size of their own
	w.insertTab(len(w.tabs), tab)
	if run {
		tab.execute(sql)
	}
	return tab
}

// forgetConnection drops a deleted connection and closes its tabs.
func (w *workspace) forgetConnection(id string) {
	w.connections = slices.DeleteFunc(w.connections, func(c connection) bool { return c.ID == id })
	w.closed = slices.DeleteFunc(w.closed, func(tab closedTab) bool { return tab.at.ConnectionID == id })
	var tabs []*queryTab
	for _, tab := range w.tabs {
		if tab.at.ConnectionID == id {
			tabs = append(tabs, tab)
		}
	}
	w.closeTabs(tabs)
	w.metadata.forget(id)
}

// report shows an error the user did not see happen. It ignores nil.
func (w *workspace) report(err error) {
	if err != nil {
		w.toaster.Show(err.Error(), "", ui.ToastError)
	}
}

func (w *workspace) view() {
	w.background.apply()
	w.followSystemLook()
	w.declareShortcuts()
	ui.Column().Fill().Background(paper).Children(func() {
		w.declareToolbar()
		ui.Row().FillWidth().Basis(0).Grow(1).Children(func() {
			if !w.panes.layout.SidebarHidden {
				ui.Column().Width(w.panes.sidebar.Pos).Shrink(0).FillHeight().Children(func() { w.sidebar.declare(w) })
				w.panes.declareSidebarSplitter()
			}
			w.declareDock(w.declareContent)
		})
	})
	w.declareConnectionDialog()
	w.declareCloseQuestion()
	w.library.saving.declare(w)
	w.library.panel.question.declare(w)
	w.declareSettingsQuestion()
	ui.Toasts(&w.toaster)
	w.keepSplitters()
	w.trace.record(w)
}

// declareContent is the page beside the sidebar: the tab bar and the active tab, over
// its results once it has any.
func (w *workspace) declareContent() {
	tab := w.tab()
	if w.settings.open && (w.settings.front || tab == nil) {
		w.settings.front = true
		w.declareTabBar()
		if w.settings.front {
			w.declareSettings()
		}
		return
	}
	if tab == nil {
		w.declareWelcome()
		return
	}
	page := ui.Column().FillWidth()
	if tab.output {
		page.Height(w.panes.result.Pos).Shrink(0)
	} else {
		page.Basis(0).Grow(1)
	}
	page.Children(func() {
		w.declareTabBar()
		if tab := w.tab(); tab != nil {
			ui.KeyInt(tab.id)
			ui.Column().FillWidth().Basis(0).Grow(1).Children(func() { tab.editor.declare(tab) })
		}
	})
	if tab.output {
		w.panes.declareResultSplitter()
		ui.KeyInt(tab.id)
		ui.Column().FillWidth().Basis(0).Grow(1).Children(func() { tab.results.declare(tab) })
	}
}

// followSystemLook watches the system's light or dark look for the theme that follows
// it. It starts here because the watch belongs to the running window.
func (w *workspace) followSystemLook() {
	if !w.watching {
		w.watching = true
		app.WatchSystemAppearance(w.background.invalidate.Invalidate)
	}
	dark := w.look.dark
	if w.look.use(w.look.mode); w.look.dark != dark {
		ui.Canvas().RequestFrame()
	}
}

// parseConnections reads one ConnectionConfig or an array of them.
func parseConnections(data []byte) ([]json.RawMessage, []connection, error) {
	var configs []json.RawMessage
	if err := json.Unmarshal(data, &configs); err != nil {
		configs = []json.RawMessage{data}
	}
	connections := make([]connection, len(configs))
	for i, config := range configs {
		if err := json.Unmarshal(config, &connections[i]); err != nil {
			return nil, nil, err
		}
	}
	return configs, connections, nil
}
