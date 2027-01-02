package main

// What the MCP bridge asks of the window: tabs and results an MCP client wants to show,
// and the confirmation of high-risk calls (McpSqlApprovalDialog.vue).

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// approvalWindow is how long the bridge waits for an answer.
const approvalWindow = 90 * time.Second

// consentLife is how long a tool the user chose to remember is allowed without asking.
const consentLife = 24 * time.Hour

const consentFile = "mcp-tool-consents.json"

type mcpEvent struct {
	Event   string          `json:"event"`
	Payload json.RawMessage `json:"payload"`
}

// mcpQuestion is a call that waits for the user: a statement, or a tool.
type mcpQuestion struct {
	ID             string `json:"id"`
	ConnectionName string `json:"connection_name"`
	Database       string `json:"database"`
	SQL            string `json:"sql"`
	// AllowTimed lets the answer to a statement count for an hour or a day.
	AllowTimed *bool  `json:"allow_timed"`
	Kind       string `json:"kind"`
	Tool       string `json:"tool"`
	Plugin     string `json:"plugin"`
	Detail     string `json:"detail"`

	statement bool
	deadline  time.Time
}

// mcpTarget is what the events about a tab carry.
type mcpTarget struct {
	ConnectionID string `json:"connection_id"`
	Database     string `json:"database"`
	Schema       string `json:"schema"`
	Table        string `json:"table"`
	SQL          string `json:"sql"`
	// ChangesObjects says the SQL may have changed what the sidebar lists.
	ChangesObjects bool           `json:"changesObjects"`
	Statements     []statementRun `json:"statements"`
}

type mcpAsking struct {
	dir       string        // of the client, where the remembered tools are
	questions []mcpQuestion // the first is on screen
	selection ui.TextSelectionState
	remember  bool
	// tick paints the countdown while a question waits.
	tick *time.Timer
}

// mcpEvent follows what the bridge said, on the UI thread.
func (w *workspace) mcpEvent(event mcpEvent) {
	switch event.Event {
	case "mcp-sql-approval", "mcp-tool-approval":
		var question mcpQuestion
		if err := json.Unmarshal(event.Payload, &question); err != nil {
			w.report(err)
			return
		}
		question.statement = event.Event == "mcp-sql-approval"
		w.askMCP(question)
	case "mcp-reload-connections":
		var reloaded struct {
			Connections []connection `json:"connections"`
			Removed     []string     `json:"removed"`
			Error       string       `json:"error"`
		}
		if err := json.Unmarshal(event.Payload, &reloaded); err != nil || reloaded.Error != "" {
			w.toaster.Show(reloaded.Error, "", ui.ToastError)
			return
		}
		for _, id := range reloaded.Removed {
			w.forgetConnection(id)
		}
		for _, c := range reloaded.Connections {
			w.putConnection(c)
		}
		w.report(w.loadGroups())
	case "mcp-open-table", "mcp-execute-query", "mcp-metadata-changed":
		var shown mcpTarget
		if err := json.Unmarshal(event.Payload, &shown); err != nil {
			w.report(err)
			return
		}
		if w.connection(shown.ConnectionID) == nil {
			return
		}
		at := target{ConnectionID: shown.ConnectionID, Database: shown.Database, Schema: shown.Schema}
		switch event.Event {
		case "mcp-open-table":
			w.openForMCP(at, shown.Table)
			w.comeForward()
		case "mcp-execute-query":
			w.showForMCP(at, shown.SQL, shown.Statements)
			w.comeForward()
		}
		if shown.ChangesObjects {
			w.metadata.forget(at.ConnectionID)
			w.sidebar.reread(at.ConnectionID)
			w.tablesChanged(at)
		}
	}
}

func (w *workspace) comeForward() {
	if w.native != nil {
		w.native.Show()
	}
}

