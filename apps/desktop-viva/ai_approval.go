package main

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// aiApproval is a question of the core before a tool of a plugin runs that may change
// something. Without an answer the core takes it as denied.
type aiApproval struct {
	ID         string `json:"approval_id"`
	Plugin     string `json:"plugin_name"`
	Tool       string `json:"plugin_tool"`
	Connection string `json:"connection_name"`
	Seconds    int    `json:"timeout_secs"`

	args    string
	command string // what it runs, if that is what the tool does
	until   time.Time
	sent    bool   // the answer is on its way
	outcome string // how it ended, as the core calls it
}

var approvalOutcomes = map[string]string{
	"approved": "Approved", "denied": "Denied", "timed_out": "Not answered in time; the call did not run", "cancelled": "Cancelled",
}

func newApproval(asked aiApproval, given json.RawMessage, now time.Time) *aiApproval {
	var args struct {
		Command any `json:"command"`
	}
	_ = json.Unmarshal(given, &args) // arguments of another form have no command
	if command, ok := args.Command.(string); ok && strings.TrimSpace(command) != "" {
		asked.command = command
	}
	asked.args = readableJSON(given)
	asked.until = now.Add(time.Duration(asked.Seconds) * time.Second)
	return &asked
}

func (a *aiApproval) waits() bool { return a != nil && a.outcome == "" }

// step is that of a tool call, which begins here when the model's side has not said so yet.
func (m *aiMessage) step(id, tool string, now time.Time) *aiStep {
	for _, step := range m.steps {
		if step.id == id && !step.done {
			return step
		}
	}
	step := &aiStep{id: id, tool: tool, started: now}
	m.steps = append(m.steps, step)
	return step
}

// asks reports whether a reply waits for the user to allow a tool.
func (m *aiMessage) asks() bool {
	for _, step := range m.steps {
		if step.approval.waits() {
			return true
		}
	}
	return false
}

// answerTool sends the user's answer.
func (w *workspace) answerTool(session string, a *aiApproval, allowed bool) {
	a.sent = true
	w.background.run(func() func() {
		var waiting bool
		err := w.core.call("ai.answerTool", map[string]any{"session": session, "approval": a.ID, "allowed": allowed}, &waiting)
		return func() {
			if err != nil {
				a.sent = false
				w.toaster.Show(trf("Could not send your answer: %s", err.Error()), "", ui.ToastError)
			} else if !waiting && a.waits() {
				a.outcome = "timed_out"
			}
		}
	})
}

// declare asks about the call, or says what came of it. session is that of the reply.
func (a *aiApproval) declare(w *workspace, session string) {
	ui.Column().FillWidth().PadSides(6, 8, 8, 8).Gap(6).Children(func() {
		ui.Row().FillWidth().Gap(6).Items(ui.Start).Children(func() {
			ui.Icon(lucide.ShieldAlert).Size(12, 12).Shrink(0).MarginTop(2).Color(warning)
			ui.Wrap(trf("%s wants to run %s on %s. Review the arguments below.", a.Plugin, a.Tool, a.Connection)).FontSize(11).LineHeight(16).Color(ink).Basis(0).Grow(1)
		})
		if a.command != "" {
			codeBox(a.command)
			ui.Text(tr("All arguments")).FontSize(10).Color(mutedInk)
		}
		codeBox(a.args)
		if !a.waits() {
			ui.Text(tr(approvalOutcomes[a.outcome])).FontSize(10).Color(mutedInk)
			return
		}
		ui.Flow().FillWidth().Gap(6).Children(func() {
			icon := &lucide.Check
			if a.sent {
				icon = nil
			}
			if enabled(messageButton("Allow once", primaryButton, icon), !a.sent).Clicked() {
				w.answerTool(session, a, true)
			}
			if enabled(messageButton("Deny", outlineButton, &lucide.X), !a.sent).Clicked() {
				w.answerTool(session, a, false)
			}
		})
		ui.Wrap(trf("Denied automatically at %s if unanswered", a.until.Format("15:04:05"))).FontSize(10).LineHeight(14).Color(mutedInk).FillWidth()
	})
}

// codeBox shows a text of a tool, which scrolls when it is long.
func codeBox(text string) {
	ui.Scroll().FillWidth().MaxHeight(160).Radius(4).Background(paper).Children(func() {
		ui.Wrap(text).FontSize(10).Mono().LineHeight(15).Color(ink).FillWidth().Pad(6)
	})
}
