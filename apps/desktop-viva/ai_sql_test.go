package main

import "testing"

func TestBlockOfAReplyGoesToTheEndOfTheScript(t *testing.T) {
	for _, test := range []struct {
		script, sql, want string
		at                int
	}{
		{"", "SELECT 1", "SELECT 1", 0},
		{"SELECT 1", "SELECT 2", "SELECT 1\n\nSELECT 2", 10},
		{"SELECT 1\n", "SELECT 2", "SELECT 1\n\nSELECT 2", 10},
		{"a\n\nSELECT 2\n\nb", "SELECT 2", "a\n\nSELECT 2\n\nb", 3}, // it is there
		{"SELECT 2, 3", "SELECT 2", "SELECT 2, 3\n\nSELECT 2", 13},  // that is another one
	} {
		e := &sqlEditor{}
		e.setText(test.script)
		if at := e.takeBlock(test.sql); at != test.at || e.text() != test.want {
			t.Errorf("%q and %q: got %q at %d", test.script, test.sql, e.text(), at)
		}
	}
}

func TestRunOfABlockIsFollowedToItsEnd(t *testing.T) {
	tab := &queryTab{}
	block := blockRun{tab: tab, before: 0}
	tab.editor.safety.asking = true
	if block.follow(); block.tab != tab {
		t.Error("it is given up while the user is asked")
	}
	tab.editor.safety.asking, tab.runs, tab.busy = false, 1, true
	if block.follow(); block.tab != tab {
		t.Error("it is given up while it runs")
	}
	tab.busy, tab.results.err = false, "no such table"
	if block.follow(); block.tab != nil || !block.failed || block.text != "no such table" {
		t.Errorf("got %+v", block)
	}

	refused := blockRun{tab: tab, before: 1}
	if refused.follow(); refused.tab != nil || refused.text != "" {
		t.Errorf("got %+v after the user refused", refused)
	}
}

func TestExcerptsHaveLimits(t *testing.T) {
	long := make([]rune, excerptLength)
	for i := range long {
		long[i] = '😀' // two units each
	}
	excerpt := newExcerpt(editorExcerpt, " tab ", string(long))
	if !excerpt.Truncated || utf16Length(excerpt.Content) != excerptLength || excerpt.Label != "tab" {
		t.Errorf("got %d units, %v", utf16Length(excerpt.Content), excerpt.Truncated)
	}
	chat := &aiChat{}
	for range 3 {
		if problem := chat.add(excerpt); problem != "" {
			t.Fatal(problem)
		}
	}
	if chat.add(excerpt) == "" {
		t.Error("there is no limit for all of them together")
	}
}
