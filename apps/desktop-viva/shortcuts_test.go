package main

import (
	"testing"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"
)

func TestEveryDefaultIsAChord(t *testing.T) {
	defer bindShortcuts("")
	for _, action := range shortcutActions() {
		if _, ok := parseChord(action.keys); !ok && action.keys != "" {
			t.Errorf("%s has %q", action.id, action.keys)
		}
	}
	if conflicts, _ := sameKeys(nil); len(conflicts) > 0 {
		t.Errorf("two defaults of a scope are the same: %v", conflicts)
	}
	for id := range editorActions {
		if _, known := boundKeys[id]; !known {
			t.Errorf("the keys of %s cannot be chosen", id)
		}
	}
}

func TestAChordIsWrittenAsItWasRead(t *testing.T) {
	for _, test := range []struct {
		event gfx.KeyEvent
		keys  string
	}{
		{gfx.KeyEvent{Modifiers: ui.Primary | shift, Text: "F"}, "Shift+Mod+F"},
		{gfx.KeyEvent{Modifiers: ui.Primary, Text: "+"}, "Mod+Plus"},
		{gfx.KeyEvent{Modifiers: alt, Key: gfx.KeyUp}, "Alt+ArrowUp"},
		{gfx.KeyEvent{Key: gfx.KeyF5}, "F5"},
		{gfx.KeyEvent{Text: "f"}, ""},
		{gfx.KeyEvent{Key: gfx.KeyEscape}, "Escape"},
	} {
		keys := chordOf(test.event)
		if keys != test.keys {
			t.Errorf("%v is %q, want %q", test.event, keys, test.keys)
		}
		if _, ok := parseChord(keys); !ok && keys != "" {
			t.Errorf("%q cannot be read", keys)
		}
	}
	if plus, _ := parseChord("Mod++"); plus != chordIn("Mod+Plus") {
		t.Errorf("Mod++ is %v", plus)
	}
	if _, ok := parseChord("Mod+K Mod+C"); ok {
		t.Error("two strokes are no chord")
	}
}

func TestChosenKeysAreInUse(t *testing.T) {
	defer bindShortcuts("")
	bindShortcuts(`{"toggleLineComment":"Mod+Shift+7","duplicateLine":"","closeOtherTabs":"Alt+Mod+W","stepInto":"Mod+I"}`)
	if boundKeys["toggleLineComment"] != "Mod+Shift+7" || boundKeys["duplicateLine"] != "" {
		t.Errorf("the keys are %v", boundKeys)
	}
	if _, bound := boundChords["duplicateLine"]; bound {
		t.Error("an action without keys has some")
	}
	if keys := boundKeys["closeOtherTabs"]; !onMac && keys != "Shift+Alt+W" {
		t.Errorf("the default of a Mac is %q here", keys)
	}
	if hint := withKeys("Refresh (%s)", "duplicateLine", keyHint); hint != tr("Refresh") {
		t.Errorf("the hint without keys is %q", hint)
	}
	if editorShortcuts[shortcut{modifiers: ui.Primary | shift, letter: "7"}] == nil || editorShortcuts[shortcut{modifiers: ui.Primary, letter: "/"}] != nil {
		t.Error("the editor has the keys of before")
	}
}

func TestKeysOfOneScopeConflict(t *testing.T) {
	conflicts, shared := sameKeys(map[string]any{"joinLines": "Mod+D", "newQuery": "Mod+E"})
	if conflicts["joinLines"].id != "duplicateLine" || conflicts["duplicateLine"].id != "joinLines" || len(conflicts) != 2 {
		t.Errorf("the conflicts are %v", conflicts)
	}
	if len(shared["newQuery"]) != 2 { // explain plan, and edit connection
		t.Errorf("new query shares its keys with %v", shared["newQuery"])
	}
}

func TestKeysAreRecordedInsteadOfActing(t *testing.T) {
	w := testWorkspace()
	w.core = (&recordedCore{}).session(t)
	config, page := w.window()
	driver, err := app.NewDriver(desktop.Configure(ui.NewPage(page), config), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer driver.Close()
	w.openSettings()
	w.settings.section = shortcutSettings
	paint := func() {
		for range 3 {
			if err := driver.Paint(); err != nil {
				t.Fatal(err)
			}
		}
	}
	paint()
	before := len(w.tabs)
	w.settings.keys.start("joinLines", func(_ *workspace, keys string) { w.settings.chooseKeys("joinLines", keys, false) })
	paint()
	if _, err := driver.ShortcutChord(ui.Primary, 't'); err != nil {
		t.Fatal(err)
	}
	paint()
	if keys := w.settings.draft.Shortcuts.fields()["joinLines"]; keys != "Mod+T" || len(w.tabs) != before {
		t.Errorf("the keys are %v, with %d tabs", keys, len(w.tabs))
	}
	if w.settings.keys.record != nil {
		t.Error("it still waits for keys")
	}
}
