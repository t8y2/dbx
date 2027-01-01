package main

import (
	"testing"

	"github.com/vivaui/viva/gfx"
)

// Deleting rows of the snippet page leaves the list it drew from, which must not
// then paint what is left of the deleted ones.
func TestDeletingSnippetsKeepsThePage(t *testing.T) {
	for name, presses := range map[string][]string{
		"selected": {"Select snippet", "Select snippet 2", "Delete Selected (2)"},
		"one row":  {"Delete"},
	} {
		w := testWorkspace()
		w.core = (&recordedCore{}).session(t)
		canvas := &gfx.Canvas{}
		driver := openWindow(t, w, canvas)
		w.openSettings()
		w.settings.section = snippetSettings
		paint := func() {
			t.Helper()
			for range 3 {
				if err := driver.Paint(); err != nil {
					t.Fatal(err)
				}
			}
		}
		press := func(label string) {
			t.Helper()
			paint()
			nth := 0
			if label == "Select snippet 2" {
				label, nth = "Select snippet", 1
			}
			for _, hit := range canvas.Hits() {
				if hit.Label != label {
					continue
				}
				if nth > 0 {
					nth--
					continue
				}
				if err := driver.Click(hit.Bounds.X+hit.Bounds.Width/2, hit.Bounds.Y+hit.Bounds.Height/2); err != nil {
					t.Fatal(err)
				}
				return
			}
			var seen []string
			for _, h := range canvas.Hits() {
				seen = append(seen, h.Label)
			}
			t.Fatalf("%s: nothing is called %q in %q", name, label, seen)
		}
		for _, label := range presses {
			press(label)
		}
		paint()
		if got, want := len(w.settings.draft.Snippets.list()), len(builtSnippets)-max(1, len(presses)-1); got != want {
			t.Errorf("%s: %d snippets are left, want %d", name, got, want)
		}
	}
}
