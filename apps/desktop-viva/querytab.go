package main

import (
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
func (tab *queryTab) draftedRows() int { return tab.results.pending() }

// saveDrafts writes the changes of the results to the database and reports whether all
// of them are there. The tab has to be on screen: a production database asks first, and
// an error is shown with the result.
func (tab *queryTab) saveDrafts(done func(saved bool)) { tab.results.saveAll(done) }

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

// execute runs sql and shows its results. What the table says about the rows follows
// them, and makes them editable.
func (tab *queryTab) execute(sql string) {
	if tab.results.holds(func() { tab.execute(sql) }) {
		return
	}
	w := tab.workspace
	tab.runs++
	run := tab.runs
	tab.busy, tab.output = true, true
	tab.results.running()
	at := tab.at // the user can choose another while this runs
	finish := func(apply func()) func() {
		return func() {
			if tab.runs == run {
				apply()
			}
		}
	}
	size := tab.results.size
	w.background.run(func() func() {
		reply, err := w.core.query(at, sql, size)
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
			tab.results.show(at, reply)
			tab.editor.ran(sql, reply.failure)
			if len(reply.result.Columns) == 0 {
				tab.busy = false
				return
			}
			w.background.run(func() func() {
				source, err := w.core.describe(at, reply.SQL)
				return finish(func() {
					tab.busy = false
					tab.results.describe(source, err)
				})
			})
		})
	})
}
