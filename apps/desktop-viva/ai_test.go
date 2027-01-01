package main

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestReplySplitsAtItsCode(t *testing.T) {
	show := func(source string) string {
		var shown []string
		for _, part := range messageParts(source) {
			if part.code {
				shown = append(shown, part.language+":"+part.source)
			} else {
				shown = append(shown, part.source)
			}
		}
		return strings.Join(shown, "|")
	}
	for source, want := range map[string]string{
		"only text":                                 "only text",
		"before\n```SQL\nSELECT 1;\n```\nafter":     "before|sql:SELECT 1;|after",
		"```sql\nSELECT":                            "sql:SELECT", // still coming
		"````md\n```sql\nx\n```\n````":              "md:```sql\nx\n```",
		"- one\n  ```sql\n  a\n    b\n  ```\n- two": "- one|sql:a\n  b|- two",
		"```\na\n```\n\n```\nb\n```":                ":a|:b",
	} {
		if got := show(source); got != want {
			t.Errorf("%q: got %q, want %q", source, got, want)
		}
	}
}

func TestPartsKeepTheirLayoutWhileAReplyComes(t *testing.T) {
	var look messageLook
	look.update("text\n```sql\nSEL")
	text, code := look.parts[0], look.parts[1]
	look.update("text\n```sql\nSELECT 1\n```\nmore")
	if len(look.parts) != 3 || look.parts[0] != text || look.parts[1] != code || code.source != "SELECT 1" {
		t.Errorf("got %+v", look.parts)
	}
}

// running is a chat that waits for the reply to its second question.
func running() (*aiChat, *aiRun) {
	reply := &aiMessage{}
	run := &aiRun{stop: func() {}, message: reply}
	return &aiChat{run: run, messages: []*aiMessage{{user: true, text: "one"}, {text: "first"}, {user: true, text: "two"}, reply}}, run
}

func TestReplyIsPutTogetherFromItsEvents(t *testing.T) {
	chat, run := running()
	var events []aiEvent
	if err := json.Unmarshal([]byte(`[
		{"type":"turn_start","turn":0},
		{"type":"reasoning_delta","delta":"hm"},
		{"type":"tool_call_start","tool_call_id":"a","tool_name":"execute_query","args":{"sql":"SELECT 1"}},
		{"type":"tool_call_end","tool_call_id":"a","tool_name":"execute_query","result":{"content":"one row"},"is_error":false},
		{"type":"context_compacted","summary":"in short","compacted_messages":1},
		{"type":"text_delta","delta":"It is "},{"type":"text_delta","delta":"1."},
		{"type":"agent_end","input_tokens":5,"output_tokens":7}]`), &events); err != nil {
		t.Fatal(err)
	}
	chat.hear(run, events)
	reply := run.message
	if reply.text != "It is 1." || reply.reasoning != "hm" || reply.input != 5 || reply.output != 7 || !run.ended {
		t.Errorf("got %+v", reply)
	}
	if len(reply.steps) != 1 || !reply.steps[0].done || reply.steps[0].result != "one row" {
		t.Errorf("got steps %+v", reply.steps)
	}
	var order []string
	for _, message := range chat.messages {
		order = append(order, message.kind+message.text)
	}
	if want := []string{"one", "first", summaryKind + "in short", "two", "It is 1."}; !slices.Equal(order, want) {
		t.Errorf("got %q, want %q", order, want)
	}

	chat.finish(run, taskNews[aiEvent]{State: taskDone})
	if chat.run != nil || reply.text != "It is 1." {
		t.Errorf("got %+v after the end", reply)
	}
	chat.hear(run, []aiEvent{{Type: "text_delta", Delta: "late"}})
	if reply.text != "It is 1." {
		t.Error("a reply that has ended still grows")
	}
}

func TestWriteIsOnlyShown(t *testing.T) {
	chat, run := running()
	chat.hear(run, []aiEvent{{Type: "write_sql_confirmation_required", SQL: "DELETE FROM a"}})
	if run.message.kind != confirmKind || !strings.Contains(run.message.text, "```sql\nDELETE FROM a\n```") {
		t.Errorf("got %+v", run.message)
	}
}

func TestModelInUse(t *testing.T) {
	settings := aiSettings{Configs: []aiConfig{
		{ID: "cli", Provider: "claude-code-cli", Default: true, Model: "x"},
		{ID: "a", Provider: "openai", Model: "a1"},
		{ID: "b", Provider: "openai", Models: []aiModel{{Name: "b1"}, {Name: "b2"}}},
	}}
	check := func(id, model string) {
		t.Helper()
		if config, name := settings.model(); config == nil || config.ID != id || name != model {
			t.Errorf("got %+v %q, want %s %s", config, name, id, model)
		}
	}
	check("a", "a1") // a command does not run here, be it the default
	settings.Configs[2].Default = true
	check("b", "b1")
	settings.Selection.Active = &aiChoice{Config: "b", Model: "b2"}
	check("b", "b2")
	settings.Selection.Active.Config = "gone"
	check("b", "b1")
	if config, _ := (&aiSettings{}).model(); config != nil {
		t.Errorf("got %+v of no provider", config)
	}
}

