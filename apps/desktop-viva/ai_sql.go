package main

import (
	"strings"

	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The tab that gets the SQL of the assistant: aiSqlTargetTab.ts.
const (
	currentTab = "current"
	firstTab   = "first"
	anotherTab = "new"
)

// queryTabFor is the tab for SQL of the assistant. A new one is not brought to the front.
func (w *workspace) queryTabFor(at target) *queryTab {
	fits := func(tab *queryTab) bool {
		return tab != nil && tab.kind() == queryKind && tab.source == nil && tab.documents == nil && tab.at == at
	}
	if prefs.AssistantTab == currentTab && fits(w.tab()) {
		return w.tab()
	}
	if prefs.AssistantTab != anotherTab {
		for _, tab := range w.queryTabs() {
			if fits(tab) {
				return tab
			}
		}
	}
	tab := w.newTab("", at, "")
	w.addTab(len(w.tabs), tab)
	numberTabs(w.tabs)
	return tab
}

// takeBlock adds sql to the end of the script, unless it has it already between blank
// lines, and returns where it begins: aiSqlAppend.ts.
func (e *sqlEditor) takeBlock(sql string) int {
	text := e.text()
	for from := 0; sql != ""; {
		found := strings.Index(text[from:], sql)
		if found < 0 {
			break
		}
		at := from + found
		before, after := strings.ReplaceAll(text[:at], "\r", ""), strings.ReplaceAll(text[at+len(sql):], "\r", "")
		if (before == "" || strings.HasSuffix(before, "\n\n")) && (after == "" || strings.HasPrefix(after, "\n\n")) {
			return at
		}
		from = at + 1
	}
	gap := "\n\n"
	switch {
	case text == "" || strings.HasSuffix(text, "\n\n"):
		gap = ""
	case strings.HasSuffix(text, "\n"):
		gap = "\n"
	}
	e.replace(textedit.Span{Start: len(text), End: len(text)}, gap+sql)
	return len(text) + len(gap)
}

// blockRun is what came of the code of a reply that the user put to use.
type blockRun struct {
	tab    *queryTab // where it runs, until that has ended
	before int       // the runs of the tab before this one
	text   string
	failed bool
}

// applyBlock puts the SQL of a reply into an editor.
func (w *workspace) applyBlock(block *blockRun, sql string) {
	w.queryTabFor(w.chat().at).editor.takeBlock(sql)
	*block = blockRun{text: tr("Applied to editor")}
}

// runBlock runs the SQL of a reply as if the user had typed it, with the same questions.
// kept says that it goes into the editor as well.
func (w *workspace) runBlock(block *blockRun, sql string, kept bool) {
	tab := w.queryTabFor(w.chat().at)
	if tab.busy || tab.editor.parameters.asking || tab.editor.safety.asking {
		*block = blockRun{text: tr("This editor tab is still processing the previous request. Try again in a moment."), failed: true}
		return
	}
	*block = blockRun{tab: tab, before: tab.runs}
	// The questions and the result are shown there.
	w.activate(tab)
	if kept {
		start := tab.editor.takeBlock(sql)
		tab.editor.run(sql, start)
	} else {
		tab.editor.runIn(sql, sql, 0)
	}
}

// follow looks how far the run is.
func (b *blockRun) follow() {
	tab := b.tab
	switch {
	case tab == nil:
	case tab.runs > b.before+1:
		b.tab = nil // the tab went on to something else before the end was seen
	case tab.runs == b.before:
		if editor := &tab.editor; !editor.parameters.asking && !editor.safety.asking {
			*b = blockRun{} // the user did not agree
		}
	case !tab.busy:
		*b = tab.results.summary()
	}
}

// summary says in a line how the last run ended.
func (p *resultPane) summary() blockRun {
	if p.err != "" {
		return blockRun{text: p.err, failed: true}
	}
	affected, rows := uint64(0), 0
	for _, result := range p.results {
		if result.Error != "" {
			return blockRun{text: result.Error, failed: true}
		}
		affected += result.result.AffectedRows
		rows = len(result.result.Rows)
	}
	switch {
	case affected > 0:
		return blockRun{text: trf("%d rows affected", affected)}
	case rows > 0:
		return blockRun{text: trf("%d rows returned", rows)}
	}
	return blockRun{text: tr("Execution finished")}
}

func (b *blockRun) declare() {
	b.follow()
	if b.tab == nil && b.text == "" {
		return
	}
	rule()
	ui.Row().FillWidth().PadX(12).PadY(6).Gap(6).Children(func() {
		text, color := b.text, mutedInk
		switch {
		case b.tab != nil:
			text = tr("Executing…")
			ui.Spinner().Size(12, 12)
		case b.failed:
			color = danger
			ui.Icon(lucide.CircleSlash).Size(12, 12).Shrink(0).Color(danger)
		default:
			ui.Icon(lucide.Check).Size(12, 12).Shrink(0).Color(succeededFill)
		}
		ui.Wrap(text).FontSize(10).LineHeight(14).Color(color).Basis(0).Grow(1)
	})
}

// aiProposal is what a reply ends with asking for: to run SQL, or only to go on.
type aiProposal struct {
	SQL string `json:"sql"`
}

// weigh finds out whether the last reply asks the user for something.
func (w *workspace) weigh(c *aiChat) {
	if len(c.messages) == 0 {
		return
	}
	message := c.messages[len(c.messages)-1]
	if message.user || message.failed || message.text == "" {
		return
	}
	reply := struct {
		Content string `json:"content"`
		Kind    string `json:"kind,omitempty"`
	}{message.text, message.kind}
	w.background.run(func() func() {
		var found *aiProposal
		err := w.core.call("ai.proposal", reply, &found)
		return func() {
			if err == nil {
				message.proposal = found
			}
		}
	})
}

// declareProposal lets the user answer the last reply with a button.
func (w *workspace) declareProposal(message *aiMessage) {
	c := w.chat()
	if message.proposal == nil || c.run != nil || message != c.messages[len(c.messages)-1] {
		return
	}
	yes, no := "Yes, proceed", "No thanks"
	if message.proposal.SQL != "" {
		yes, no = "Confirm execution", trIn("ai.writeSqlConfirmNo", "Cancel")
	}
	ui.Row().Gap(8).MarginTop(8).Children(func() {
		if proposalButton(tr(yes), primaryButton, lucide.Check).Clicked() {
			ui.After(func() { w.agree(message) })
		}
		if proposalButton(tr(no), outlineButton, lucide.X).Clicked() {
			ui.After(func() { w.decline(message) })
		}
	})
}

func proposalButton(label string, kind buttonKind, icon gfx.Icon) ui.Box {
	return textButton(label, kind, &icon).Height(28).FontSize(11)
}

func (w *workspace) decline(message *aiMessage) {
	text := "Do not execute the action mentioned above; continue the current conversation."
	if message.proposal.SQL != "" {
		text = "Do not execute the SQL shown above. Continue the conversation."
	}
	w.sendToAI(w.chat(), aiRequest{text: tr(text), at: message.at})
}

// agree lets the assistant do what it proposed. That it wants to change something is a
// question the user has just answered, with the statement in front of them; what else there
// is to say about typed SQL is said here too. The core runs that statement and no other.
func (w *workspace) agree(message *aiMessage) {
	sql, at := message.proposal.SQL, message.at
	if sql == "" {
		w.sendToAI(w.chat(), aiRequest{text: tr("Execute the action you just proposed above; do not ask for confirmation again."), at: at})
		return
	}
	c := w.chat()
	w.background.run(func() func() {
		questions, err := w.core.questions(at, sql, false)
		return func() {
			if c.run != nil || len(c.messages) == 0 || c.messages[len(c.messages)-1] != message {
				return
			}
			switch {
			case err != nil:
				w.report(err)
			case questions.Production:
				w.queryTabFor(at).editor.takeBlock(sql)
				w.toast("Production SQL was added to the editor. Review it and run it manually to confirm.")
			case questions.ReadOnly:
				w.toast("This connection is read-only. Writes stay blocked unless you unlock them for a short window. The saved read-only setting will not be turned off.")
			case len(questions.Blocked) > 0:
				gate := &w.changes.gate
				*gate = safetyGate{asking: true, tab: &queryTab{tabHead: tabHead{workspace: w}, at: at}, at: at, sql: sql, questions: questions}
				gate.preview.show(dialectFor(w.databaseType(at)), sql)
				gate.next()
			default:
				request := aiRequest{text: tr("Execute the exact SQL shown above once. Do not ask for confirmation again."), at: at}
				if c.mode == agentMode {
					request.confirmed = sql
				}
				w.sendToAI(c, request)
			}
		}
	})
}
