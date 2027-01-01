package main

import (
	"encoding/json"
	"reflect"
	"testing"
)

func TestShortcutsOfPlugins(t *testing.T) {
	var installed []*plugin
	if err := json.Unmarshal([]byte(`[
		{"compatibility": {"compatible": true}, "manifest": {"id": "a", "icon": "a.svg", "contributions": [
			{"type": "workbench", "id": "page", "label": "Page"},
			{"type": "workbench", "id": "other", "label": "Other"},
			{"type": "workbench", "id": "ruled", "label": "Ruled"},
			{"type": "command", "id": "first", "label": "First", "action": {"type": "open-workbench", "workbench": "page"}},
			{"type": "command", "id": "hidden", "label": "Hidden", "action": {"type": "open-workbench", "workbench": "ruled"}},
			{"type": "menus", "id": "m", "items": [{"location": "appToolbar", "command": "hidden"}]},
			{"type": "filesystem-provider", "id": "fs", "label": "Files", "root_uri": "a:/"}]}},
		{"compatibility": {"compatible": true}, "manifest": {"id": "b", "contributions": [
			{"type": "filesystem-provider", "id": "fs", "label": "Files", "root_uri": "b:/"}]}},
		{"compatibility": {"compatible": true}, "manifest": {"id": "c", "contributions": [
			{"type": "connection-provider", "id": "p"}, {"type": "workbench", "id": "page", "label": "Connected"},
			{"type": "command", "id": "go", "label": "Go", "action": {"type": "open-workbench", "workbench": "page"}},
			{"type": "menus", "id": "m", "items": [{"location": "appToolbar", "command": "go", "default_visible": true}]}]}},
		{"manifest": {"id": "old", "contributions": [{"type": "workbench", "id": "page", "label": "Old"}]}}
	]`), &installed); err != nil {
		t.Fatal(err)
	}
	s := &pluginStore{installed: installed}
	var got []string
	for _, entry := range s.shortcuts() {
		got = append(got, entry.id)
	}
	want := []string{`["c","command","go"]`, `["a","command","first"]`, `["a","workbench","other"]`, `["b","filesystem","fs"]`}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %v", got)
	}
}

func TestAShortcutMovesAmongThoseInView(t *testing.T) {
	shown := []string{"a", "b", "c"}
	for _, c := range []struct {
		order          []string
		source, target string
		after          bool
		want           []string
	}{
		{nil, "c", "a", false, []string{"c", "a", "b"}},
		{nil, "a", "c", true, []string{"b", "c", "a"}},
		{[]string{"a", "x", "b", "c"}, "c", "b", false, []string{"a", "x", "c", "b"}},
		{[]string{"x"}, "a", "a", true, []string{"x"}},
		{[]string{"x"}, "a", "gone", true, []string{"x"}},
	} {
		if got := moveShortcut(c.order, shown, c.source, c.target, c.after); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%v %s %s %v: %v", c.order, c.source, c.target, c.after, got)
		}
	}
}

func TestStoredShortcutSettings(t *testing.T) {
	if got := readPluginShortcutSettings(""); !got.Enabled || !got.SettingsEntry || got.Position != rightTop || got.ToolbarCount != 3 {
		t.Errorf("%+v", got)
	}
	got := readPluginShortcutSettings(`{"enabled": false, "position": "left", "toolbarCount": 40, "showSettingsEntry": "no", "sidebarHeight": null, "order": ["a"]}`)
	want := pluginShortcutSettings{SettingsEntry: true, Position: leftTop, ToolbarCount: 10, Order: []string{"a"}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%+v", got)
	}
}
