package main

import (
	"regexp"

	"github.com/vivaui/viva/ui"
)

// changesRows is a statement whose changes can be previewed (dmlChangePreview.ts).
var changesRows = regexp.MustCompile(`(?i)^\s*(update|insert|delete)\b`)

// previewed is the statement whose changes can be previewed: the selection, or else the
// one the caret is in, when it changes rows. It does not split a script that changed: the
// editor does that as it is shown.
func (e *sqlEditor) previewed() (sql string, start int, ok bool) {
	if e.tab.source != nil || e.shell() || e.tab.speaksRedis() || takesRequests(e.tab.databaseType()) {
		return "", 0, false
	}
	sql, start = e.selected()
	if sql == "" {
		if e.script.text != e.text() || e.script.source != e.tab.at {
			return "", 0, false
		}
		found, there := e.script.at(e.caret())
		if !there {
			return "", 0, false
		}
		sql, start = e.text()[found.Start:found.End], found.Start
	}
	return sql, start, changesRows.MatchString(sql)
}

// previewChanges shows the rows a statement would change, with their new values, and
// changes nothing: it runs the SELECT that the core writes for it, in a result tab of its
// own.
func (e *sqlEditor) previewChanges() {
	w := e.tab.workspace
	sql, start, ok := e.previewed()
	if !ok {
		w.toaster.Show(trIn("editor.previewChangesNoStatement", "Select or place the cursor on an UPDATE / INSERT / DELETE statement to preview its changes."), "", ui.ToastDefault)
		return
	}
	if e.tab.busy || e.parameters.asking || e.safety.asking {
		return
	}
	e.focus = true
	e.closeCompletion()
	at := e.tab.at
	e.parameters.ask(e.tab, at, sql, e.text()[:start+len(sql)], func(filled string) {
		w.background.run(func() func() {
			var preview struct {
				SQL       string `json:"sql"`
				Operation string `json:"operation"`
			}
			err := w.core.call("editor.previewChanges", struct {
				target
				SQL string `json:"sql"`
			}{at, filled}, &preview)
			return func() {
				switch {
				case err != nil:
					w.toaster.Show(err.Error(), "", ui.ToastError)
				case !e.tab.busy:
					e.outcome = outcome{at: -1} // nothing of the script ran
					e.tab.executeApart(at, "/* "+trf("Change preview (dry run) for %s statement", preview.Operation)+" */\n"+preview.SQL)
				}
			}
		})
	})
}
