package main

import (
	"slices"
	"testing"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

func TestAMaintenanceReportIsItsErrorsOrItsLastMessage(t *testing.T) {
	columns := []string{"Table", "Op", "Msg_type", "Msg_text"}
	note := []any{"a", "optimize", "note", "Table does not support optimize, doing recreate + analyze instead"}
	said, err := maintenanceReport(columns, [][]any{note, {"a", "optimize", "status", "OK"}})
	if said != "OK" || err != nil {
		t.Errorf("got %q, %v", said, err)
	}
	if _, err = maintenanceReport(columns, [][]any{{"a", "check", "Error", "Table 'a' doesn't exist"}, {"a", "check", "status", "Operation failed"}}); err == nil || err.Error() != "Table 'a' doesn't exist" {
		t.Errorf("got %v", err)
	}
	if said, err = maintenanceReport(nil, nil); said != "" || err != nil {
		t.Errorf("a statement without a result said %q, %v", said, err)
	}
}

func TestAnActionIsForAllThatIsChosenWithIt(t *testing.T) {
	at := target{ConnectionID: "a", Database: "shop"}
	nodes := objectNodes(at, []treeObject{{Name: "one", Kind: tableKind}, {Name: "two", Kind: tableKind}, {Name: "seen", Kind: viewKind}, {Name: "three", Kind: tableKind}})
	other := objectNodes(target{ConnectionID: "b", Database: "shop"}, []treeObject{{Name: "far", Kind: tableKind}})
	s := &sidebar{}
	for _, n := range append(slices.Clone(nodes), other...) {
		s.rows = append(s.rows, treeRow{node: n})
	}
	names := func(of []*treeNode) string { return objectNames(of) }

	if got := names(s.several(nodes[0], isTable)); got != "one" {
		t.Errorf("nothing was chosen, got %s", got)
	}
	if s.pickObject(0, nodes[0]) {
		t.Error("a plain click chooses nothing")
	}
	s.selected = nodes[3]
	s.pickObject(gfx.ModifierShift, nodes[0]) // from the one that was selected, upwards
	if got := names(s.several(nodes[1], isTable)); got != "one, two, three" {
		t.Errorf("got %s", got)
	}
	if got := names(s.sameKind(nodes[1], isTable)); got != "two" {
		t.Errorf("a view is among them, got %s", got)
	}
	s.pickObject(ui.Primary, nodes[2])
	s.pickObject(ui.Primary, other[0])
	if got := names(s.sameKind(nodes[1], isTable)); got != "one, two, three" {
		t.Errorf("only its own database counts, got %s", got)
	}
	if got := names(s.several(nodes[2], hasRows)); got != "seen" {
		t.Errorf("one that is not chosen stands alone, got %s", got)
	}
}
