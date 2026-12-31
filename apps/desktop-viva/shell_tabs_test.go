package main

import (
	"slices"
	"testing"

	"github.com/vivaui/viva/gfx"
)

// testWorkspace has a connection named Orders with the ID a, and no core: what is
// tested on it must not run anything.
func testWorkspace() *workspace {
	w := &workspace{connections: []connection{{ID: "a", Name: "Orders", DatabaseType: "postgres"}}}
	w.panes.restore(layout{}.withDefaults())
	return w
}

func (w *workspace) openTabs(titles ...string) []tabPage {
	for _, title := range titles {
		w.openQuery(title, target{ConnectionID: "a", Database: "shop"}, "")
	}
	return slices.Clone(w.tabs)
}

func (w *workspace) expectTabs(t *testing.T, active string, titles ...string) {
	t.Helper()
	var got []string
	for _, tab := range w.shownTabs() {
		got = append(got, fullTitle(tab))
	}
	if !slices.Equal(got, titles) {
		t.Fatalf("the tabs are %q, want %q", got, titles)
	}
	if shown := w.page(); shown == nil && active != "" || shown != nil && fullTitle(shown) != active {
		t.Fatalf("the wrong tab is shown, want %q", active)
	}
}

func TestTabsOfOneNameAreNumberedForGood(t *testing.T) {
	w := testWorkspace()
	w.openTabs("")
	w.expectTabs(t, "Orders", "Orders")
	w.openTabs("", "", "users")
	w.expectTabs(t, "users", "Orders 1", "Orders 2", "Orders 3", "users")
	w.closeTab(1)
	w.expectTabs(t, "users", "Orders 1", "Orders 3", "users")
	w.openTabs("")
	w.expectTabs(t, "Orders 4", "Orders 1", "Orders 3", "users", "Orders 4")
	w.reopenClosedTab()
	w.expectTabs(t, "Orders 2", "Orders 1", "Orders 2", "Orders 3", "users", "Orders 4")
	w.panes.layout.FullTabTitles = true
	numberTabs(w.tabs)
	w.expectTabs(t, "Orders@shop 2", "Orders@shop 1", "Orders@shop 2", "Orders@shop 3", "users", "Orders@shop 4")
}

func TestClosingShowsTheTabUsedBefore(t *testing.T) {
	w := testWorkspace()
	tabs := w.openTabs("a", "b", "c", "d")
	w.activate(tabs[1])
	w.activate(tabs[3])
	w.closeTab(3)
	w.expectTabs(t, "b", "a", "b", "c")
	w.closeTab(0)
	w.expectTabs(t, "b", "b", "c")
	w.closeTab(0)
	w.expectTabs(t, "c", "c")
}

func TestClosingAsksBeforeAnyTabGoes(t *testing.T) {
	w := testWorkspace()
	tabs := w.openTabs("a", "b", "c")
	w.queryTabs()[1].editor.setText("select 1")
	w.closeTabs(w.tabs)
	w.expectTabs(t, "b", "a", "b", "c")
	if unsaved := w.unsavedClosing(); len(unsaved) != 1 || unsaved[0] != tabs[1] {
		t.Fatalf("asks about %d tabs, want b alone", len(unsaved))
	}
	w.closing = nil // Cancel
	w.expectTabs(t, "b", "a", "b", "c")

	w.closeOtherTabs(tabs[2])
	w.discardClosing(tabs[1])
	w.expectTabs(t, "c", "c")
	w.reopenClosedTab()
	w.reopenClosedTab()
	if tab := w.queryTabs()[1]; tab.title != "b" || tab.editor.text() != "select 1" || !tab.unsaved() {
		t.Fatalf("reopened %q with %q, want b with the SQL that was typed", tab.title, tab.editor.text())
	}
}

func TestMovingATabKeepsTheShownOne(t *testing.T) {
	w := testWorkspace()
	tabs := w.openTabs("a", "b", "c", "d")
	w.moveTab(tabs[0], tabs[2], true)
	w.expectTabs(t, "d", "b", "c", "a", "d")
	w.moveTab(tabs[3], tabs[1], false)
	w.expectTabs(t, "d", "d", "b", "c", "a")
}

func TestTabOrders(t *testing.T) {
	w := testWorkspace()
	tabs := w.openTabs("item 10", "Item 2", "zebra", "apple")
	w.moveTab(tabs[3], tabs[0], false)
	w.activate(tabs[1])
	for order, want := range map[tabSort][]string{
		manualOrder:    {"apple", "item 10", "Item 2", "zebra"},
		sortByCreation: {"item 10", "Item 2", "zebra", "apple"},
		sortByUse:      {"Item 2", "apple", "zebra", "item 10"},
		sortByTitle:    {"apple", "Item 2", "item 10", "zebra"},
	} {
		w.panes.layout.TabSort = order
		w.expectTabs(t, "Item 2", want...)
	}
	w.stepTab(-1) // by title now, or whichever order came last
	if w.page() == tabs[1] {
		t.Fatal("the previous tab is the same one")
	}
}

func TestTabColor(t *testing.T) {
	// Taken from the web client for this connection ID.
	const id = "dbx-lab-postgresql-17-4"
	if got := tabColor(nil, id); got != gfx.RGB(77, 216, 49) {
		t.Fatalf("the made color is %v", got)
	}
	if _, ok := parseColor("green"); ok {
		t.Fatal("a name is not a color the web client stores")
	}
	if got := tabColor(&connection{Color: "#22c55e"}, id); got != gfx.RGB(0x22, 0xc5, 0x5e) {
		t.Fatalf("the chosen color became %v", got)
	}
}

func TestGoingBack(t *testing.T) {
	w := testWorkspace()
	tabs := w.openTabs("a", "b", "c", "d")
	w.activate(tabs[0])
	w.goBack(-1)
	w.goBack(-1)
	w.expectTabs(t, "c", "a", "b", "c", "d")
	w.closeTabs(tabs[1:2])
	w.goBack(-1) // b is gone
	w.expectTabs(t, "a", "a", "c", "d")
	w.goBack(-1)
	w.expectTabs(t, "a", "a", "c", "d")
	w.goBack(1)
	w.expectTabs(t, "c", "a", "c", "d")
	w.openTabs("e")
	w.goBack(1) // nothing follows a tab that was just opened
	w.expectTabs(t, "e", "a", "c", "d", "e")
}

func TestNewQueryGoesWhereTheUserIsWorking(t *testing.T) {
	w := testWorkspace()
	w.connections = append(w.connections, connection{ID: "b", DatabaseType: "kingbase", Database: "main"}, connection{ID: "c", DatabaseType: "etcd"})
	main := target{ConnectionID: "b", Database: "main"}
	if got := newQueryTarget(w.connections, nil); got != (target{}) {
		t.Fatalf("%+v was taken for the user, who has the choice", got)
	}
	if got := newQueryTarget(w.connections, []string{"b", "c"}, target{ConnectionID: "c"}); got != main {
		t.Fatalf("the query is on %+v, want the only open connection that takes one", got)
	}
	w.openTabs("one")
	w.sidebar.selected = &treeNode{kind: connectionNode, at: target{ConnectionID: "b"}}
	for _, step := range []struct {
		used bool
		want target
	}{{false, target{ConnectionID: "a", Database: "shop"}}, {true, main}} {
		w.sidebar.used = step.used
		w.newQuery()
		if got := w.page().place(); got != step.want {
			t.Fatalf("the query is on %+v, want %+v", got, step.want)
		}
	}
}
