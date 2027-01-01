package main

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
)

// aiMode is how far the assistant goes: in agent mode it may run queries on its own.
type aiMode string

const (
	askMode   aiMode = "ask"
	agentMode aiMode = "agent"
)

func (m aiMode) label() string {
	if m == agentMode {
		return trIn("ai.modes.agent", "Agent")
	}
	return trIn("ai.modes.ask", "Ask")
}

// The kinds of messages that are more than what one side said, as the clients store them.
const (
	summaryKind    = "contextSummary" // the start of the chat in short, which the user does not see
	truncatedKind  = "outputTruncated"
	confirmKind    = "writeSqlConfirmation"
	productionKind = "productionWriteBlocked"
)

// aiMessage is a turn of a chat.
type aiMessage struct {
	user      bool
	kind      string
	text      string
	reasoning string
	steps     []*aiStep
	failed    bool
	input     int // tokens
	output    int

	look messageLook
}

// aiStep is a tool that the model used.
type aiStep struct {
	id, tool string
	args     string
	result   string
	started  time.Time
	took     time.Duration
	done     bool
	failed   bool
	open     bool // its details are on screen
}

// aiRun is a reply on its way.
type aiRun struct {
	stop     context.CancelFunc
	message  *aiMessage
	started  time.Time
	heard    time.Time
	turn     int
	tool     string
	writing  bool // text has come
	stopping bool
	ended    bool // the model is done, if not the core
}

// aiChat is the chat on screen.
type aiChat struct {
	messages []*aiMessage
	at       target
	chosen   bool // the user chose at, or has asked something there
	mode     aiMode
	action   string
	prompt   ui.Field
	run      *aiRun
}

// assistant is the AI panel and what it needs.
type assistant struct {
	settings aiSettings
	loaded   bool
	chat     aiChat
	panel    aiPanel
}

func (a *assistant) take(settings aiSettings) {
	a.settings = settings
	if a.loaded {
		return
	}
	a.loaded = true
	a.chat.reset(settings.Selection.DefaultMode)
}

func (c *aiChat) reset(mode aiMode) {
	c.close()
	if mode != agentMode {
		mode = askMode
	}
	*c = aiChat{mode: mode, action: generalAction}
}

// close gives up the reply that is on its way. Nobody hears of it any more.
func (c *aiChat) close() {
	if c.run != nil {
		c.run.stop()
		c.run = nil
	}
}

func (c *aiChat) title() string {
	for _, message := range c.messages {
		if message.user && message.kind != summaryKind {
			title := []rune(message.text)
			return string(title[:min(len(title), 30)])
		}
	}
	return tr("New Chat")
}

// follow points a chat that has not begun at the database the user works with.
func (c *aiChat) follow(tab *queryTab) {
	if !c.chosen && tab != nil && tab.at.ConnectionID != "" {
		c.at = tab.at
	}
}

// ask sends what the user typed.
func (w *workspace) ask() {
	c := &w.ai.chat
	text := strings.TrimSpace(c.prompt.Text())
	if text == "" || c.run != nil {
		return
	}
	if w.sendToAI(text) {
		c.prompt.SetText("")
	}
}

