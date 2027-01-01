package main

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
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

	kept     storedMessage // what else the store has of it
	omitted  bool          // it had excerpts that were not stored
	at       target        // which database the reply is about
	excerpts []aiExcerpt   // what the user added from elsewhere
	mentions []aiMention
	files    []*aiFile
	routed   string      // the action that was found for the question
	proposal *aiProposal // what the reply asks for, if anything
	look     messageLook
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
	approval *aiApproval
}

// aiRun is a reply on its way.
type aiRun struct {
	stop     context.CancelFunc
	question *aiMessage
	message  *aiMessage
	started  time.Time
	heard    time.Time
	turn     int
	tool     string
	session  string // that the core knows it by
	writing  bool   // text has come
	routing  bool   // the model is asked which action it is
	stopping bool
	ended    bool // the model is done, if not the core
}

// aiPick is the mode and the action as the user chose them, or nothing.
type aiPick struct {
	mode   aiMode
	action string
}

// aiEdit is a question of the chat while the user changes it.
type aiEdit struct {
	at       int // which message
	text     ui.Field
	mentions []aiMention
	files    []*aiFile
	focus    bool
}

// aiChat is a chat. A reply to it goes on while another is on screen.
type aiChat struct {
	id      string // in the store
	name    string // that it was stored with
	created string
	plugins []string // the connections of plugins that it may use
	topic   *aiTopic // what it is about when a plugin has opened it
	queued  string   // what is sent when the reply has ended
	picked  aiPick

	messages []*aiMessage
	at       target
	scope    []string // the databases the model may look at, at's among them
	chosen   bool     // the user chose at, or has asked something there
	mode     aiMode
	action   string
	prompt   ui.Field
	excerpts []aiExcerpt // for the next question
	mentions []aiMention
	files    []*aiFile
	reading  int // how many times files are being read for it
	draft    int // counts the questions, as files that are read are for one of them
	edit     *aiEdit
	run      *aiRun
}

// assistant is the AI panel and what it needs.
type assistant struct {
	settings  aiSettings
	loaded    bool
	chat      *aiChat
	running   []*aiChat  // that wait for a reply
	opening   *aiOpening // what a plugin wants to ask, once the settings are there
	searching bool       // the next question may search the web
	past      chatList
	templates templateSet
	panel     aiPanel
}

// newChat is a chat as the settings begin one.
func (s *aiSelection) newChat() *aiChat {
	mode := askMode
	if s.DefaultMode == agentMode {
		mode = agentMode
	}
	return &aiChat{mode: mode, action: s.action()}
}

// action is the one a mode begins with.
func (s *aiSelection) action() string {
	if s.Auto {
		return autoAction
	}
	return generalAction
}

// chat is the one on screen.
func (w *workspace) chat() *aiChat {
	if w.ai.chat == nil {
		w.ai.chat = w.ai.settings.Selection.newChat()
	}
	return w.ai.chat
}

func (a *assistant) take(w *workspace, settings aiSettings) {
	a.settings = settings
	if a.loaded {
		return
	}
	a.loaded = true
	if c := w.chat(); len(c.messages) == 0 {
		a.chat = nil // it was begun without the settings
		if settings.Selection.RestoreLast {
			w.restoreChat()
		}
	}
}

func (c *aiChat) title() string {
	if c.name != "" {
		return c.name
	}
	for _, message := range c.messages {
		if message.user && message.kind != summaryKind {
			var title string
			for _, excerpt := range message.excerpts {
				title += excerpt.name() + " "
			}
			for _, mention := range message.mentions {
				title += mention.Raw + " "
			}
			runes := []rune(strings.TrimSpace(title + message.text))
			return string(runes[:min(len(runes), 50)])
		}
	}
	return tr("New Chat")
}

// follow points a chat that has not begun at the database the user works with.
func (c *aiChat) follow(tab *queryTab) {
	if !c.chosen && tab != nil && tab.at.ConnectionID != "" {
		c.move(tab.at)
	}
}

// move points the chat elsewhere. The databases it looks at stay while it is about one of
// them: resolveComposerDatabaseReset.
func (c *aiChat) move(at target) {
	if at.ConnectionID != c.at.ConnectionID || !slices.Contains(c.scope, at.Database) {
		c.scope = nil
		if at.Database != "" {
			c.scope = []string{at.Database}
		}
	}
	c.at = at
}

