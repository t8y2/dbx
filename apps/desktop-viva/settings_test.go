package main

import (
	"encoding/json"
	"maps"
	"testing"
)

func TestReadPreferences(t *testing.T) {
	with := func(change func(*preferences)) preferences {
		p := defaultPreferences
		change(&p)
		return p
	}
	for name, test := range map[string]struct {
		stored string
		want   preferences
	}{
		"nothing stored":     {`{}`, defaultPreferences},
		"no object":          {``, defaultPreferences},
		"other settings too": {`{"theme":"dracula","fontSize":18,"wordWrap":true}`, with(func(p *preferences) { p.FontSize, p.WordWrap = 18, true })},
		"out of range": {`{"fontSize":90,"sqlLineHeight":0.4,"pageSize":0,"tableOpenPageSize":5000000,"savedSqlOpenTargetMode":"?"}`, with(func(p *preferences) {
			p.FontSize, p.LineHeight, p.PageSize, p.TablePageSize = 24, 1.2, 1, 1_000_000
		})},
		"one of another type":                {`{"fontSize":"big","showLineNumbers":false}`, with(func(p *preferences) { p.LineNumbers = false })},
		"execute all, an old default":        {`{"executeMode":"all"}`, defaultPreferences},
		"execute all, chosen":                {`{"executeMode":"all","executeModeDefaultVersion":1}`, with(func(p *preferences) { p.ExecuteMode = executeAll })},
		"execute all, beside another's type": {`{"executeMode":"all","executeModeDefaultVersion":1,"pageSize":"x"}`, with(func(p *preferences) { p.ExecuteMode = executeAll })},
	} {
		if got := readPreferences(json.RawMessage(test.stored)); got != test.want {
			t.Errorf("%s: got %+v, want %+v", name, got, test.want)
		}
	}
}

func TestChangedPreferencesAreAPatch(t *testing.T) {
	p := defaultPreferences
	if changed := p.changed(defaultPreferences); len(changed) != 0 {
		t.Errorf("nothing changed, but got %v", changed)
	}
	p.WordWrap, p.PageSize, p.ExecuteMode = true, 500, executeAll
	want := map[string]any{"wordWrap": true, "pageSize": 500, "executeMode": "all", "executeModeDefaultVersion": 1}
	if changed := p.changed(defaultPreferences); !maps.Equal(changed, want) {
		t.Errorf("got %v, want %v", changed, want)
	}
}

func TestResetDraftsTheDefaultsOfItsSection(t *testing.T) {
	changed := settingsDraft{defaultPreferences, 200, 5000, windowChoices{}}
	changed.FontSize, changed.ConfirmClose, changed.PageSize, changed.StripedRows, changed.RestoreTabs = 20, false, 7, false, restoreNone
	page := settingsPage{section: editorSettings}
	page.edit(changed)
	page.reset()
	want := changed
	want.FontSize, want.ConfirmClose = 13, true
	if page.draft != want || page.fontSize.Value != 13 {
		t.Errorf("editor: got %+v, want %+v", page.draft, want)
	}
	page.section = navigationSettings
	if page.reset(); page.draft.RestoreTabs != restoreAll {
		t.Error("navigation: the tabs are not restored by default")
	}
	page.section = dataSettings
	page.reset()
	if want = (settingsDraft{defaultPreferences, defaultRetention, defaultRetention, windowChoices{}}); page.draft != want || page.queryRows != "100" {
		t.Errorf("data: got %+v, want %+v", page.draft, want)
	}
}
