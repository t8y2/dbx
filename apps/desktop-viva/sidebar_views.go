package main

import (
	"slices"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// A view is copied in the tree and pasted into another database or schema, which is a
// transfer of its definition (viewClipboardMenuItem of SidebarTreeRuntimeHost.vue).

// copiedView is the view that was copied, if that is what was copied last.
func (s *sidebar) copiedView() (writtenTable, bool) {
	if len(s.copied) != 1 || s.copied[0].Kind != viewKind {
		return writtenTable{}, false
	}
	return s.copied[0], true
}

// viewClipboardItem adds "Copy View" to the menu of a view, and "Paste View" to that of a
// place another view can be copied into.
func (s *sidebar) viewClipboardItem(menu *ui.MenuItems, n *treeNode) {
	w := s.workspace
	switch {
	case n.kind == objectNode && n.of == viewKind:
		if n.at.isLinked() || !s.transfersViews(n.at.ConnectionID) {
			return
		}
		if menu.Item(tr("Copy View")).Icon(lucide.Copy).Clicked() {
			ui.After(func() {
				s.copied = writtenTables([]*treeNode{n})
				w.toaster.Show(tr("Copied"), "", ui.ToastSuccess)
			})
		}
	case n.kind == databaseNode || n.kind == schemaNode || n.kind == groupNode && n.of == viewKind:
		view, ok := s.copiedView()
		if !ok || n.at.isLinked() || view.target == n.at || w.readOnlyNow(n.at.ConnectionID) ||
			w.databaseType(view.target) != w.databaseType(n.at) || !s.transfersViews(view.ConnectionID) {
			return
		}
		if menu.Item(tr("Paste View")).Icon(lucide.Clipboard).Clicked() {
			ui.After(func() { w.transferView(view, n.at) })
		}
	}
}

// transfersViews reports whether views move between servers of the kind of a connection.
// It is asked once, and is no until the answer is there.
func (s *sidebar) transfersViews(connectionID string) bool {
	w := s.workspace
	c := w.connection(connectionID)
	if c == nil || !c.hasTables() {
		return false
	}
	of := c.DatabaseType
	if known, asked := s.viewTransfers[of]; asked {
		return known
	}
	if s.viewTransfers == nil {
		s.viewTransfers = map[string]bool{}
	}
	s.viewTransfers[of] = false
	w.background.run(func() func() {
		var abilities transferAbilities
		err := w.core.call("transfer.abilities", map[string]string{"sourceConnectionId": connectionID, "targetConnectionId": connectionID}, &abilities)
		// A type that nothing is transferred between has none, which is no error to show.
		return func() { s.viewTransfers[of] = err == nil && slices.Contains(abilities.Kinds, viewKind) }
	})
	return false
}

// transferView opens the transfer of the definition of a view to a place.
func (w *workspace) transferView(view writtenTable, to target) {
	w.transferFrom(view.target)
	d := &w.dataTransfer
	d.views, d.content = []string{view.Name}, structureOnly
	d.goTo(w, to)
}
