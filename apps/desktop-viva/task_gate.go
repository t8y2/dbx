package main

import (
	"strings"
	"time"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// writeGate asks before an operation that writes without SQL of the user, such as an
// import: to unlock a read-only connection, and to agree to a production database.
type writeGate struct {
	shown      safetyQuestion
	at         target
	source     string // what wants to write
	production bool   // is still to be asked about
	lines      string // about what will happen in production
	unlock     int    // for how many seconds
	busy       bool
	instead    func() // asks in place of the question about production where the database is none
	proceed    func()
}

// ask calls proceed once the user has agreed to what there is to agree to before source
// writes to a database. What is about to happen there stands in the question about
// production; without it that question is not asked, as the web client does not for
// imports.
func (g *writeGate) ask(w *workspace, at target, source, about string, proceed func()) {
	g.askOr(w, at, source, about, proceed, proceed)
}

// askOr is ask for an operation that is asked about in any case: instead asks where the
// database is not for production, and has to call proceed itself.
func (g *writeGate) askOr(w *workspace, at target, source, about string, instead, proceed func()) {
	*g = writeGate{at: at, source: source, lines: about, unlock: 60, instead: instead, proceed: proceed}
	w.background.run(func() func() {
		var questions runQuestions
		err := w.core.call("editor.writeQuestions", at, &questions)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			g.production = questions.Production && about != ""
			if questions.ReadOnly {
				g.shown = unlockQuestion
				return
			}
			g.next()
		}
	})
}

func (g *writeGate) next() {
	if g.production {
		g.production, g.shown = false, productionQuestion
		return
	}
	g.shown = noQuestion
	g.instead()
}

func (g *writeGate) agree(w *workspace) {
	if g.shown == productionQuestion {
		g.shown = noQuestion
		g.proceed()
		return
	}
	g.busy = true
	id, seconds := g.at.ConnectionID, g.unlock
	w.background.run(func() func() {
		err := w.core.unlockWrites(id, seconds)
		return func() {
			if g.busy = false; err != nil {
				w.report(err)
				return
			}
			w.unlocks.note(id, time.Duration(seconds)*time.Second)
			g.next()
		}
	})
}

func (g *writeGate) declare(w *workspace) {
	if g.shown == noQuestion {
		return
	}
	name := "-"
	if c := w.connection(g.at.ConnectionID); c != nil {
		name = c.Name
	}
	title, action := "Unlock writes", trIn("readOnlyUnlock.confirmAction", "Unlock writes")
	message := "This connection is read-only. Writes stay blocked unless you unlock them for a short window. The saved read-only setting will not be turned off."
	details := trf("Connection: %s\nSource: %s\nWrites will be allowed for the selected duration, then read-only resumes automatically.", name, tr(g.source))
	if g.shown == productionQuestion {
		title, action = "Confirm production write", "Execute in production"
		message = "This operation changes a production database and requires explicit confirmation."
		details = trf("Connection: %s\nDatabase: %s\nSource: %s", name, g.at.Database, tr(g.source))
	}
	cancelID := dialogPart("write question", "cancel")
	agreed, cancelled := false, false
	dismissed, closed := dialog{title: tr(title), icon: &lucide.TriangleAlert, danger: true, width: 480, focus: cancelID}.declare(func() {
		ui.Column().FillWidth().PadY(16).Gap(12).Children(func() {
			ui.Wrap(tr(message)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			ui.Wrap(details).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
			if g.shown == unlockQuestion {
				declareUnlockDuration(&g.unlock)
				return
			}
			ui.Scroll().FillWidth().MaxHeight(160).Pad(12).Radius(4).Background(muted).Children(func() {
				ui.Wrap(strings.TrimSpace(g.lines)).FontSize(12).LineHeight(16).Mono().Color(ink).FillWidth()
			})
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		agreed = enabled(textButton(tr(action), dangerButton, nil), !g.busy).Clicked()
	})
	switch {
	case agreed:
		g.agree(w)
	case (cancelled || dismissed || closed) && !g.busy:
		g.shown = noQuestion
	}
}
