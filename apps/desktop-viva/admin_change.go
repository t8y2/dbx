package main

import (
	"errors"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The part of the application a change comes from, as the question about a production
// database names it.
const (
	fromObjectBrowser = "Object browser"
	fromSidebar       = "Object tree"
	fromExtensions    = "Extension manager"
	fromSource        = "Object source editor"
	fromAdmin         = "Database administration"
	fromEvents        = "MySQL Event"
)

// changes is what asks before a statement of a menu or a form changes a database, and
// runs it.
type changes struct {
	question changeQuestion
	gate     safetyGate
}

// changeQuestion asks before statements that take something away, and shows them.
type changeQuestion struct {
	open           bool
	at             target
	source         string
	title, message string
	warning        string // set off from the message
	action         string // the button that agrees, "Execute" when empty
	subject        string // what it is about, for the history

	// write returns the statements. It runs in the background, again after options changed.
	write func() ([]string, error)
	// options declares what the user can choose and reports a change. It may be nil.
	options   func() bool
	keepGoing bool // after a statement that fails
	// execute runs statement i another way than runStatement, which records it. It may be nil.
	execute func(i int) error
	done    func(outcome []error)

	// typed is what the user has to type to agree, or "". counted says what the statements do.
	typed   string
	counted func(statements int) string

	entered    string
	written    int // tells the reply of the last write from one it replaced
	statements []string
	failure    string
	preview    sqlPreview
}

// ask opens the question. It can be agreed to once its statements are there.
func (c *changes) ask(w *workspace, question changeQuestion) {
	question.open, question.written = true, c.question.written
	c.question = question
	c.question.rewrite(w)
}

func (q *changeQuestion) rewrite(w *workspace) {
	q.written++
	q.statements, q.failure = nil, ""
	write, written := q.write, q.written
	w.background.run(func() func() {
		statements, err := write()
		return func() {
			if q.written != written {
				return
			}
			if err != nil {
				q.failure = err.Error()
				return
			}
			q.statements = statements
			if q.counted != nil {
				q.message = q.counted(len(statements))
			}
			q.preview.show(dialectFor(w.databaseType(q.at)), strings.Join(statements, "\n"))
		}
	})
}

func (w *workspace) databaseType(at target) string {
	if connection := w.connection(at.ConnectionID); connection != nil {
		return connection.DatabaseType
	}
	return ""
}

func (c *changes) declare(w *workspace) {
	c.gate.declare()
	q := &c.question
	if !q.open {
		return
	}
	action := q.action
	if action == "" {
		action = "Execute"
	}
	cancelID := dialogPart("change", "cancel")
	cancel, agreed, rewrite := false, false, false
	dismissed, closed := dialog{title: tr(q.title), icon: &lucide.TriangleAlert, danger: true, width: 480, focus: cancelID}.declare(func() {
		ui.Column().FillWidth().PadY(16).Gap(12).Children(func() {
			ui.Wrap(tr(q.message)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			if q.warning != "" {
				ui.Wrap(q.warning).FontSize(12).LineHeight(16).Color(danger).FillWidth()
			}
			if q.options != nil {
				rewrite = q.options()
			}
			if q.typed != "" {
				label := trf("Type %s to confirm", q.typed)
				formLabel(label)
				ui.TextField(&q.entered, label, q.typed).FillWidth().Height(32)
			}
			if q.failure != "" {
				ui.Wrap(said(q.failure)).FontSize(12).Color(danger).FillWidth()
			}
			if len(q.statements) > 0 {
				q.preview.declare()
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		agreed = enabled(textButton(tr(action), dangerButton, nil), len(q.statements) > 0 && q.entered == q.typed).Clicked()
	})
	switch {
	case rewrite:
		q.rewrite(w) // at once: ui.After does not run for what was typed
	case agreed:
		q.open = false
		question := *q
		ui.After(func() { w.runChange(question) })
	case cancel || dismissed || closed:
		q.open = false
		q.written++
	}
}

// checkOption is a choice in a question, with what it means below it.
func checkOption(value *bool, label, hint string) (changed bool) {
	ui.Column().FillWidth().PadX(12).PadY(8).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		changed = ui.Checkbox(value, tr(label)).FontSize(14).Weight(gfx.WeightMedium).Gap(8).Changed()
		ui.Wrap(tr(hint)).FontSize(12).LineHeight(20).Color(mutedInk).PadLeft(22).MarginTop(2).FillWidth()
	})
	return changed
}

// runChange runs statements the user agreed to, one after the other, until one fails
// unless keepGoing. done gets the error or nil of each that was run. A production database
// and a connection that is read-only ask once more.
func (w *workspace) runChange(change changeQuestion) {
	w.guardChange(change.at, change.source, strings.Join(change.statements, "\n"), func() {
		w.background.run(func() func() {
			var outcome []error
			for i, sql := range change.statements {
				var err error
				if change.execute != nil {
					err = change.execute(i)
				} else {
					err = w.core.runStatement(change.at, sql, change.subject)
				}
				outcome = append(outcome, err)
				if err != nil && !change.keepGoing {
					break
				}
			}
			return func() {
				w.historyChanged()
				w.metadata.forget(change.at.ConnectionID)
				change.done(outcome)
			}
		})
	})
}

// guardChange calls proceed at once, or when the user agreed that sql writes to a
// production database or one that is read-only.
func (w *workspace) guardChange(at target, source, sql string, proceed func()) {
	gate := &w.changes.gate
	gate.ask(&queryTab{tabHead: tabHead{workspace: w}, at: at}, at, sql, proceed)
	gate.source, gate.confirmed = source, true
}

// runStatement runs one statement and records it in the history as being about subject. One
// without a subject is not recorded.
func (core *coreSession) runStatement(at target, sql, subject string) error {
	var reply struct {
		Statements []struct {
			Error string `json:"error"`
		} `json:"statements"`
	}
	var history *recording
	if subject != "" {
		history = &recording{subject}
	}
	err := core.call("query.run", struct {
		target
		SQL     string     `json:"sql"`
		History *recording `json:"history,omitempty"`
	}{at, sql, history}, &reply)
	for _, statement := range reply.Statements {
		if err == nil && statement.Error != "" {
			err = errors.New(errorMarker.ReplaceAllString(statement.Error, ""))
		}
	}
	return err
}

// toast tells that something was done.
func (w *workspace) toast(text string) { w.toaster.Show(tr(text), "", ui.ToastDefault) }

// reportOperation tells why a change failed.
func (w *workspace) reportOperation(err error) {
	w.toaster.Show(trf("Operation failed: %s", said(err.Error())), "", ui.ToastError)
}

// changed is what follows statements that all have to run: a word about it and then, or
// why one of them failed.
func (w *workspace) changed(message string, then func()) func(outcome []error) {
	return func(outcome []error) {
		if err := outcome[len(outcome)-1]; err != nil {
			w.reportOperation(err)
			return
		}
		w.toast(tr(message))
		then()
	}
}