// aiRequest is a question on its way out.
type aiRequest struct {
	text      string
	at        target
	excerpts  []aiExcerpt
	mentions  []aiMention
	files     []*aiFile
	pick      aiPick // in place of what the chat is set to
	confirmed string // a statement that changes something and that the user agreed to
}

// ask sends what the user typed, or keeps it until the reply that is on its way has come.
func (w *workspace) ask() {
	c := w.chat()
	text := strings.TrimSpace(c.prompt.Text())
	if c.run != nil {
		if text != "" {
			c.queued = text
			c.prompt.SetText("")
			c.clearDraft() // only the text waits
			w.keepChat(c)
			w.toast("Message queued to send after the current task")
		}
		return
	}
	if text == "" && !c.hasContext() {
		return
	}
	if w.sendToAI(c, aiRequest{text: text, at: c.at, excerpts: c.excerpts, mentions: c.mentions, files: c.files}) {
		c.prompt.SetText("")
		c.clearDraft()
	}
}

// hasContext reports whether there is something to send besides text.
func (c *aiChat) hasContext() bool { return len(c.excerpts)+len(c.mentions)+len(c.files) > 0 }

// clearDraft forgets what the next question was about.
func (c *aiChat) clearDraft() {
	c.excerpts, c.mentions, c.files = nil, nil, nil
	c.draft++
}

// sendQueued sends what waited.
func (w *workspace) sendQueued(c *aiChat) {
	text := c.queued
	if text == "" || c.run != nil {
		return
	}
	if c.queued = ""; !w.sendToAI(c, aiRequest{text: text, at: c.at}) {
		c.queued = text
	}
}

