package main

import (
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// runQuestions is what the user has to be asked before SQL runs; see safety.rs.
type runQuestions struct {
	Blocked    []string `json:"blocked"`
	ReadOnly   bool     `json:"readOnly"`
	Production bool     `json:"production"`
	Dangerous  bool     `json:"dangerous"`
}

// questions asks about SQL; again is for SQL that ran before.
func (core *coreSession) questions(at target, sql string, again bool) (runQuestions, error) {
	var questions runQuestions
	err := core.call("editor.questions", struct {
		target
		SQL   string `json:"sql"`
		Again bool   `json:"again"`
	}{at, sql, again}, &questions)
	return questions, err
}

func (core *coreSession) unlockWrites(connectionID string, seconds int) error {
	return core.call("editor.unlockWrites", struct {
		ConnectionID string `json:"connectionId"`
		Seconds      int    `json:"seconds"`
	}{connectionID, seconds}, new(int))
}

type safetyQuestion uint8

const (
	noQuestion safetyQuestion = iota
	blockedQuestion
	unlockQuestion
	productionQuestion
	dangerQuestion
)

// safetyGate asks about SQL that writes before it runs. It is asking from the moment
// SQL is to be run until the user has answered.
type safetyGate struct {
	asking    bool
	tab       *queryTab
	at        target // where the answers are for
	sql       string
	again     bool   // it ran before
	source    string // where the SQL is from, in words
	confirmed bool   // the user has agreed to these statements in a dialog of their own
	questions runQuestions
	shown     safetyQuestion
	focus     bool // the next paint gives the answer the keyboard, also after another question
	proceed   func()
	cancelled func() // after the user did not agree; it may be nil

	preview   sqlPreview
	unlock    int  // for how many seconds
	quiet     bool // not to be asked about dangerous SQL again
	unlocking bool
}

// ask calls proceed once the user has agreed to everything there is to agree to before
// sql runs on at. Whatever runs a statement of the user goes through here, or through
// askAgain.
func (g *safetyGate) ask(tab *queryTab, at target, sql string, proceed func()) {
	g.begin(tab, at, sql, false, proceed)
}

// askAgain is ask for SQL that ran before. The user did not write it for this, so it asks
// about every write, also one the editor runs without a question.
func (g *safetyGate) askAgain(tab *queryTab, at target, sql string, proceed func()) {
	g.begin(tab, at, sql, true, proceed)
}

func (g *safetyGate) begin(tab *queryTab, at target, sql string, again bool, proceed func()) {
	*g = safetyGate{asking: true, tab: tab, at: at, sql: sql, again: again, source: "SQL editor", proceed: proceed}
	if tab.table != nil {
		g.source = "Structure editor"
	}
	w := tab.workspace
	w.background.run(func() func() {
		questions, err := w.core.questions(at, sql, again)
		return func() {
			switch {
			case err != nil:
				g.asking = false
				w.report(err)
			default:
				g.questions = questions
				g.preview.show(languageOf(sql, tab.databaseType()), sql)
				g.next()
			}
		}
	})
}

// next shows the first question that is open, or goes ahead when there is none.
func (g *safetyGate) next() {
	g.shown, g.focus, g.unlock, g.quiet = noQuestion, true, 60, false
	switch q := &g.questions; {
	case len(q.Blocked) > 0 && !g.confirmed:
		g.shown = blockedQuestion
	case q.ReadOnly:
		g.shown = unlockQuestion
	case q.Production:
		g.shown = productionQuestion
	case q.Dangerous && !g.confirmed:
		g.shown = dangerQuestion
	default:
		g.asking = false
		g.tab.editor.focus = !g.again || g.tab.editor.focus
		g.proceed()
	}
}

// agree takes the answer to the question that is shown.
func (g *safetyGate) agree() {
	w := g.tab.workspace
	switch g.shown {
	case unlockQuestion:
		g.unlocking = true
		id, seconds := g.at.ConnectionID, g.unlock
		w.background.run(func() func() {
			err := w.core.unlockWrites(id, seconds)
			return func() {
				g.unlocking = false
				if err != nil {
					w.report(err)
					return
				}
				w.unlocks.note(id, time.Duration(seconds)*time.Second)
				g.questions.ReadOnly = false
				g.next()
			}
		})
		return
	case dangerQuestion:
		if g.quiet {
			w.keepPreferences(func(p *preferences) { p.ConfirmDangerous = false })
		}
	}
	// A question about production covers what is only dangerous.
	g.questions = runQuestions{}
	g.next()
}

func (g *safetyGate) declare() {
	if g.shown == noQuestion {
		return
	}
	name := "-"
	if connection := g.tab.workspace.connection(g.at.ConnectionID); connection != nil {
		name = connection.Name
	}
	title, message, details, action := "Dangerous Operation", "This SQL statement may modify or delete data irreversibly. Are you sure you want to execute it?", "", "Execute"
	switch g.shown {
	case blockedQuestion:
		title, action = "Interactive DDL execution blocked", ""
		message = trf("“Block interactive DDL execution (mistake guard)” is enabled and blocked the %s statement. To proceed, disable this guardrail in Settings → Editor.", strings.Join(g.questions.Blocked, ", "))
		details = blockDDLScope
	case unlockQuestion:
		title, action = "Unlock writes", trIn("readOnlyUnlock.confirmAction", "Unlock writes")
		message = "This connection is read-only. Writes stay blocked unless you unlock them for a short window. The saved read-only setting will not be turned off."
		details = trf("Connection: %s\nSource: %s\nWrites will be allowed for the selected duration, then read-only resumes automatically.", name, tr(g.source))
	case productionQuestion:
		title, action = "Confirm production write", "Execute in production"
		message = "This operation changes a production database and requires explicit confirmation."
		database := g.at.Database
		if database == "" {
			database = "-"
		}
		details = trf("Connection: %s\nDatabase: %s\nSource: %s", name, database, tr(g.source))
	}
	redis := g.tab.speaksRedis()
	if redis && g.shown == dangerQuestion {
		message = redisCommandMessage
	}
	cancelID, agreeID := dialogPart(title, "cancel"), dialogPart(title, "agree")
	question := dialog{title: tr(title), icon: &lucide.TriangleAlert, danger: true, width: 480, focus: agreeID, stays: g.shown == dangerQuestion}
	if action == "" || g.confirmed {
		question.focus = cancelID
	}
	agreed, cancelled, settings := false, false, false
	dismissed, closed := question.declare(func() {
		ui.Column().FillWidth().PadY(16).Gap(12).Children(func() {
			ui.Wrap(tr(message)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			if details != "" {
				ui.Wrap(tr(details)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
			}
			if g.shown == unlockQuestion {
				declareUnlockDuration(&g.unlock)
			}
			g.preview.declare()
			if g.shown == dangerQuestion && !redis { // the shield of its toolbar stands for this
				ui.Row().FillWidth().MinHeight(38).PadX(12).PadY(8).Gap(16).Items(ui.Center).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
					const label = "Do not ask again for dangerous SQL (all connections)"
					ui.Wrap(tr(label)).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Basis(0).Grow(1)
					ui.Switch(&g.quiet, "").Label(tr(label)).Size(32, 18)
				})
			}
		})
	}, func() {
		ui.Spacer()
		if action == "" {
			settings = textButton(tr("Open Editor Settings"), outlineButton, nil).Clicked()
			cancelled = settings || textButton(tr("Close"), primaryButton, nil).Hit(cancelID, tr("Close")).Clicked()
			return
		}
		cancelled = textButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		agreed = enabled(textButton(tr(action), dangerButton, nil).Hit(agreeID, tr(action)), !g.unlocking).Clicked()
	})
	if g.focus {
		g.focus = false
		ui.Canvas().RequestFocus(question.focus)
	}
	switch {
	case agreed:
		g.agree()
	case (cancelled || dismissed || closed) && !g.unlocking:
		g.asking, g.shown = false, noQuestion
		if g.cancelled != nil {
			ui.After(g.cancelled)
		}
		if settings {
			w := g.tab.workspace
			w.settings.section = editorSettings
			ui.After(w.openSettings)
		} else {
			g.tab.editor.focus = !g.again || g.tab.editor.focus
		}
	}
}

// declareUnlockDuration asks for how many seconds writes are to be allowed.
func declareUnlockDuration(seconds *int) {
	ui.Column().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Start).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		ui.Text(tr("Allow writes for")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		ui.Radio(seconds, 60, tr("1 minute")).FontSize(14).Height(20)
		ui.Radio(seconds, 300, tr("5 minutes")).FontSize(14).Height(20)
	})
}