func TestProviderFormKeepsWhatItDoesNotKnow(t *testing.T) {
	form := newAIForm(&aiConfig{ID: "a", Provider: "openai", HasKey: true, Headers: map[string]*string{"X-Key": nil}})
	change := form.change().Change
	if _, sent := change["apiKey"]; sent {
		t.Error("a key that was not typed would take the place of the stored one")
	}
	if value, sent := change["customHeaders"].(map[string]any)["X-Key"]; !sent || value != nil {
		t.Errorf("got %v for a header that stays", value)
	}
	form.choose("gemini")
	if key := form.change().Change["apiKey"]; key != "" {
		t.Errorf("got %v: the key of one provider would go to another", key)
	}
}

func TestQuestionHasWhatIsOnScreen(t *testing.T) {
	source := &resultSource{Table: &resultTable{Schema: "s", Name: "t"}}
	rows := make([][]value, 9)
	tab := &queryTab{}
	tab.results.results = []*statementResult{{source: source}}
	tab.results.results[0].result.Rows = rows

	var question aiQuestion
	question.look(tab)
	if question.Target.Result != nil {
		t.Error("rows are sent though the user did not allow it")
	}
	if question.Table == nil || *question.Table != (aiTable{Schema: "s", Name: "t"}) {
		t.Errorf("got table %+v", question.Table)
	}
	question.WithResult = true
	question.look(tab)
	if got := len(question.Target.Result.Rows); got != 5 {
		t.Errorf("got %d rows, want 5", got)
	}
	question = aiQuestion{}
	tab.results.err = "no such column"
	question.look(tab)
	if question.Target.Result == nil || !question.Target.Result.Failed {
		t.Errorf("got %+v of a failure", question.Target.Result)
	}
}

func TestFailureSaysWhatToLookAt(t *testing.T) {
	if got := explained("[rateLimit] slow down"); !strings.HasSuffix(got, "\nslow down") || strings.Contains(got, "[") {
		t.Errorf("got %q", got)
	}
	for _, as := range []string{"[other] text", "plain"} {
		if got := explained(as); got != as {
			t.Errorf("got %q, want %q", got, as)
		}
	}
}

func TestChatIsStoredWithoutItsExcerpts(t *testing.T) {
	at := target{ConnectionID: "c", Database: "d", Schema: "s"}
	chat := (&aiSelection{DefaultMode: agentMode}).newChat()
	chat.id, chat.at, chat.picked = "a", at, aiPick{askMode, "fix"}
	chat.messages = []*aiMessage{
		{user: true, text: "why", excerpts: []aiExcerpt{{Source: editorExcerpt, Label: "tab", Content: "SELECT 1"}}},
		{text: "so", reasoning: "hm", at: target{ConnectionID: "other"}, input: 5},
	}
	data, err := json.Marshal(chat.stored("Shop"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "SELECT 1") {
		t.Errorf("the excerpt is in the store: %s", data)
	}
	var stored storedChat
	if err := json.Unmarshal(data, &stored); err != nil {
		t.Fatal(err)
	}
	if stored.Title != "tab why" {
		t.Errorf("got title %q", stored.Title)
	}
	again := stored.restored(&aiSelection{DefaultMode: agentMode})
	if again.at != at || !again.chosen || again.mode != askMode || again.action != "fix" || again.title() != "tab why" {
		t.Errorf("got %+v", again)
	}
	question, reply := again.messages[0], again.messages[1]
	if !question.user || !question.omitted || reply.text != "so" || reply.reasoning != "hm" || reply.at.ConnectionID != "other" {
		t.Errorf("got %+v and %+v", question, reply)
	}
	if !again.stored("Shop").Messages[0].Omitted {
		t.Error("that there was an excerpt is forgotten the second time")
	}
}

func TestStoredChatKeepsWhatOtherClientsAdded(t *testing.T) {
	const source = `{"id":"a","title":"t","pluginConnectionIds":["p"],"assistantMode":"agent","assistantAction":"auto","createdAt":"then","updatedAt":"now",` +
		`"messages":[{"role":"user","content":"x","mentions":[{"kind":"file","raw":"@{a.csv}","name":"a.csv"}]},{"role":"assistant","content":"y","loadedSkillIds":["k"]}]}`
	var stored storedChat
	if err := json.Unmarshal([]byte(source), &stored); err != nil {
		t.Fatal(err)
	}
	chat := stored.restored(&aiSelection{})
	if chat.mode != agentMode || chat.action != autoAction {
		t.Errorf("got %s %s", chat.mode, chat.action)
	}
	data, _ := json.Marshal(chat.stored("c"))
	for _, want := range []string{`"pluginConnectionIds":["p"]`, `"assistantAction":"auto"`, `"mentions":[{"kind":"file","raw":"@{a.csv}","name":"a.csv"}]`, `"loadedSkillIds":["k"]`, `"createdAt":"then"`} {
		if !strings.Contains(string(data), want) {
			t.Errorf("%s is not in %s", want, data)
		}
	}
}
