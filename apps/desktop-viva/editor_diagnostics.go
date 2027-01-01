package main

import (
	"slices"
	"time"

	textedit "github.com/vivaui/viva/text"
)

// The diagnostics of SQL are those of the web client, whose own code the core runs
// (diagnostics.rs): tables and columns the server does not have, names two columns of a
// result share and what the parser makes no sense of. With the setting on "auto" only the
// names are looked at.

// diagnosedAround is how many lines beside those in view are looked at with them.
const diagnosedAround = 40

// sqlDiagnosis is what the diagnostics that are shown were asked about.
type sqlDiagnosis struct {
	at       target
	mode     string
	revision int // of the schema, as metadata counts its changes
	from, to int // the lines
	waiting  int // 1 + the caret for which the web client's code wants to wait, or 0
}

type diagnoseRequest struct {
	target
	SQL      string         `json:"sql"`
	Cursor   int            `json:"cursor"` // in UTF-16 units, as are From and To
	From     int            `json:"from"`
	To       int            `json:"to"`
	Mode     string         `json:"mode"`
	Revision int            `json:"revision"`
	Settings scriptSettings `json:"settings"`
}

type diagnoseReply struct {
	Problems []struct {
		From, To  int
		Message   string
		Error     bool
		Duplicate bool // the message is the name of a column
	}
	Unknown []struct{ From, To int } // names that are written red
	Later   bool                     // it is not the time to tell, as while a word is typed
}

// followSQL asks about SQL once it was left alone for a moment, and again when other lines
// come into view or the schema changes.
func (p *shellProblems) followSQL(e *sqlEditor, text string) {
	at, w := e.tab.at, e.tab.workspace
	if prefs.Diagnostics == diagnosticsOff || e.tab.speaksRedis() || e.dialect.language != nil || at.ConnectionID == "" {
		text = ""
	}
	first, last := e.view.Code.VisibleLines()
	asked := &p.sql
	if text == p.text && (text == "" || at == asked.at && prefs.Diagnostics == asked.mode && w.metadata.revision == asked.revision &&
		first >= asked.from && last <= asked.to && (asked.waiting == 0 || asked.waiting == e.caret()+1)) {
		return
	}
	p.asks++
	// What was found is of the old text. It stays while the same text is looked at again.
	if text != p.text || at != asked.at {
		p.take(e, nil)
	}
	p.text = text
	*asked = sqlDiagnosis{at: at, mode: prefs.Diagnostics, revision: w.metadata.revision, from: max(first-diagnosedAround, 0), to: last + diagnosedAround}
	if text == "" {
		return
	}
	asks := p.asks
	w.background.run(func() func() {
		time.Sleep(problemsDelay)
		return func() {
			if p.asks == asks {
				p.diagnose(e)
			}
		}
	})
}

// diagnose asks about the text as it is. One check runs at a time: that of a long script
// takes seconds, and what is typed meanwhile is asked about when it is done.
func (p *shellProblems) diagnose(e *sqlEditor) {
	if p.text == "" {
		return
	}
	if p.diagnosing {
		p.due = true
		return
	}
	p.diagnosing = true
	asks, w, text, asked := p.asks, e.tab.workspace, p.text, p.sql
	caret := min(e.caret(), len(text))
	start := lineOffset(text, asked.from)
	end := start + lineOffset(text[start:], asked.to-asked.from+1)
	request := diagnoseRequest{
		target: asked.at, SQL: text, Cursor: utf16Len(text[:caret]), From: utf16Len(text[:start]), To: utf16Len(text[:end]),
		Mode: asked.mode, Revision: asked.revision, Settings: prefs.script(),
	}
	w.background.run(func() func() {
		var reply diagnoseReply
		err := w.core.call("editor.diagnostics", request, &reply)
		return func() {
			p.diagnosing = false
			if p.due {
				p.due = false
				p.diagnose(e)
			}
			if p.asks != asks || err != nil {
				return // as the web client, which tells nothing of a check that failed
			}
			if reply.Later {
				p.sql.waiting = caret + 1
				return
			}
			found, red := diagnosed(text, reply)
			p.take(e, found)
			e.highlight.wrong = red
		}
	})
}

// lineOffset is where a line of text begins, counted from zero, or its end.
func lineOffset(text string, line int) int {
	at := 0
	for range line {
		next := lineEnd(text, at)
		if next == len(text) {
			return next
		}
		at = next + 1
	}
	return at
}

// diagnosed is what a reply underlines, and what of the text it writes red.
func diagnosed(text string, reply diagnoseReply) (found []shellProblem, red []textedit.Span) {
	span := func(from, to int) textedit.Span {
		at := func(units int) int { return textedit.ByteOffsetOf(text, textedit.RuneIndexAtUTF16(text, units)) }
		return textedit.Span{Start: at(from), End: at(to)}
	}
	for _, problem := range reply.Problems {
		message := problem.Message
		if problem.Duplicate {
			message = trf(duplicateColumn, message)
		}
		found = append(found, shellProblem{span(problem.From, problem.To), message, problem.Error})
		if problem.Error {
			red = append(red, span(problem.From, problem.To))
		}
	}
	for _, unknown := range reply.Unknown {
		red = append(red, span(unknown.From, unknown.To))
	}
	slices.SortFunc(red, func(a, b textedit.Span) int { return a.Start - b.Start })
	// The highlighter takes spans that do not overlap.
	kept := red[:0]
	for _, next := range red {
		if n := len(kept); n > 0 && next.Start < kept[n-1].End {
			kept[n-1].End = max(kept[n-1].End, next.End)
			continue
		}
		kept = append(kept, next)
	}
	return found, kept
}
