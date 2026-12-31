package main

import (
	"encoding/json"
	"os"
	"strings"

	"github.com/vivaui/viva/gfx"
)

// pageSize is how many rows a query reads at first, the web client's default.
const pageSize = 100

// queryTab is an editor over the result of what it last ran.
type queryTab struct {
	workspace *workspace
	id        int
	title     string // "" shows the connection's name
	at        target
	data      bool   // the rows of a table, not a query
	saved     string // the SQL that is not a change: what the tab opened with
	editor    sqlEditor
	results   resultPane
	busy      bool
	runs      int  // tells the reply of the last run from one it replaced
	output    bool // the results are shown under the editor

	number   int    // tells it from other tabs named numbered
	numbered string // the name number was given for
	hit      gfx.ID // its place in the tab bar
}

func newQueryTab(w *workspace, id int, title string, at target) *queryTab {
	tab := &queryTab{workspace: w, id: id, title: title, at: at}
	tab.results.init(tab)
	return tab
}

func (tab *queryTab) databaseType() string {
	if connection := tab.workspace.connection(tab.at.ConnectionID); connection != nil {
		return connection.DatabaseType
	}
	return ""
}

// sqlChanged reports SQL that was typed and is nowhere else.
func (tab *queryTab) sqlChanged() bool {
	sql := tab.editor.text()
	return !tab.data && sql != tab.saved && strings.TrimSpace(sql) != ""
}

// draftedRows is how many rows of the results have changes that are not in the
// database.
func (tab *queryTab) draftedRows() int { return tab.results.grid.set.pending() }

// unsaved reports whether closing the tab loses something.
func (tab *queryTab) unsaved() bool { return tab.sqlChanged() || tab.draftedRows() > 0 }

// clearResults takes the results away and reports whether there were any to take. It
// leaves results with drafts alone.
func (tab *queryTab) clearResults() bool {
	if !tab.output || tab.busy || tab.data || tab.draftedRows() > 0 {
		return false
	}
	tab.output, tab.results = false, resultPane{}
	tab.results.init(tab)
	return true
}

// execute runs sql and shows its result. What the table says about the rows follows
// them, and makes them editable.
func (tab *queryTab) execute(sql string) {
	w := tab.workspace
	tab.runs++
	run := tab.runs
	tab.busy, tab.output = true, true
	tab.results.init(tab)
	tab.results.running()
	at := tab.at // the user can choose another while this runs
	finish := func(apply func()) func() {
		return func() {
			if tab.runs == run {
				apply()
			}
		}
	}
	w.background.run(func() func() {
		reply, err := w.core.query(at, sql, pageSize)
		var result queryResult
		if err == nil {
			err = json.Unmarshal(reply.Query, &result)
		}
		if err == nil && w.resultFile != "" {
			err = os.WriteFile(w.resultFile, reply.Query, 0o600)
		}
		return finish(func() {
			if err != nil {
				tab.busy = false
				tab.results.fail(err)
				tab.editor.ran(sql, err)
				return
			}
			tab.results.show(result, reply.ExecutedSQL)
			tab.editor.ran(sql, nil)
			if len(result.Columns) == 0 {
				tab.busy = false
				return
			}
			w.background.run(func() func() {
				source, err := w.core.describe(at, sql)
				return finish(func() {
					tab.busy = false
					tab.results.describe(source, err)
				})
			})
		})
	})
}
