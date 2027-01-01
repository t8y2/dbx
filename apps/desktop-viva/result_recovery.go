package main

import (
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// recovery is the statement of a script that failed and left others that did not run,
// and how many: batchSqlRecovery.ts of the web client. There are none to speak of once
// the user has stopped, in a transaction that the user ends, or for a language that
// goes on by itself.
func (p *resultPane) recovery() (failed, left int) {
	if p.stopped || p.tab.busy || p.tab.session.manual || p.tab.speaksMongo() || p.tab.speaksRedis() {
		return 0, 0
	}
	for i := len(p.results) - 1; i >= 0; i-- {
		if p.results[i].Error == "" {
			continue
		}
		left = 0
		for _, later := range p.results[i+1:] {
			if !later.ran && later.Error == "" {
				left++
			}
		}
		if left > 0 {
			return i, left
		}
	}
	return 0, 0
}

// statementStarts are the bytes of sql, from the one given, at which the statements of
// the results begin, and -1 for one that is not there. A procedure answers several times
// for one statement, which then begins where it did for the first.
func statementStarts(sql string, from int, results []*statementResult) []int {
	starts := make([]int, len(results))
	for i, result := range results {
		starts[i] = -1
		if found := strings.Index(sql[from:], result.SQL); found >= 0 && result.SQL != "" {
			starts[i] = from + found
			from += found + len(result.SQL)
		} else if i > 0 && result.SQL == results[i-1].SQL {
			starts[i] = starts[i-1]
		}
	}
	return starts
}

var delimiterLine = regexp.MustCompile(`(?im)^[ \t]*delimiter[ \t]+\S+.*$`)

// delimiterBefore is the DELIMITER command of the MySQL client that holds at a place of a
// script, which the rest of the script needs in front of it.
func delimiterBefore(sql string, at int) string {
	found := delimiterLine.FindAllString(sql[:at], -1)
	if len(found) == 0 {
		return ""
	}
	return strings.TrimSpace(found[len(found)-1]) + "\n"
}

// resume runs the script again from the statement at index, and keeps what the ones
// before it did. keepGoing goes on past later errors too.
func (p *resultPane) resume(index int, keepGoing bool) {
	tab, w := p.tab, p.tab.workspace
	script, at := p.script, p.ranAt
	start := statementStarts(script, 0, p.results)[index]
	if start < 0 {
		return
	}
	prefix := delimiterBefore(script, start)
	sql := prefix + script[start:]
	size := p.size
	tab.editor.safety.ask(tab, at, sql, func() {
		if tab.busy || p.script != script {
			return
		}
		tab.runs++
		run := tab.runs
		tab.follow()
		where := tab.begin(at)
		where.GoOn = keepGoing
		tab.busy = true
		w.background.run(func() func() {
			reply, err := w.core.runQuery(at, where, sql, resultPage{Size: size}, &recording{})
			return func() {
				w.historyChanged()
				tab.ended(where, reply.aftermath)
				if tab.runs != run {
					return
				}
				tab.busy = false
				// A statement that fails on its own is an error of the call.
				if len(reply.Statements) == 0 {
					if index != len(p.results)-1 {
						w.report(err)
						return
					}
					reply.Statements = []statementRun{{SQL: p.results[index].SQL, Error: err.Error(), failure: err}}
				}
				p.resumed(index, start, prefix, reply)
			}
		})
	})
}

// resumed takes in what the rest of a script did, from the statement at index, which
// begins at start.
func (p *resultPane) resumed(index, start int, prefix string, reply queryPageReply) {
	// The places of the errors are counted from the start of what was sent.
	shift := utf8.RuneCountInString(p.script[:start]) - utf8.RuneCountInString(prefix)
	p.settle()
	p.forget(p.results[index:])
	// One statement that is left is answered with its delimiter.
	if index == len(p.results)-1 && len(reply.Statements) == 1 {
		reply.Statements[0].SQL = p.results[index].SQL
	}
	results, shown := p.results[:index:index], index
	for _, run := range reply.Statements {
		if located, ok := run.failure.(*locatedError); ok {
			located.character += shift
		}
		if run.Error != "" && shown == index {
			shown = len(results)
		}
		results = append(results, p.newResult(p.ranAt, run, false))
	}
	p.results, p.shown, p.view = results, shown, runSummary

	var failure error
	for _, result := range results {
		if failure = result.failure; failure != nil {
			break
		}
	}
	e := &p.tab.editor
	if e.outcome.sql == p.script {
		e.outcome.at, e.outcome.marks.IndicatorLayers = -1, nil
		e.ran(p.script, failure)
	}
	if current := p.current(); current.hasRows() {
		core := p.tab.workspace.core
		p.load(func() func() {
			source, err := current.describe(core)
			return func() { p.describe(source, err) }
		})
	}
}

// declareRecovery asks how to go on with a script that stopped at an error.
func (p *resultPane) declareRecovery() {
	failed, left := p.recovery()
	if left == 0 {
		return
	}
	ui.Flow().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(12).Items(ui.Center).Background(danger.WithAlpha(0.1)).Children(func() {
		ui.Icon(lucide.CircleAlert).Size(16, 16).Color(danger)
		ui.Text(trf("Statement #%d failed; %d statements were not run.", failed+1, left)).FontSize(12).Color(danger).Grow(1)
		ui.Row().Gap(4).Shrink(0).Children(func() {
			choice := func(label string, icon gfx.Icon) ui.Box {
				return resultButton(label, icon, ink).Height(24).PadX(8)
			}
			if choice("Stop", lucide.CircleStop).Clicked() {
				p.stopped = true
				ui.Canvas().RequestFrame()
			}
			if choice("Retry", lucide.RotateCcw).Clicked() {
				ui.After(func() { p.resume(failed, false) })
			}
			if choice("Skip and continue", lucide.SkipForward).Clicked() {
				ui.After(func() { p.resume(failed+1, false) })
			}
			if choice("Skip all errors", lucide.ListX).Tooltip(tr("Continue and automatically skip later errors in this batch")).Clicked() {
				ui.After(func() { p.resume(failed+1, true) })
			}
		})
	})
	rule()
}
