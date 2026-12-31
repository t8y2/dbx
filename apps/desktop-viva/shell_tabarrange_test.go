package main

import (
	"slices"
	"testing"
)

func TestArrangingTheTabMenu(t *testing.T) {
	entry := func(id tabAction) menuEntry { return menuEntry{id: id, label: string(id)} }
	line := menuEntry{separator: true}
	entries := []menuEntry{
		entry(renameAction), entry(copyNameAction), {label: "Split", entries: []menuEntry{entry(splitRightAction), entry(splitDownAction)}},
		line, entry(pinAction), line, entry(closeAction), entry(titlesAction),
	}
	names := func(entries []menuEntry) (names []string) {
		for _, entry := range entries {
			name := entry.label
			if entry.separator {
				name = "-"
			}
			for _, child := range entry.entries {
				name += " " + child.label
			}
			names = append(names, name)
		}
		return names
	}
	var a menuArrangement
	expect := func(want ...string) {
		t.Helper()
		if got := names(a.arrange(entries, menuEntry{label: "More"})); !slices.Equal(got, want) {
			t.Fatalf("the menu is %q, want %q", got, want)
		}
	}
	expect("rename", "copyName", "Split splitRight splitDown", "-", "pin", "-", "close", "compactTitle")
	a.place(pinAction, notInMenu)
	expect("rename", "copyName", "Split splitRight splitDown", "-", "close", "compactTitle")
	a.place(copyNameAction, inSubmenu)
	a.place(splitRightAction, inMenu)
	expect("rename", "Split splitDown", "-", "close", "compactTitle", "splitRight", "More copyName")
	a.place(splitDownAction, notInMenu)
	order := a.order()
	a.move(slices.Index(order, closeAction), 0)
	expect("close", "-", "rename", "compactTitle", "splitRight", "More copyName")
	a.place(closeAction, notInMenu)
	expect("rename", "-", "compactTitle", "splitRight", "close", "More copyName")
	if a = (menuArrangement{Order: []tabAction{"gone", pinAction}, Placements: map[tabAction]menuPlacement{renameAction: "elsewhere"}}); a.order()[0] != pinAction || a.placement(renameAction) != inMenu {
		t.Error("what is not known in a file is not ignored")
	}
}
