package main

import (
	"strings"

	"github.com/vivaui/viva/ui"
)

// statement is a range of the script in bytes. End leaves the delimiter out and
// Delimited includes it.
type statement struct {
	Start     int `json:"start"`
	End       int `json:"end"`
	Delimited int `json:"delimited"`
}

// statements finds the statements of a text. plain is SQL for a server with a language of
// its own.
func (core *coreSession) statements(at target, sql string, plain bool) ([]statement, error) {
	var statements []statement
	err := core.call("editor.statements", struct {
		target
		SQL   string `json:"sql"`
		Plain bool   `json:"plain,omitempty"`
	}{at, sql, plain}, &statements)
	return statements, err
}

// script is the statements of the text they were read from.
type script struct {
	text       string
	source     target
	statements []statement
	requests   bool // they are requests to Elasticsearch
	reading    bool
}

// maxInlineScript is the longest text, in bytes, that is split into statements while
// the window waits.
const maxInlineScript = 64 << 10

// update reads the statements after the text changed. For a long script that takes
// longer than a frame, so the ones of the text before stay away until then.
func (s *script) update(tab *queryTab, sql string) {
	if s.text == sql && s.source == tab.at || s.reading {
		return
	}
	if len(sql) <= maxInlineScript {
		s.read(tab, sql)
		return
	}
	w, at, plain := tab.workspace, tab.at, tab.mongo.sql
	s.reading, s.statements, s.text = true, nil, ""
	w.background.run(func() func() {
		statements, _ := w.core.statements(at, sql, plain)
		return func() {
			s.reading, s.text, s.source, s.statements, s.requests = false, sql, at, statements, takesRequests(tab.databaseType()) && isRequest(sql)
		}
	})
}

func (s *script) read(tab *queryTab, sql string) {
	s.text, s.source, s.requests = sql, tab.at, takesRequests(tab.databaseType()) && isRequest(sql)
	s.statements, _ = tab.workspace.core.statements(tab.at, sql, tab.mongo.sql)
}

// at is the statement the caret is in, or none on a blank line and in a comment
// between statements. It follows statementRangeAtCursor of the web client.
func (s *script) at(caret int) (statement, bool) {
	caret = min(caret, len(s.text))
	lineStart := strings.LastIndexByte(s.text[:caret], '\n') + 1
	line := s.text[lineStart:lineEnd(s.text, caret)]
	code := strings.TrimSpace(line)
	if code == "" || !s.requests && (strings.HasPrefix(code, "--") || strings.HasPrefix(code, "//")) {
		return statement{}, false
	}
	for i, found := range s.statements {
		switch {
		case caret < found.Start && s.requests:
			return found, true // in the comments before it
		case caret < found.Start:
			// In front of a statement on its own line.
			before := s.text[lineStart:found.Start]
			return found, strings.TrimSpace(before) == "" && !strings.Contains(before, "\n")
		case caret <= found.Delimited:
			return found, true
		case i+1 == len(s.statements) || caret < s.statements[i+1].Start:
			if endsOnLine := found.Delimited >= lineStart; endsOnLine {
				return found, true
			}
		}
	}
	return statement{}, false
}

// statement is the one at the caret, of the text as it is now even when that takes long.
func (e *sqlEditor) statement() (statement, bool) {
	if e.script.text != e.text() || e.script.source != e.tab.at {
		e.script.read(e.tab, e.text())
	}
	return e.script.at(e.caret())
}

// selected is the SQL the user selected, if there is any but space, and where it is.
func (e *sqlEditor) selected() (string, int) {
	selection := e.selection()
	selected := e.text()[selection.Start:selection.End]
	sql := strings.TrimSpace(selected)
	return sql, selection.Start + strings.Index(selected, sql)
}

// runCurrent runs the selection, and otherwise the statement at the caret or, when the
// settings say so, the whole script.
func (e *sqlEditor) runCurrent() { e.runShown(false) }

// runApart is runCurrent with the results in a tab of their own.
func (e *sqlEditor) runApart() { e.runShown(true) }

func (e *sqlEditor) runShown(apart bool) {
	e.apart = apart
	defer func() { e.apart = false }()
	if prefs.ExecuteMode == executeAll {
		e.runAll()
		return
	}
	sql, start, ok := e.current()
	if !ok {
		e.tab.workspace.toaster.Show(tr("There is no executable statement at the cursor."), "", ui.ToastDefault)
		return
	}
	e.run(sql, start)
}

// current is the selection, and otherwise the statement at the caret, if there is one.
func (e *sqlEditor) current() (sql string, start int, ok bool) {
	sql, start = e.selected()
	if sql != "" {
		return sql, start, true
	}
	found, ok := e.statement()
	if !ok {
		return "", 0, false
	}
	sql = e.text()[found.Start:found.End]
	if whole := strings.TrimSpace(e.text()); strings.TrimSpace(strings.TrimSuffix(whole, ";")) == sql {
		sql = whole
	}
	return sql, found.Start, true
}

// runAll runs the selection, and otherwise the whole script.
func (e *sqlEditor) runAll() {
	sql, start := e.selected()
	if sql == "" {
		sql = strings.TrimSpace(e.text())
		start = strings.Index(e.text(), sql)
	}
	e.run(sql, start)
}

// run executes the part of the script that starts at start, when the user agrees to it.
func (e *sqlEditor) run(sql string, start int) { e.runIn(e.text(), sql, start) }

// runIn is run for a part of a script that need not be the one in the editor.
func (e *sqlEditor) runIn(script, sql string, start int) {
	if sql == "" || e.tab.busy || e.parameters.asking || e.safety.asking {
		return
	}
	e.focus = true
	e.closeCompletion()
	at, apart := e.tab.at, e.apart
	run := func(filled string) {
		e.safety.ask(e.tab, at, filled, func() {
			e.outcome = outcome{script: script, sql: filled, start: start, at: -1}
			if selection := e.selection(); selection.Start == selection.End { // the line over a selection is not part of it
				e.outcome.named = script[:start]
			}
			if filled != sql {
				e.outcome.filled = len(sql)
			}
			if apart {
				e.tab.executeApart(at, filled)
			} else {
				e.tab.run(at, filled, false)
			}
		})
	}
	switch {
	case e.shell(), e.tab.speaksRedis(), isRequest(sql) && takesRequests(e.tab.databaseType()):
		run(sql) // which has no parameters
	case e.tab.speaksMongo():
		e.translate(sql, run)
	default:
		e.parameters.ask(e.tab, at, sql, script[:start+len(sql)], run)
	}
}

// moveStatement puts the caret at the start of the statement after or before the one
// it is in.
func (e *sqlEditor) moveStatement(forward bool) {
	e.statement() // reads the script when it changed
	caret, to := e.caret(), -1
	for _, found := range e.script.statements {
		if forward && found.Start > caret {
			to = found.Start
			break
		}
		if !forward && found.Start < caret {
			to = found.Start
		}
	}
	if to >= 0 {
		e.selectBytes(to, to)
	}
}

func (e *sqlEditor) selectStatement() {
	if found, ok := e.statement(); ok {
		e.selectBytes(found.Start, found.End)
	}
}

func (e *sqlEditor) statementStart() {
	if found, ok := e.statement(); ok {
		e.selectBytes(found.Start, found.Start)
	}
}
