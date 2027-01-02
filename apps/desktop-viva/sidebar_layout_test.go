package main

import (
	"slices"
	"strings"
	"testing"

	"github.com/vivaui/viva/ui"
)

// menuText is a menu as a line, the rows of a submenu in brackets.
func menuText(entries []ui.MenuEntry) string {
	words := make([]string, len(entries))
	for i, entry := range entries {
		switch {
		case entry.Separator:
			words[i] = "-"
		case entry.Items != nil:
			words[i] = entry.Label + "[" + menuText(entry.Items) + "]"
		default:
			words[i] = entry.Label
		}
	}
	return strings.Join(words, ", ")
}

func testTableMenu() []ui.MenuEntry {
	row := func(label string) ui.MenuEntry { return ui.MenuEntry{Label: label} }
	sub := func(label string, rows ...ui.MenuEntry) ui.MenuEntry {
		return ui.MenuEntry{Label: label, Submenu: true, Items: rows}
	}
	line := ui.MenuEntry{Separator: true}
	return []ui.MenuEntry{
		row("View Data"), row("Refresh"), row("Pin"), line,
		sub("Structure tools", row("View DDL"), row("Run VACUUM")),
		sub("Copy", row("Copy Name · Name"), row("Copy Name · Full Path"), row("Copy Table")),
		sub("Table management", row("Move to Group · New Group and Move In")),
		line, sub("Dangerous operations", row("Drop Table")),
	}
}

func TestFullMenu(t *testing.T) {
	want := "Pin, -, Move to Group[New Group and Move In], Copy Name[Name, Full Path], -, View Data, View DDL, -, Copy Table, -, More[Run VACUUM, Drop Table], -, Refresh"
	if got := menuText(fullMenuEntries(testTableMenu(), tableMenu)); got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

func TestGroupedMenuChoices(t *testing.T) {
	plain := "View Data, Refresh, Pin, -, Structure tools[View DDL, Run VACUUM], Copy[Copy Name · Name, Copy Name · Full Path, Copy Table], Table management[Move to Group · New Group and Move In], -, Dangerous operations[Drop Table]"
	if got := menuText(groupMenuEntries(testTableMenu(), tableMenu, menuChoices{})); got != plain {
		t.Fatalf("got %s", got)
	}
	chosen := menuChoices{
		pinned: []string{"contextMenu.copyName"},
		// A core action stays; a recommended and a grouped one go.
		hidden: []string{"contextMenu.viewData", "sidebar.togglePinnedObject", "contextMenu.copyTable"},
		order:  []string{"contextMenu.refreshChildren", "group.copy", "group.structure"},
	}
	want := "Refresh, View Data, Copy Name[Name, Full Path], -, Structure tools[View DDL, Run VACUUM], Table management[Move to Group · New Group and Move In], -, Dangerous operations[Drop Table]"
	if got := menuText(groupMenuEntries(testTableMenu(), tableMenu, chosen)); got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

func TestReorderShown(t *testing.T) {
	// "hidden" is saved and not shown: it keeps its place.
	got := reorderShown([]string{"b", "hidden", "a"}, []string{"b", "a", "c"}, 2, 0)
	if want := []string{"c", "hidden", "b", "a"}; !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestCustomizerGroupRows(t *testing.T) {
	d := menuCustomizer{scope: tableMenu, actions: rowActions(testTableMenu())}
	var titles []string
	for _, row := range d.groupRows() {
		titles = append(titles, row.entry.Label)
	}
	// "Pin" is recommended and stays primary; each group is listed once.
	if want := []string{"Structure tools", "Copy", "Table management"}; !slices.Equal(titles, want) {
		t.Fatalf("got %v, want %v", titles, want)
	}
}

func TestCustomizerRowOrder(t *testing.T) {
	// The actions are listed as the full menu has them, the primary ones as the grouped one.
	var d menuCustomizer
	d.start(tableMenu, rowActions(testTableMenu()))
	labels := func(rows []rowAction) (all []string) {
		for _, row := range rows {
			all = append(all, row.entry.Label)
		}
		return all
	}
	if got, want := labels(d.actions)[:3], []string{"Pin", "Move to Group", "Copy Name"}; !slices.Equal(got, want) {
		t.Fatalf("all: got %v, want %v", got, want)
	}
	if got, want := labels(d.chosenRows()), []string{"View Data", "Refresh", "Pin"}; !slices.Equal(got, want) {
		t.Fatalf("primary: got %v, want %v", got, want)
	}
}
