package main

import (
	"encoding/json"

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
}

// workspace is the window: the connections beside the open tabs. Each area keeps its
// own state in its own file and reaches the others only through the methods here.
type workspace struct {
	core        *coreSession
	background  background
	connections []connection
	resultFile  string

	sidebar sidebar
	tabs    []*queryTab
	active  int
	nextTab int
	trace   *trace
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

// openQuery opens a tab on a database with sql in its editor and shows it. run
// executes the SQL at once, as opening a table does.
func (w *workspace) openQuery(title string, at target, sql string, run bool) *queryTab {
	w.nextTab++
	tab := newQueryTab(w, w.nextTab, title, at)
	tab.editor.setText(sql)
	w.tabs, w.active = append(w.tabs, tab), len(w.tabs)
	if run {
		tab.execute(sql)
	}
	return tab
}

func (w *workspace) closeTab(index int) {
	if index < 0 || index >= len(w.tabs) {
		return
	}
	w.tabs = append(w.tabs[:index:index], w.tabs[index+1:]...)
	if w.active > index || w.active == len(w.tabs) {
		w.active--
	}
}

func (w *workspace) view() {
	w.background.apply()
	ui.Column().Fill().Background(paper).Children(func() {
		w.declareToolbar()
		ui.Row().FillWidth().Basis(0).Grow(1).Children(func() {
			w.sidebar.declare(w)
			ui.Column().Basis(0).Grow(1).FillHeight().Children(func() {
				w.declareTabBar()
				if tab := w.tab(); tab != nil {
					ui.KeyInt(tab.id)
					ui.Column().FillWidth().Basis(0).Grow(1).Children(tab.declare)
				}
			})
		})
	})
	w.trace.record(w)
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