// sqlPreview shows SQL that is about to run, in the colors of the editor.
type sqlPreview struct {
	view      *codeeditor.Editor
	highlight highlighter
	style     components.CodeEditorStyle
	copied    bool
}

func (p *sqlPreview) show(d *dialect, sql string) {
	*p = sqlPreview{}
	p.highlight.update(d, sql)
	p.view = codeeditor.New(textedit.NewEditor(sql))
	p.view.Document.SetSelection(textedit.Range{})
	p.view.Snapshot = components.CodeEditorSnapshot{
		Style: &p.style, Gutter: &components.CodeEditorGutter{}, FontSize: 12, ReadOnly: true, Wrap: true,
		HighlightLine: p.highlight.line, ScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown,
	}
}

const (
	previewLineHeight = 16
	previewColumns    = 55 // that fit in the dialog
)

// declare shows the SQL under buttons to copy and to wrap it.
func (p *sqlPreview) declare() {
	ui.Column().FillWidth().Gap(4).Children(func() {
		ui.Row().FillWidth().Gap(2).Children(func() {
			ui.Spacer()
			copying := toolButton{icon: &lucide.Copy, label: "Copy full text", tip: tr("Copy full text"), color: mutedInk, hover: muted}
			if p.copied {
				copying.icon, copying.color = &lucide.Check, succeededFill
			}
			if copying.clicked() {
				p.copied = app.SetClipboardText(p.view.Document.String()) == nil
			}
			wrapping := toolButton{icon: &EditorWrapText, label: "Toggle word wrap", tip: tr("Toggle word wrap"), color: mutedInk, hover: muted}
			if p.view.Snapshot.Wrap {
				wrapping.color, wrapping.background = ink, accent
			}
			if wrapping.clicked() {
				p.view.Snapshot.Wrap = !p.view.Snapshot.Wrap
			}
		})
		p.declareText(p.view.Snapshot.Wrap, 160)
	})
}

// declareText shows the SQL alone, scrolled when it is higher than most.
func (p *sqlPreview) declareText(wrap bool, most float32) {
	rows := 0
	for line := range strings.SplitSeq(p.view.Document.String(), "\n") {
		if rows++; wrap {
			rows += max(textCells(line)-1, 0) / previewColumns
		}
		if float32(rows)*previewLineHeight > most {
			break
		}
	}
	p.declareBox(wrap, min(float32(rows)*previewLineHeight+24, most))
}

func (p *sqlPreview) declareBox(wrap bool, height float32) {
	p.view.Snapshot.Wrap = wrap
	p.style = codeStyle
	p.style.ScrollPastEnd, p.style.GutterBorder, p.style.CurrentLine, p.style.TextInset = false, ui.Color{}, ui.Color{}, 0
	p.style.LineHeight, p.style.Background = previewLineHeight, muted
	ui.Column().FillWidth().Height(height).Pad(12).Radius(4).Background(muted).Children(func() {
		codeeditor.View("SQL", p.view).Fill()
	})
}
