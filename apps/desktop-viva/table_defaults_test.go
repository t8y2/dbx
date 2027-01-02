package main

import "testing"

// Saved conditions are those a table opens with, and none forget them.
func TestTheDefaultsOfATable(t *testing.T) {
	w := testWorkspace()
	w.panes.file = newLayoutFile(t.TempDir())
	defer w.background.pending.Wait() // the layout is written on the side
	open := func() *tablePage {
		tab := &queryTab{tabHead: tabHead{workspace: w}}
		tab.showTable(objectRequest{target: target{ConnectionID: "c", Database: "d"}, Name: "people", Kind: tableKind})
		tab.table.useDefaults()
		return tab.table
	}
	saved := tableQuery{`"id" > 1`, `"id" DESC`}
	open().keepDefaults(saved)
	if page := open(); page.where.text() != saved.Where || page.order.text() != saved.OrderBy || !page.trying {
		t.Errorf("opened with %q, %q", page.where.text(), page.order.text())
	}
	open().keepDefaults(tableQuery{})
	if page := open(); page.where.text() != "" || page.trying || len(w.panes.layout.TableDefaults) != 0 {
		t.Errorf("after they were cleared it opened with %q", page.where.text())
	}
}
