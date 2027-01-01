package main

import (
	"encoding/json"
	"testing"
	"time"
)

func TestAToolAsksBeforeItRuns(t *testing.T) {
	var events []aiEvent
	news := `[{"type": "session", "session": "s"},
		{"type": "tool_call_start", "tool_call_id": "1", "tool_name": "lab__run", "args": {"command": "restart"}},
		{"type": "tool_approval_required", "approval_id": "a", "tool_call_id": "1", "tool_name": "lab__run", "plugin_name": "Lab",
			"plugin_tool": "run", "connection_name": "Mine", "args": {"command": "restart"}, "timeout_secs": 300}]`
	if err := json.Unmarshal([]byte(news), &events); err != nil {
		t.Fatal(err)
	}
	c, run := &aiChat{}, &aiRun{message: &aiMessage{}}
	c.run = run
	c.hear(run, events)
	if len(run.message.steps) != 1 || run.session != "s" || !run.message.asks() {
		t.Fatalf("steps %v, session %q", run.message.steps, run.session)
	}
	a := run.message.steps[0].approval
	if a.ID != "a" || a.Plugin != "Lab" || a.Tool != "run" || a.Connection != "Mine" || a.command != "restart" || time.Until(a.until) < 4*time.Minute {
		t.Errorf("approval %+v", a)
	}
	c.hear(run, []aiEvent{{Type: "tool_approval_resolved", CallID: "1", Outcome: "denied"}})
	if run.message.asks() || a.outcome != "denied" {
		t.Errorf("after the answer: %+v", a)
	}
}

func TestPluginToolsOfAChat(t *testing.T) {
	lab, off := &plugin{AITools: true}, &plugin{}
	lab.Manifest.ID, off.Manifest.ID = "lab", "off"
	w := &workspace{open: []string{"b", "a", "d"}, connections: []connection{
		{ID: "a", Name: "Z", DatabaseType: "plugin", PluginID: "lab"}, {ID: "b", Name: "A", DatabaseType: "plugin", PluginID: "lab"},
		{ID: "c", Name: "Closed", DatabaseType: "plugin", PluginID: "lab"}, {ID: "d", Name: "Off", DatabaseType: "plugin", PluginID: "off"},
		{ID: "e", Name: "E", DatabaseType: "postgres"},
	}}
	w.plugins.installed = []*plugin{lab, off}
	c := &aiChat{plugins: []string{"c"}}
	var ids string
	for _, connection := range w.toolConnections(c) {
		ids += connection.id
	}
	if ids != "bac" {
		t.Errorf("connections %q", ids)
	}
	if of := w.toolTargets(c, target{ConnectionID: "a"}); len(of) != 1 || of[0] != "a" {
		t.Errorf("of a plugin connection %v", of)
	}
	if of := w.toolTargets(c, target{ConnectionID: "e"}); len(of) != 1 || of[0] != "c" {
		t.Errorf("of another %v", of)
	}
}