// openForMCP opens what dbx_open_table names, as the sidebar would.
func (w *workspace) openForMCP(at target, table string) {
	object := objectRequest{target: at, Name: table, Kind: tableKind, TableType: "TABLE"}
	switch w.databaseType(at) {
	case "redis":
		w.openRedis(at)
	case "mongodb":
		object.Kind = collectionKind
		w.openDocuments(object, false)
	case "qdrant", "milvus", "weaviate", "chromadb":
		object.Kind, object.TableType = collectionKind, "VECTORS"
		w.openVectors(object)
	default:
		w.openTable(object, "")
	}
}

// showForMCP opens a tab with a statement dbx_execute_and_show ran and what it gave. The
// statement has run: nothing here runs it again.
func (w *workspace) showForMCP(at target, sql string, statements []statementRun) {
	for i := range statements {
		if err := statements[i].read(); err != nil {
			w.report(err)
			return
		}
	}
	tab := w.openQuery("", at, sql)
	tab.output = true
	if len(statements) > 0 {
		tab.results.show(at, sql, queryPageReply{Statements: statements})
	}
}

// askMCP queues a question. A tool the user chose to remember is allowed at once.
func (w *workspace) askMCP(question mcpQuestion) {
	if !question.statement && w.consented(question.Tool) {
		w.answerMCP(question.ID, "once")
		return
	}
	question.deadline = time.Now().Add(approvalWindow)
	w.mcp.questions = append(w.mcp.questions, question)
	w.comeForward()
	if w.native != nil {
		_ = w.native.RequestAttention() // where the desktop can
	}
}

func (w *workspace) answerMCP(id, decision string) {
	w.background.run(func() func() {
		err := w.core.call("mcp.answer", map[string]string{"id": id, "decision": decision}, new(any))
		// A question the bridge gave up on is not the user's problem.
		return func() {
			if err != nil && err.Error() != "MCP approval request expired." {
				w.report(err)
			}
		}
	})
}

// decideMCP answers the question on screen.
func (w *workspace) decideMCP(question mcpQuestion, decision string) {
	s := &w.mcp
	// A new list: the paint that is going on still draws the old one.
	s.questions = slices.Clone(s.questions[1:])
	if !question.statement && decision == "once" && s.remember {
		w.consent(question.Tool)
	}
	s.remember = false
	w.answerMCP(question.ID, decision)
}

// consents are the tools that are allowed until their time.
func (w *workspace) consents() map[string]time.Time {
	kept := map[string]time.Time{}
	data, err := os.ReadFile(filepath.Join(w.mcp.dir, consentFile))
	if err == nil {
		_ = json.Unmarshal(data, &kept) // what cannot be read allows nothing
	}
	return kept
}

func (w *workspace) consented(tool string) bool { return time.Now().Before(w.consents()[tool]) }

func (w *workspace) consent(tool string) {
	kept := w.consents()
	kept[tool] = time.Now().Add(consentLife)
	data, err := json.Marshal(kept)
	if err == nil {
		err = os.WriteFile(filepath.Join(w.mcp.dir, consentFile), data, 0o600)
	}
	w.report(err)
}

func (question *mcpQuestion) title() string {
	switch {
	case question.statement:
		return tr("MCP high-risk SQL approval")
	case question.Kind == "redis_command":
		return tr("Confirm dangerous Redis command")
	case question.Kind == "plugin_tool":
		name := question.Plugin
		if name == "" {
			name = question.Tool
		}
		return trf("Confirm high-risk %s tool", name)
	}
	return tr("Confirm high-risk tool call")
}

