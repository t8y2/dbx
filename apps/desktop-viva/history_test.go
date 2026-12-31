package main

import (
	"testing"
)

func TestRestoreTarget(t *testing.T) {
	w := &workspace{connections: []connection{{ID: "a", Name: "one", Database: "main"}, {ID: "b", Name: "two"}, {ID: "c", Name: "two"}}}
	w.tabs = []tabPage{newQueryTab(w, 1, "", target{ConnectionID: "b", Database: "shop", Schema: "sales"})}
	for _, test := range []struct {
		name  string
		entry historyEntry
		tab   int
		want  target
		fails bool
	}{
		{"its connection", historyEntry{ConnectionID: "a", Database: "x"}, -1, target{ConnectionID: "a", Database: "x"}, false},
		{"the connection of its name", historyEntry{ConnectionID: "gone", ConnectionName: "one"}, -1, target{ConnectionID: "a", Database: "main"}, false},
		{"one of two connections of its name", historyEntry{ConnectionName: "two"}, 0, target{}, true},
		{"the tab on screen", historyEntry{ConnectionName: "gone", Database: "shop"}, 0, target{ConnectionID: "b", Database: "shop", Schema: "sales"}, false},
		{"the schema it ran in", historyEntry{ConnectionID: "b", Database: "shop", Details: `{"schema":"hr"}`}, 0, target{ConnectionID: "b", Database: "shop", Schema: "hr"}, false},
		{"the first connection", historyEntry{}, -1, target{ConnectionID: "a", Database: "main"}, false},
	} {
		w.group().active = nil
		if test.tab >= 0 {
			w.group().active = w.tabs[test.tab]
		}
		got, ok := w.restoreTarget(&test.entry)
		if ok == test.fails || ok && got != test.want {
			t.Errorf("%s: %+v, %v", test.name, got, ok)
		}
	}
}

func TestHistoryScopes(t *testing.T) {
	one, two := historyScope{ConnectionID: "a", ConnectionName: "one"}, historyScope{ConnectionName: "old"}
	shop := one
	shop.Database = "shop"
	var s historyScopes
	var f historyFilter
	check := func(step, want string) {
		t.Helper()
		if got := s.summary(); got != want {
			t.Errorf("%s: %q, want %q", step, got, want)
		}
	}
	s.toggleConnection(&f, one)
	s.toggleConnection(&f, two)
	check("two connections", "2 connections")
	s.toggleDatabase(&f, shop)
	check("a database narrows its connection", "1 connections / 1 databases")
	s.toggleConnection(&f, one)
	check("a narrowed connection becomes whole", "2 connections")
	s.toggleDatabase(&f, shop)
	s.toggleDatabase(&f, shop)
	check("the last database takes its connection with it", "1 connections")
	if f.scope != 6 {
		t.Errorf("the filter changed %d times", f.scope)
	}
}

func TestFormatDuration(t *testing.T) {
	for milliseconds, want := range map[int64]string{0: "0 ms", 999: "999 ms", 1999: "1.9 s", 61_000: "1m 1s", 3_725_000: "1h 2m 5s"} {
		if got := formatDuration(milliseconds); got != want {
			t.Errorf("%d: %q, want %q", milliseconds, got, want)
		}
	}
}
