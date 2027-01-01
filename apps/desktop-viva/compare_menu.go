package main

import (
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// comparesSchema reports whether the schema of a node can be compared with another.
func (s *sidebar) comparesSchema(n *treeNode) bool {
	w := s.workspace
	w.comparable.ask(w)
	c := w.connection(n.at.ConnectionID)
	routine := n.kind == objectNode && (n.of == functionKind || n.of == procedureKind)
	return c != nil && w.comparesSchemas(c) && (n.kind == databaseNode || n.kind == schemaNode || routine)
}

// compareMenu adds the comparison of the schema a node is, or of the routine.
func (s *sidebar) compareMenu(tools *ui.MenuItems, n *treeNode) {
	if tools.Item(tr("Compare Schemas")).Icon(lucide.ArrowRightLeft).Clicked() {
		ui.After(func() {
			if n.kind == objectNode {
				s.workspace.compareSchemasFrom(n.at, comparedRoutine(n.object))
				return
			}
			s.workspace.compareSchemasFrom(n.at)
		})
	}
}

// comparedRoutine names a routine as the core does where others can have its name.
func comparedRoutine(object treeObject) string {
	if object.Signature == "" {
		return object.Name
	}
	return object.Name + "(" + object.Signature + ")"
}