// sendToAI sends text as the user's and waits for the reply. It reports false when there is
// nobody to send it to.
func (w *workspace) sendToAI(text string) bool {
	c, settings := &w.ai.chat, &w.ai.settings
	if w.connection(c.at.ConnectionID) == nil {
		w.toaster.Show(tr("Select connection"), "", ui.ToastDefault)
		return false
	}
	config, model := settings.model()
	if config == nil || model == "" {
		w.toaster.Show(tr("AI is not configured. Please set up your AI provider in Settings > AI."), "", ui.ToastDefault)
		return false
	}
	c.chosen = true
	question := aiQuestion{
		ConfigID: config.ID, Model: model, ConnectionID: c.at.ConnectionID, Mode: c.mode, Action: c.action, Locale: language.Code(),
		Text: text, Messages: c.history(), Target: aiContext{ConnectionID: c.at.ConnectionID, Database: c.at.Database, Schema: c.at.Schema},
		Databases: []string{}, WithResult: settings.Selection.WithResult,
	}
	if c.at.Database != "" {
		question.Databases = append(question.Databases, c.at.Database)
	}
	if tab := w.tab(); tab != nil && tab.at == c.at {
		question.look(tab)
	}

	reply := &aiMessage{}
	c.messages = append(c.messages, &aiMessage{user: true, text: text}, reply)
	ctx, stop := context.WithCancel(context.Background())
	now := time.Now()
	run := &aiRun{stop: stop, message: reply, started: now}
	c.run = run
	w.ai.panel.toEnd = true
	w.background.run(func() func() {
		news := followTask(ctx, w.core.call, "ai.ask", question, func(events []aiEvent) {
			w.background.post(func() { c.hear(run, events) })
		})
		stop()
		return func() {
			c.hear(run, news.Updates)
			c.finish(run, news)
		}
	})
	return true
}

// look adds what the user looks at: the SQL of the tab, its table and its result.
func (q *aiQuestion) look(tab *queryTab) {
	q.Target.SQL = tab.editor.text()
	if tab.table != nil {
		q.Table = &aiTable{Schema: tab.table.object.Schema, Name: tab.table.object.Name}
	}
	pane := &tab.results
	if pane.err != "" {
		q.Target.Result = failedResult(pane.err)
	} else if pane.shown < len(pane.results) {
		shown := pane.results[pane.shown]
		if tab.table != nil {
			q.Target.SQL = shown.ExecutedSQL
		} else if shown.source != nil && shown.source.Table != nil && shown.at.Database == tab.at.Database {
			q.Table = &aiTable{Schema: shown.source.Table.Schema, Name: shown.source.Table.Name}
		}
		switch {
		case shown.Error != "":
			q.Target.Result = failedResult(shown.Error)
		case q.WithResult && len(shown.result.Rows) > 0:
			rows := shown.result.Rows
			q.Target.Result = &aiResult{Columns: shown.result.Columns, Rows: rows[:min(len(rows), 5)]}
		}
	}
}

func failedResult(message string) *aiResult {
	return &aiResult{Columns: []string{"Error"}, Rows: [][]value{{{kind: textValue, text: message}}}, Failed: true}
}

// history are the turns so far, for the model.
func (c *aiChat) history() []aiTurn {
	turns := []aiTurn{}
	for _, message := range c.messages {
		turn := aiTurn{Role: "assistant", Kind: message.kind, Content: message.text}
		if message.user {
			turn.Role = "user"
		}
		turns = append(turns, turn)
	}
	return turns
}

// hear takes in news of a reply, unless the chat has gone on without it.
func (c *aiChat) hear(run *aiRun, events []aiEvent) {
	if c.run != run {
		return
	}
	now, reply := time.Now(), run.message
	for _, event := range events {
		run.heard = now
		switch event.Type {
		case "turn_start":
			run.turn, run.tool = event.Turn, ""
		case "text_delta":
			reply.text += event.Delta
			run.writing = true
		case "reasoning_delta":
			reply.reasoning += event.Delta
		case "tool_call_start":
			run.tool = event.Tool
			reply.steps = append(reply.steps, &aiStep{id: event.CallID, tool: event.Tool, args: readableJSON(event.Args), started: now})
		case "tool_call_end":
			run.tool = ""
			for _, step := range reply.steps {
				if step.id == event.CallID && !step.done {
					step.done, step.failed, step.took, step.result = true, event.Failed, now.Sub(step.started), readableJSON(event.Result)
				}
			}
		case "write_sql_confirmation_required":
			reply.kind = confirmKind
			reply.text = tr("This SQL changes data or schema. Review it carefully before execution.") + sqlBlock(event.SQL) + tr("Execute this SQL once?")
		case "production_write_blocked":
			reply.kind = productionKind
			reply.text = tr("AI cannot execute data or schema changes on a production database. Review this SQL and run it manually in DBX.") + sqlBlock(event.SQL)
		case "output_truncated":
			reply.kind = truncatedKind
		case "context_compacted":
			if event.Summary != "" {
				// It counts the turns before this question, and so does not see the last two.
				at := min(1+event.Compacted, len(c.messages)-1)
				summary := &aiMessage{user: true, kind: summaryKind, text: event.Summary}
				c.messages = append(c.messages[:at:at], append([]*aiMessage{summary}, c.messages[at:]...)...)
			}
		case "response_complete":
			run.ended = true
		case "agent_end":
			run.ended, reply.input, reply.output = true, event.Input, event.Output
		case "error":
			c.fail(reply, event.Message)
		}
	}
}

