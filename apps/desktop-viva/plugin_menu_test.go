package main

import (
	"encoding/json"
	"reflect"
	"testing"
)

const commandManifest = `{"manifest": {"id": "lab", "contributions": [
	{"type": "workbench", "id": "page", "label": "Page"},
	{"type": "command", "id": "open", "label": "Open it", "action": {"type": "open-workbench", "workbench": "page", "reuse": "new", "context": {"a": 1, "b": 1}}},
	{"type": "command", "id": "broken", "label": "Broken", "action": {"type": "open-workbench", "workbench": "gone"}},
	{"type": "command", "id": "never", "label": "Never", "action": {"type": "open-workbench", "workbench": "page"}, "enablement": {"all": [{"key": "connection.state", "operator": "equals", "value": "connected"}]}},
	{"type": "menus", "id": "m", "items": [
		{"location": "commandPalette", "command": "never", "group": "primary", "order": 2},
		{"location": "commandPalette", "command": "open", "group": "primary", "order": 1},
		{"location": "appToolbar", "command": "broken", "group": "primary", "order": 0},
		{"location": "appToolbar", "command": "open", "group": "primary", "order": 0, "default_visible": true, "when": {"all": [{"key": "surface", "operator": "oneOf", "value": ["appToolbar"]}]}},
		{"location": "appToolbar", "command": "never", "group": "primary", "order": 0, "default_visible": true, "when": {"all": [{"key": "object.type", "operator": "notEquals", "value": "table"}]}}]}]},
	"compatibility": {"compatible": true}}`

func TestTheCommandsOfAPlugin(t *testing.T) {
	plugin := &plugin{}
	if err := json.Unmarshal([]byte(commandManifest), plugin); err != nil {
		t.Fatal(err)
	}
	w := &workspace{}
	w.plugins.installed = append(w.plugins.installed, plugin)
	names := func(location string) (names []string) {
		for _, command := range w.plugins.commands(location) {
			names = append(names, command.ID)
		}
		return names
	}
	if got := names(inPalette); !reflect.DeepEqual(got, []string{"open", "never"}) {
		t.Errorf("the palette has %v", got)
	}
	if got := names(inToolbar); !reflect.DeepEqual(got, []string{"open"}) {
		t.Errorf("the bar has %v", got)
	}
	for _, id := range []string{"broken", "never", "page", ""} {
		if w.runCommand("lab", id, nil) == nil {
			t.Errorf("%q ran", id)
		}
	}
	if err := w.runCommand("lab", "open", map[string]any{"b": 2, "workbenchId": "mine", "surface": "x"}); err != nil {
		t.Fatal(err)
	}
	page, ok := w.tabs[0].(*pluginView)
	if !ok || page.of.Contribution != "page" || page.baseTitle() != "Open it" || page.of.Context["a"] != 1.0 || page.of.Context["b"] != 2 ||
		page.of.Context["workbenchId"] == "mine" || page.of.Context["surface"] != "tab" {
		t.Errorf("%+v", w.tabs[0])
	}
	if _ = w.runCommand("lab", "open", nil); len(w.tabs) != 2 {
		t.Errorf("%d tabs", len(w.tabs))
	}
}

func TestEntriesOfAPluginAreLookedAt(t *testing.T) {
	for answer, want := range map[string]bool{
		`[{"label": "a", "action": {"type": "invoke", "id": "x:1"}}, {"label": "b", "children": [{"label": "c", "checked": true}]}]`: true,
		`[{"label": " "}]`: false, `[{"label": "a", "action": {"type": "invoke", "id": "a b"}}]`: false, `[{"label": "a", "action": {"type": "shell", "id": "x"}}]`: false,
		`[{"label": "a", "children": [{"label": "b", "children": []}]}]`: false, `[{"label": "a", "action": {"type": "invoke", "id": "x"}, "children": []}]`: false,
	} {
		var entries []pluginEntry
		if err := json.Unmarshal([]byte(answer), &entries); err != nil {
			t.Fatal(err)
		}
		if sound(entries, 24, true) != want {
			t.Errorf("%s: %v", answer, !want)
		}
	}
	if sound(make([]pluginEntry, 25), 24, true) {
		t.Error("too many were taken")
	}
}

func TestWhatAMenuIsAbout(t *testing.T) {
	w := &workspace{connections: []connection{{ID: "c", Name: "C", DatabaseType: "postgres", Database: "d"}}}
	s := &sidebar{workspace: w}
	at := target{ConnectionID: "c", Database: "shop", Schema: "public"}
	for _, c := range []struct {
		n      treeNode
		menu   string
		params string
	}{
		{treeNode{kind: connectionNode, at: target{ConnectionID: "c"}}, "connection", `{"connection":{"database":"d","dbType":"postgres","id":"c","name":"C"}}`},
		{treeNode{kind: objectNode, of: tableKind, at: at, object: treeObject{Name: "orders"}}, "table", `{"table":{"connectionId":"c","database":"shop","schema":"public","table":"orders"}}`},
		{treeNode{kind: objectNode, of: functionKind, at: at, object: treeObject{Name: "f"}}, "routine", `{"routine":{"connectionId":"c","database":"shop","dbType":"postgres","routine":"f","routineType":"FUNCTION","schema":"public"}}`},
		{treeNode{kind: objectNode, of: viewKind, at: at, object: treeObject{Name: "v"}}, "", ""},
		{treeNode{kind: databaseNode, at: at}, "", ""},
	} {
		menu, call := s.menuOf(&c.n)
		params, _ := json.Marshal(call.params())
		if menu != c.menu || menu != "" && string(params) != c.params {
			t.Errorf("%q %s", menu, params)
		}
	}
}
