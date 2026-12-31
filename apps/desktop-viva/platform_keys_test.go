package main

import "testing"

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