// declareApproval is the dialog of the first question that waits. Only a button, Escape
// or the close button answers it: a press beside it decides nothing.
func (w *workspace) declareApproval() {
	s := &w.mcp
	now := time.Now()
	if slices.ContainsFunc(s.questions, func(q mcpQuestion) bool { return !now.Before(q.deadline) }) {
		s.questions = slices.DeleteFunc(slices.Clone(s.questions), func(q mcpQuestion) bool { return !now.Before(q.deadline) })
		s.remember = false
	}
	if len(s.questions) == 0 {
		return
	}
	if s.tick == nil {
		s.tick = time.AfterFunc(time.Second/4, func() { w.background.post(func() { w.mcp.tick = nil }) })
	}
	question := s.questions[0]
	ui.Key(question.ID)
	left := int(math.Ceil(question.deadline.Sub(now).Seconds()))
	answer := ""
	dismissed, closed := dialog{
		name: "mcp approval", title: question.title(), icon: &lucide.ShieldAlert, width: 640, stays: true, foot: 98,
	}.declare(func() {
		ui.Column().FillWidth().Gap(12).PadY(2).Children(func() {
			if question.statement {
				ui.Wrap(trf("Connection: %s · Database: %s", question.ConnectionName, question.Database)).FontSize(14).LineHeight(20).Color(ink).FillWidth()
				mcpPayload(&s.selection, question.SQL)
				return
			}
			ui.Wrap(tr("An MCP client wants to run a high-risk operation. Allow it only if you expect this call.")).FontSize(14).LineHeight(20).Color(ink).FillWidth()
			fact := func(label, value string) {
				ui.Row().FillWidth().Gap(12).Children(func() {
					ui.Text(tr(label)).Width(96).Shrink(0).FontSize(12).Color(mutedInk)
					ui.Text(value).FontSize(12).Mono().Color(ink).Ellipsis().MinWidth(0)
				})
			}
			ui.Column().FillWidth().Gap(4).Children(func() {
				fact("Tool", question.Tool)
				if question.ConnectionName != "" {
					target := question.ConnectionName
					if question.Database != "" {
						target += " / " + question.Database
					}
					fact("Target", target)
				}
			})
			ui.Column().FillWidth().Gap(4).Children(func() {
				ui.Text(tr("Call payload")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
				mcpPayload(&s.selection, question.Detail)
			})
			ui.Checkbox(&s.remember, tr("Remember this tool and auto-approve its calls for 24 hours")).FontSize(12)
		})
	}, func() {
		ui.Column().FillWidth().Gap(10).Children(func() {
			tint := warning
			if left <= 10 {
				tint = danger
			}
			ui.Column().FillWidth().Gap(6).Children(func() {
				share := max(0, min(1, float32(question.deadline.Sub(now))/float32(approvalWindow)))
				ui.Slot().FillWidth().Height(4).Radius(2).Draw(func(d *ui.DrawContext) {
					d.Canvas.Rounded(d.Rect, 2, muted)
					bar := d.Rect
					bar.Width *= share
					d.Canvas.Rounded(bar, 2, tint)
				})
				note := mutedInk
				if left <= 10 {
					note = danger
				}
				ui.Row().FillWidth().Justify(ui.End).Children(func() {
					ui.Text(trf("Auto-deny in %ds", left)).FontSize(12).Color(note)
				})
			})
			button := func(label string, kind buttonKind, decision string) {
				if textButton(tr(label), kind, nil).Clicked() {
					answer = decision
				}
			}
			ui.Flow().FillWidth().Gap(8).Children(func() {
				button("Deny", outlineButton, "deny")
				if question.statement && (question.AllowTimed == nil || *question.AllowTimed) {
					button("This request only", outlineButton, "once")
					button("Allow on this database for 1 hour", outlineButton, "hour")
					button("Allow on this database for 1 day", dangerButton, "day")
				} else {
					button("This request only", dangerButton, "once")
				}
			})
		})
	})
	if dismissed || closed {
		answer = "deny"
	}
	if answer != "" {
		ui.After(func() {
			if len(s.questions) > 0 && s.questions[0].ID == question.ID {
				w.decideMCP(question, answer)
			}
		})
	}
}

// mcpPayload shows all of what would run: a part left out could change its meaning.
func mcpPayload(selection *ui.TextSelectionState, text string) {
	ui.Scroll().FillWidth().MaxHeight(256).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
		ui.TextSelectionArea(selection).FillWidth().Pad(12).Children(func() {
			ui.Wrap(text).FontSize(12).LineHeight(16).Mono().Color(ink).FillWidth()
		})
	})
}
