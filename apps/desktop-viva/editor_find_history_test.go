package main

import (
	"slices"
	"strings"
	"testing"

	"github.com/vivaui/viva/gfx"
)

func TestFindHistoryIsChosenFromTheKeyboard(t *testing.T) {
	defer func() { findHistory = nil }()
	for _, query := range []string{"a", "b", " ", "a", strings.Repeat("x", 501)} {
		rememberFind(query)
	}
	if want := []string{"a", "b"}; !slices.Equal(findHistory, want) {
		t.Fatalf("remembered %q, want %q", findHistory, want)
	}
	var bar findBar
	press := func(keys ...gfx.Key) (taken bool) {
		for _, key := range keys {
			taken = bar.recent.key(&bar, gfx.KeyEvent{Key: key})
		}
		return taken
	}
	if press(gfx.KeyEnter) || press(gfx.KeyEscape) {
		t.Error("the list took a key before it was open")
	}
	if !press(gfx.KeyDown, gfx.KeyDown, gfx.KeyEnter) || bar.query.Text() != "b" || findHistory[0] != "b" || bar.recent.open {
		t.Errorf("chose %q of %q", bar.query.Text(), findHistory)
	}
	if press(gfx.KeyDown, gfx.KeyDown, gfx.KeyDown, gfx.KeyEnter); len(findHistory) != 0 {
		t.Errorf("the last row did not clear %q", findHistory)
	}
}
