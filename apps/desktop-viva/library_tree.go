package main

import (
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The saved queries of a database in the tree of the sidebar.

func (t *sidebarTree) fetchQueries(n *treeNode) ([]*treeNode, error) {
	var library savedLibrary
	err := t.call("library.load", struct{}{}, &library)
	var nodes []*treeNode
	for _, file := range library.ofDatabase(n.at) {
		at := n.at
		at.Schema = file.Schema
		nodes = append(nodes, &treeNode{kind: queryNode, label: file.Name, at: at, savedID: file.ID})
	}
	return nodes, err
}

// libraryChanged lists the saved queries again where they are shown.
func (s *sidebar) libraryChanged() {
	if s.contents == nil {
		return
	}
	for _, connection := range s.contents.roots {
		for _, database := range connection.children {
			if queries := database.find(queriesNode, "Queries"); queries != nil && queries.loaded {
				s.contents.load(queries, nil)
			}
		}
	}
	s.stale = true
}

func (s *sidebar) openQuery(n *treeNode) {
	if file := s.workspace.library.file(n.savedID); file != nil {
		s.workspace.openSaved(*file, false)
	}
}

func (s *sidebar) declareQueryMenu(row ui.Box, n *treeNode) {
	w := s.workspace
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		if s.selected != n {
			s.selected = n
			ui.Canvas().RequestFrame()
		}
		menu.RowHeight(24)
		menu.FontSize(13)
		if n.kind == queryNode && menu.Item(tr("Open SQL")).Icon(lucide.FileCode).Clicked() {
			ui.After(func() { s.openQuery(n) })
		}
		if menu.Item(tr("New Query")).Icon(lucide.FilePlus2).Clicked() {
			ui.After(func() { w.openQuery("", target{ConnectionID: n.at.ConnectionID, Database: n.at.Database}, "") })
		}
		if n.kind == queriesNode {
			return
		}
		menu.Separator()
		if menu.Item(tr("Rename SQL")).Icon(lucide.Pencil).Clicked() {
			ui.After(func() {
				if w.dock.open != libraryDock {
					w.openDock(libraryDock)
				}
				w.library.panel.renameIn(w, n.savedID)
			})
		}
		menu.Separator()
		if menu.Item(tr("Delete SQL")).Icon(lucide.Trash2).Keys(gfx.Modifiers(0), "delete").Destructive().Clicked() {
			ui.After(func() { w.library.panel.ask(w, n.savedID) })
		}
	})
}
