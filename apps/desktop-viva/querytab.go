package main

import (
	"os"
	"strings"

	"github.com/vivaui/viva/gfx"
)

// queryTab is an editor over the result of what it last ran.
type queryTab struct {
	workspace *workspace
	id        int
	title     string // "" shows the connection's name
	at        target
	saved     string // the SQL that is not a change: what the tab opened with
	savedID   string // the saved query it shows, or ""
	editor    sqlEditor
	results   resultPane
	busy      bool
	runs      int        // tells the reply of the last run from one it replaced
	output    bool       // the results are shown under the editor
	table     *tablePage // the table the tab is on, which has no editor then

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
	return sql != tab.saved && strings.TrimSpace(sql) != ""
}

// draftedRows is how many rows of the results have changes that are not in the
// database.
func (tab *queryTab) draftedRows() int { return tab.results.pending() }

// saveDrafts writes the changes of the results to the database and reports whether all
// of them are there. The tab has to be on screen: a production database asks first, and
// an error is shown with the result.
func (tab *queryTab) saveDrafts(done func(saved bool)) {
	if tab.table != nil && tab.table.structure != nil {
		tab.table.structure.apply(done)
		return
	}
	tab.results.saveAll(done)
}

// unsaved reports whether closing the tab loses something.
func (tab *queryTab) unsaved() bool {
	if tab.table != nil && tab.table.structure != nil {
		return tab.table.structure.changed()
	}
	return prefs.ConfirmClose && tab.sqlChanged() || tab.draftedRows() > 0
}

// pageSize is how many rows the tab reads at first.
func (tab *queryTab) pageSize() int {
	if tab.table != nil {
		return prefs.TablePageSize
	}
	return prefs.PageSize
}

// clearResults takes the results away and reports whether there were any to take. It
// leaves results with drafts alone.
func (tab *queryTab) clearResults() bool {
	if !tab.output || tab.busy || tab.table != nil || tab.draftedRows() > 0 {
		return false
	}
	tab.output, tab.results = false, resultPane{}
	tab.results.init(tab)
	return true
}

// execute runs sql and shows its results. What the table says about the rows follows
// them, and makes them editable.
func (tab *queryTab) execute(sql string) { tab.run(tab.at, sql, false) }

// run is execute on a database of its own, for running a script again: the same of its
// results is shown then.
func (tab *queryTab) run(at target, sql string, again bool) {
	if tab.results.holds(func() { tab.run(at, sql, again) }) {
		return
	}
	w := tab.workspace
	tab.runs++
	run := tab.runs
	tab.busy, tab.output = true, true
	tab.results.running()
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
		shown := finish(func() {
			if err != nil {
				tab.busy = false
				tab.results.fail(err)
				tab.editor.ran(sql, err)
				return
			}
			shown := tab.results.shown
			tab.results.show(at, sql, reply)
			if again {
				tab.results.showAgain(shown)
			}
			tab.editor.ran(sql, reply.failure)
			current := tab.results.current()
			if !current.hasRows() {
				tab.busy = false
				return
			}
			w.background.run(func() func() {
				source, err := w.core.describe(at, current.SQL)
				return finish(func() {
					tab.busy = false
					tab.results.describe(source, err)
				})
			})
		})
		return func() {
			w.historyChanged()
			shown()
		}
	})
}
