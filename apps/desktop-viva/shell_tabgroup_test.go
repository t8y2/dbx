package main

import (
	"slices"
	"testing"
)

// expectRows compares the rows of the tab bar: headings are in brackets, and an entry of a
// folded group is in parentheses.
func (w *workspace) expectRows(t *testing.T, want ...[]string) {
	t.Helper()
	var got [][]string
	for _, row := range w.tabRows(w.group()) {
		var names []string
		for _, entry := range row.entries {
			name := ""
			if entry.tab == nil {
				name = "[" + entry.group.label() + "]"
			} else {
				name = fullTitle(entry.tab)
			}
			if w.group().strip.hidden(entry) {
				name = "(" + name + ")"
			}
			names = append(names, name)
		}
		got = append(got, names)
	}
	if !slices.EqualFunc(got, want, slices.Equal) {
		t.Fatalf("the rows are %q, want %q", got, want)
	}
}

func groupedWorkspace() *workspace {
	w := testWorkspace()
	w.connections = append(w.connections, connection{ID: "b", Name: "Archive", DatabaseType: "mysql"})
	for _, tab := range []struct{ title, connection, database string }{
		{"q1", "b", "old"}, {"q2", "a", "shop"}, {"q3", "a", "hr"}, {"q4", "a", "shop"},
	} {
		w.openQuery(tab.title, target{ConnectionID: tab.connection, Database: tab.database}, "")
	}
	return w
}

func TestTabGroups(t *testing.T) {
	w := groupedWorkspace()
	w.expectRows(t, []string{"q1", "q2", "q3", "q4"})
	for grouping, want := range map[tabGrouping][]string{
		byConnection:   {"[Orders]", "q2", "q3", "q4", "[Archive]", "q1"},
		byDatabaseType: {"[mysql]", "q1", "[postgres]", "q2", "q3", "q4"},
		byDatabase:     {"[hr]", "q3", "[shop]", "q2", "q4", "[old]", "q1"},
		byTree:         {"[Orders]", "[shop]", "q2", "q4", "[hr]", "q3", "[Archive]", "[old]", "q1"},
	} {
		w.panes.layout.TabGrouping = grouping
		w.expectRows(t, want)
	}
}

func TestFoldedTabGroupOpensForTheTabThatIsShown(t *testing.T) {
	w := groupedWorkspace()
	w.panes.layout.TabGrouping = byTree
	orders := w.tabRows(w.group())[0].entries[0].group
	w.group().strip.fold(orders.id, true)
	w.expectRows(t, []string{"[Orders]", "([shop])", "(q2)", "(q4)", "([hr])", "(q3)", "[Archive]", "[old]", "q1"})
	w.stepTab(1) // around the tabs that are not shown
	w.expectTabs(t, "q1", "q1")
	w.activate(w.tabs[2])
	w.expectRows(t, []string{"[Orders]", "[shop]", "q2", "q4", "[hr]", "q3", "[Archive]", "[old]", "q1"})
}

func TestTabGroupKeepsItsNameAndColor(t *testing.T) {
	w := groupedWorkspace()
	w.panes.layout.TabGrouping = byTree // which looks as the groups by connection do
	w.panes.layout.TabGroups = map[string]tabGroupLook{"connection:a": {Name: "Live", Color: "#dc2626"}}
	group := w.tabRows(w.group())[0].entries[0].group
	if red, _ := parseColor("#dc2626"); group.label() != "Live" || group.color != red {
		t.Fatalf("the group is %q in %v", group.label(), group.color)
	}
	// Taken from the web client for this connection and database.
	if blue, _ := parseColor("#0891b2"); tabGroupColor("dbx-lab-postgresql-17-4") != blue {
		t.Error("the color made for a connection is another one")
	}
	if key := databaseKey(target{ConnectionID: `a"b`, Database: "ü"}); key != `["a\"b","","ü"]` {
		t.Errorf("the key of a database is %s", key)
	}
}

func TestPinnedTabsHaveARowOfTheirOwn(t *testing.T) {
	w := testWorkspace()
	tabs := w.openTabs("a", "b", "c", "d")
	w.pinTab(tabs[2], true)
	w.pinTab(tabs[1], true)
	w.expectRows(t, []string{"a", "d"}, []string{"c", "b"})
	w.moveTab(tabs[0], tabs[2], false) // no further than the pinned ones
	w.expectRows(t, []string{"a", "d"}, []string{"c", "b"})
	w.moveTab(tabs[1], tabs[2], false)
	w.expectRows(t, []string{"a", "d"}, []string{"b", "c"})
	w.panes.layout.TabsAtBottom = true
	w.expectRows(t, []string{"b", "c"}, []string{"a", "d"})
	w.closeOtherTabs(tabs[1])
	w.expectRows(t, []string{"b"}, []string{"a", "d"})
	w.pinTab(tabs[1], false)
	w.expectRows(t, []string{"b", "a", "d"})
}

func TestDraggingTabGroups(t *testing.T) {
	w := testWorkspace()
	for _, database := range []string{"c", "a", "b"} {
		w.openQuery(database, target{ConnectionID: "a", Database: database}, "")
	}
	w.panes.layout.TabGrouping = byDatabase
	w.panes.file = newLayoutFile(t.TempDir())
	key := func(database string) string { return databaseKey(target{ConnectionID: "a", Database: database}) }
	w.expectRows(t, []string{"[a]", "a", "[b]", "b", "[c]", "c"})
	w.orderGroup(key("c"), key("a"), false)
	w.expectRows(t, []string{"[c]", "c", "[a]", "a", "[b]", "b"})
	w.orderGroup(key("c"), key("a"), true)
	w.expectRows(t, []string{"[a]", "a", "[c]", "c", "[b]", "b"})
	w.panes.layout.TabSort = sortByTitle // which orders the groups too
	w.expectRows(t, []string{"[a]", "a", "[b]", "b", "[c]", "c"})
	w.background.pending.Wait()
}