func sqlBlock(sql string) string { return "\n\n```sql\n" + strings.TrimSpace(sql) + "\n```\n\n" }

func (c *aiChat) fail(reply *aiMessage, message string) {
	reply.text, reply.failed = tr("AI request failed")+"\n\n"+message, true
}

func (c *aiChat) finish(run *aiRun, news taskNews[aiEvent]) {
	if c.run != run {
		return
	}
	c.run = nil
	if news.State == taskFailed {
		c.fail(run.message, news.Error)
	}
	if run.message.text == "" && len(run.message.steps) == 0 {
		run.message.text = tr("Request cancelled")
	}
}

// stop asks the core to end the reply. What has come of it stays.
func (c *aiChat) stop() {
	if c.run != nil {
		c.run.stopping = true
		c.run.stop()
	}
}

// askAgain sends one of the user's messages another time, in place of all after it.
func (w *workspace) askAgain(at int) {
	c := &w.ai.chat
	if c.run != nil {
		return
	}
	text, messages := c.messages[at].text, c.messages
	c.messages = messages[:at:at]
	if !w.sendToAI(text) {
		c.messages = messages
	}
}

// readableJSON is JSON over several lines. A tool's text is that text.
func readableJSON(data json.RawMessage) string {
	var text string
	if json.Unmarshal(data, &text) == nil {
		return text
	}
	var wrapped struct {
		Content *string `json:"content"`
	}
	if json.Unmarshal(data, &wrapped) == nil && wrapped.Content != nil {
		return *wrapped.Content
	}
	var v any
	if json.Unmarshal(data, &v) != nil {
		return string(data)
	}
	indented, _ := json.MarshalIndent(v, "", "  ")
	return string(indented)
}

// status is what the assistant is doing, for the line under the reply.
func (r *aiRun) status() string {
	now := time.Now()
	seconds, idle := int(now.Sub(r.started).Seconds())+1, 0
	if !r.heard.IsZero() {
		idle = int(now.Sub(r.heard).Seconds())
	}
	switch {
	case r.stopping:
		return tr("Cancelling…")
	case idle > aiIdle && r.tool != "":
		return trf("Waiting for this step · Last activity %ds ago · Running %s", idle, toolLabel(r.tool))
	case idle > aiIdle:
		return trf("Waiting for this step · Last activity %ds ago", idle)
	case r.tool != "":
		return trf("Turn %d · Running %s · %ds", r.turn+1, toolLabel(r.tool), seconds)
	case r.writing:
		return trf("Generating reply · Running %ds", seconds)
	}
	return trf("Waiting for model response · Running %ds", seconds)
}

// aiIdle is after how many seconds without news the status says so: aiGenerationStatus.ts.
const aiIdle = 20

var toolLabels = map[string]string{
	"execute_query": "Execute query", "execute_sql": "Execute SQL", "list_tables": "List tables", "get_columns": "Get columns",
	"get_current_time": "Get current time", "explain_query": "Explain query plan", "get_sample_data": "Get sample data",
	"list_collections": "List collections", "browse_collection": "Browse collection", "execute_redis_command": "Run Redis command",
}

func toolLabel(tool string) string {
	if label, ok := toolLabels[tool]; ok {
		return tr(label)
	}
	return tool
}
