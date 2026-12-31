package main

import (
	"encoding/json"
	"os"
)

// pageSize is how many rows a query reads at first, the web client's default.
const pageSize = 100

// queryTab is an editor over the result of what it last ran.
type queryTab struct {
	workspace *workspace
	id        int
	title     string
	at        target
	editor    sqlEditor
	results   resultPane
	busy      bool
	runs      int // tells the reply of the last run from one it replaced
}

func newQueryTab(w *workspace, id int, title string, at target) *queryTab {
	tab := &queryTab{workspace: w, id: id, title: title, at: at}
	tab.results.init(tab)
	return tab
}

func (tab *queryTab) declare() {
	tab.editor.declare(tab)
	tab.results.declare(tab)
}

// execute runs sql and shows its result. What the table says about the rows follows
// them, and makes them editable.
func (tab *queryTab) execute(sql string) {
	w := tab.workspace
	tab.runs++
	run := tab.runs
	tab.busy = true
	tab.results.running()
	finish := func(apply func()) func() {
		return func() {
			if tab.runs == run {
				apply()
			}
		}
	}
	w.background.run(func() func() {
		reply, err := w.core.query(tab.at, sql, pageSize)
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
				return
			}
			tab.results.show(result, reply.ExecutedSQL)
			if len(result.Columns) == 0 {
				tab.busy = false
				return
			}
			w.background.run(func() func() {
				source, err := w.core.describe(tab.at, sql)
				return finish(func() {
					tab.busy = false
					tab.results.describe(source, err)
				})
			})
		})
	})
}