// sendToAI sends a question of a chat and waits for the reply. It reports false when there
// is nobody to send it to.
func (w *workspace) sendToAI(c *aiChat, request aiRequest) bool {
	settings, text, at := &w.ai.settings, request.text, request.at
	if w.connection(at.ConnectionID) == nil && c.topic == nil {
		w.toaster.Show(tr("Select connection"), "", ui.ToastDefault)
		return false
	}
	config, model := settings.model()
	if config == nil || model == "" {
		w.toaster.Show(tr("AI is not configured. Please set up your AI provider in Settings > AI."), "", ui.ToastDefault)
		return false
	}
	for _, file := range request.files {
		if file.unreadable(config) {
			w.toast(unreadablePicture)
			return false
		}
	}
	c.chosen, c.edit = true, nil
	pick := request.pick
	if pick.mode == "" {
		pick = aiPick{c.mode, c.action}
	}
	if c.topic != nil && w.connection(at.ConnectionID) == nil {
		pick.mode = askMode // it has no tools without one
	}
	question := aiQuestion{
		ConfigID: config.ID, Model: model, Effort: settings.effort(aiChoice{config.ID, model}), ConnectionID: at.ConnectionID, Mode: pick.mode, Action: pick.action, Locale: language.Code(),
		Text: text, Messages: c.history(), Target: aiContext{ConnectionID: at.ConnectionID, Database: at.Database, Schema: at.Schema},
		Databases: slices.Clone(c.scope), WebSearch: w.searches(), Plugins: w.toolTargets(c, at), Topic: c.topic, Files: []*aiFile{}, Images: []aiImage{}, WithResult: settings.Selection.WithResult, Selections: request.excerpts, Confirmed: request.confirmed,
		Mentions: append([]aiMention{}, request.mentions...), SQLFiles: []namedSQL{}, Templates: w.ai.templates.use(w, at),
	}
	if !slices.Contains(question.Databases, at.Database) { // what is sent again can be about another one
		question.Databases = []string{at.Database}[:min(len(at.Database), 1)]
	}
	w.ai.searching = false
	mentions := slices.Clone(request.mentions)
	for _, file := range request.files {
		mentions = append(mentions, file.mention())
		if file.isPicture() {
			question.Images = append(question.Images, aiImage{file.MediaType, file.Data})
		} else {
			question.Files = append(question.Files, file)
		}
	}
	if tab := w.tab(); tab != nil && tab.at == at {
		question.look(tab)
	}
	for _, mention := range request.mentions {
		if file := w.library.file(mention.ID); mention.Kind == fileMention && file != nil {
			question.SQLFiles = append(question.SQLFiles, namedSQL{file.ID, file.Name, file.SQL})
		}
	}

	reply := &aiMessage{at: at}
	asked := &aiMessage{user: true, text: text, excerpts: request.excerpts, mentions: mentions, files: request.files}
	c.messages = append(c.messages, asked, reply)
	ctx, stop := context.WithCancel(context.Background())
	now := time.Now()
	run := &aiRun{stop: stop, question: asked, message: reply, started: now}
	c.run = run
	w.ai.running = append(w.ai.running, c)
	w.ai.panel.toEnd = true
	w.keepChat(c)
	w.background.run(func() func() {
		news := followTask(ctx, w.core.call, "ai.ask", question, func(events []aiEvent) {
			w.background.post(func() { c.hear(run, events) })
		})
		stop()
		return func() {
			c.hear(run, news.Updates)
			if c.finish(run, news) {
				w.ai.running = slices.DeleteFunc(w.ai.running, func(other *aiChat) bool { return other == c })
				w.keepChat(c)
				w.weigh(c)
				if run.message.kind != confirmKind { // which the user has to answer first
					w.sendQueued(c)
				}
			}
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
		turn := aiTurn{Role: "assistant", Kind: message.kind, Content: message.text, Selections: message.excerpts, Mentions: message.mentions, Omitted: message.omitted}
		if message.user {
			turn.Role = "user"
			for _, file := range message.files {
				if !file.isPicture() {
					turn.Files = append(turn.Files, file)
				}
			}
		}
		turns = append(turns, turn)
	}
	return turns
}

// hear takes in news of a reply, unless it has ended.
func (c *aiChat) hear(run *aiRun, events []aiEvent) {
	if c.run != run {
		return
	}
	now, reply := time.Now(), run.message
	for _, event := range events {
		run.heard = now
		switch event.Type {
		case "session":
			run.session = event.Session
		case "routing":
			run.routing = true
		case "routed":
			run.routing, run.question.routed = false, event.Action
		case "turn_start":
			run.turn, run.tool = event.Turn, ""
		case "text_delta":
			reply.text += event.Delta
			run.writing = true
		case "reasoning_delta":
			reply.reasoning += event.Delta
		case "tool_call_start":
			run.tool = event.Tool
			reply.step(event.CallID, event.Tool, now).args = readableJSON(event.Args)
		case "tool_approval_required":
			reply.step(event.CallID, event.Tool, now).approval = newApproval(event.aiApproval, event.Args, now)
		case "tool_approval_resolved":
			if step := reply.step(event.CallID, event.Tool, now); step.approval != nil {
				step.approval.outcome = event.Outcome
			}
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

const sqlFence = "\n\n```sql\n%s\n```\n\n"

func sqlBlock(sql string) string { return fmt.Sprintf(sqlFence, strings.TrimSpace(sql)) }

func (c *aiChat) fail(reply *aiMessage, message string) {
	reply.text, reply.failed = tr("AI request failed")+"\n\n"+message, true
}

// finish ends a reply. It reports false when the chat has gone on without it.
func (c *aiChat) finish(run *aiRun, news taskNews[aiEvent]) bool {
	if c.run != run {
		return false
	}
	c.run = nil
	for _, step := range run.message.steps {
		if step.approval.waits() {
			step.approval.outcome = "cancelled"
		}
	}
	if news.State == taskFailed {
		c.fail(run.message, news.Error)
	}
	if run.message.text == "" && len(run.message.steps) == 0 {
		run.message.text = tr("Request cancelled")
	}
	return true
}

// stop asks the core to end the reply. What has come of it stays.
func (c *aiChat) stop() {
	if c.run != nil {
		c.run.stopping = true
		c.run.stop()
	}
}

// resend sends a question of the chat in place of the one it has there and of all after it.
func (w *workspace) resend(c *aiChat, at int, request aiRequest) {
	if c.run != nil || at >= len(c.messages) {
		return
	}
	messages := c.messages
	c.messages = messages[:at:at]
	request.at, request.excerpts = c.at, messages[at].excerpts
	if !w.sendToAI(c, request) {
		c.messages = messages
	}
}

// continueReply asks for the rest of a reply that was cut off.
func (w *workspace) continueReply(c *aiChat, message *aiMessage) {
	w.sendToAI(c, aiRequest{
		text: tr("Continue the previous truncated answer from where it stopped. Do not repeat earlier content or execute SQL."),
		at:   message.at, pick: aiPick{askMode, generalAction},
	})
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
	case r.routing:
		return tr("Detecting intent…")
	case r.message.asks():
		return tr("Waiting for approval")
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
