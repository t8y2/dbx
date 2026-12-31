package main

import (
	"math"
	"testing"
)

func (w *workspace) expectGroups(t *testing.T, want ...string) {
	t.Helper()
	var got []string
	for _, group := range w.groups {
		text := ""
		for _, tab := range w.tabsOf(group) {
			if tab == group.active {
				text += ">"
			}
			text += fullTitle(tab) + " "
		}
		got = append(got, text)
	}
	if len(got) != len(want) {
		t.Fatalf("the groups are %q, want %q", got, want)
	}
	for i := range got {
		if got[i] != want[i]+" " {
			t.Fatalf("the groups are %q, want %q", got, want)
		}
	}
	for _, tab := range w.tabs {
		if tab.head().group == nil {
			t.Fatalf("%s is in no group", fullTitle(tab))
		}
	}
}

func TestSplitting(t *testing.T) {
	w := testWorkspace()
	only := w.openTabs("a")
	if w.splitTab(only[0], false); len(w.groups) != 1 {
		t.Fatal("the only tab was split off")
	}
	tabs := w.openTabs("b", "c", "d", "e")
	w.pinTab(tabs[1], true)
	w.splitTab(tabs[4], true)
	w.expectGroups(t, ">b a c d", ">e")
	if !w.stacked || w.page() != tabs[4] {
		t.Error("the tab that was split off is not the one in use, below the others")
	}
	w.openTabs("f") // where the user is
	w.expectGroups(t, ">b a c d", "e >f")
	w.splitTab(tabs[0], false)
	w.splitTab(tabs[2], false)
	w.expectGroups(t, ">b d", ">c", ">a", "e >f")
	if w.canSplit() {
		t.Error("a fifth pane is offered")
	}
	w.moveToGroup(tabs[1], w.groups[1]) // stays in front, pinned
	w.expectGroups(t, ">d", ">b c", ">a", "e >f")
	w.moveTab(tabs[0], tabs[2], false)
	w.expectGroups(t, ">d", "b >a c", "e >f")
	w.closeTabs(tabs[3:4])
	w.expectGroups(t, "b >a c", "e >f")
	w.moveToGroup(tabs[4], w.groups[0])
	w.moveToGroup(w.groups[1].active, w.groups[0])
	w.expectGroups(t, "b a c e >f")
}

func TestClosingTheLastTabOfAGroup(t *testing.T) {
	w := testWorkspace()
	tabs := w.openTabs("a", "b", "c")
	w.splitTab(tabs[2], false)
	w.closeTabs(tabs[2:])
	w.expectGroups(t, ">a b")
	if w.page() != tabs[0] {
		t.Error("no tab is in use")
	}
	w.reopenClosedTab()
	w.expectGroups(t, "a b >c")
}

func TestGroupsPushEachOther(t *testing.T) {
	groups := []*editorGroup{{share: 0.25}, {share: 0.25}, {share: 0.25}, {share: 0.25}}
	expect := func(want ...float32) {
		t.Helper()
		for i, group := range groups {
			if math.Abs(float64(group.share-want[i])) > 1e-5 {
				t.Fatalf("group %d has %g, want %g of %v", i, group.share, want[i], want)
			}
		}
	}
	resizeGroups(groups, 0.3)
	expect(0.3, 0.2, 0.25, 0.25)
	resizeGroups(groups, 0.6)
	expect(0.6, 0.1, 0.1, 0.2)
	resizeGroups(groups[2:], 0.5)
	expect(0.6, 0.1, 0.15, 0.15)
}

func TestGroupsComeBack(t *testing.T) {
	dir := t.TempDir()
	w := nextRun(t, dir)
	tabs := w.openTabs("a", "b", "c", "d")
	w.splitTab(tabs[1], true)
	w.splitTab(tabs[2], true)
	resizeGroups(w.groups, 0.5)
	w.activate(tabs[3])
	w.activate(tabs[1])
	endRun(t, w)
	w = nextRun(t, dir)
	w.expectGroups(t, "a >d", ">c", ">b")
	if !w.stacked || fullTitle(w.page()) != "b" || w.groups[0].share != 0.5 {
		t.Errorf("stacked %v, %q in use, %g for the first", w.stacked, fullTitle(w.page()), w.groups[0].share)
	}
}
