package main

import (
	"testing"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"
)

// The expected texts are what shortcutDisplay.ts and shortcutRegistry.ts of the web client
// return for the platforms "MacIntel" and "Win32".
func TestKeysOfEachPlatform(t *testing.T) {
	defer func(before bool) { onMac = before }(onMac)
	for _, test := range []struct{ chord, macHint, macWords, hint, words string }{
		{"Mod+Enter", "⌘ ↵", "Cmd+Enter", "Ctrl + ↵", "Ctrl+Enter"},
		{"Shift+Mod+F", "⇧ ⌘ F", "Shift+Cmd+F", "Ctrl + Shift + F", "Ctrl+Shift+F"},
		{"Alt+X", "⌥ X", "Alt+X", "Alt + X", "Alt+X"},
		{"Mod+,", "⌘ ,", "Cmd+,", "Ctrl + ,", "Ctrl+,"},
		{"Ctrl+Shift+Tab", "⌃ ⇧ Tab", "Ctrl+Shift+Tab", "Ctrl + Shift + Tab", "Ctrl+Shift+Tab"},
		{"Mod+Delete", "⌘ ⌦", "Cmd+Delete", "Ctrl + Del", "Ctrl+Delete"},
		{"Alt+Mod+W", "⌥ ⌘ W", "Alt+Cmd+W", "Ctrl + Alt + W", "Ctrl+Alt+W"},
	} {
		onMac = true
		if hint, words := keyHint(test.chord), keyWords(test.chord); hint != test.macHint || words != test.macWords {
			t.Errorf("%s on a Mac: %q, %q", test.chord, hint, words)
		}
		onMac = false
		if hint, words := keyHint(test.chord), keyWords(test.chord); hint != test.hint || words != test.words {
			t.Errorf("%s: %q, %q", test.chord, hint, words)
		}
	}
}

// It presses the keys of the system it runs on: Command on a Mac, Control elsewhere.
func TestEditorTakesTheKeysOfTheSystem(t *testing.T) {
	editor, typed := &sqlEditor{}, ""
	editor.dialect = dialectFor("")
	editor.setText("select 1")
	page := ui.NewPage(ui.PageConfig{View: func() { editor.declareLetterKeys(ui.TextArea(&typed, "SQL", "").Fill()) }})
	driver, err := app.NewDriver(desktop.Configure(page, app.Config{Title: "Editor", Width: 900, Height: 500}), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer driver.Close()
	if err := driver.Click(300, 300); err != nil {
		t.Fatal(err)
	}
	press := func(key rune, modifiers gfx.Modifiers) string {
		if _, err := driver.ShortcutChord(modifiers, key); err != nil {
			t.Fatal(err)
		}
		return editor.text()
	}
	if sql := press('/', ui.Primary); sql != "-- select 1" {
		t.Errorf("the key of a line comment made %q", sql)
	}
	press('/', ui.Primary)
	editor.selectBytes(0, len("select 1"))
	if sql := press('u', shift|alt); sql != "SELECT 1" {
		t.Errorf("the key of upper case made %q", sql)
	}
	if !onMac {
		return
	}
	if sql := press('/', control); sql != "SELECT 1" {
		t.Errorf("Control is not Command, but made %q", sql)
	}
}
