package main

import (
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// databaseExportMenu adds the export of a database, or of the part of it a node is, to
// the sidebar's menu.
func (s *sidebar) databaseExportMenu(n *treeNode, item func(name string, icon gfx.Icon, act func())) {
	w := s.workspace
	if looksOnly(w.databaseType(n.at)) {
		return
	}
	switch {
	case n.kind == databaseNode || n.kind == schemaNode:
		item("Export Database", lucide.DatabaseBackup, func() { w.exportDatabase(n.at, "") })
	case n.kind == objectNode && n.of.opensData():
		item("Export Database", lucide.DatabaseBackup, func() { w.exportDatabase(n.at, n.object.Name) })
	}
}

// declareDataTools is what moves the data of a node, in the sidebar's menu.
func (s *sidebar) declareDataTools(menu *ui.MenuItems, n *treeNode) {
	w := s.workspace
	c := w.connection(n.at.ConnectionID)
	table := n.kind == objectNode && n.of.opensData()
	place := n.kind == databaseNode || n.kind == schemaNode || n.kind == groupNode && n.of == tableKind
	only := c != nil && (looksOnly(c.DatabaseType) || n.at.isLinked())
	if only && (!table || c.DatabaseType == "nebula") || c == nil || !c.hasTables() || !table && !place {
		return
	}
	importing := func(menu *ui.MenuItems, icon gfx.Icon) {
		if menu.Item(tr("Import Data")).Icon(icon).Clicked() {
			ui.After(func() { w.importInto(n.at, n.object.Name) })
		}
	}
	if n.kind == groupNode {
		importing(menu, lucide.Upload)
		return
	}
	menu.Sub(tr("Data tools"), func(tools *ui.MenuItems) {
		tools.RowHeight(24)
		tools.FontSize(13)
		if !only && (place || n.of == tableKind && table) {
			importing(tools, lucide.Download)
		}
		if n.kind == databaseNode || n.kind == schemaNode {
			if tools.Item(tr("Search Database")).Icon(lucide.Search).Clicked() {
				ui.After(func() { w.openSearch(n.at) })
			}
		}
		if place {
			if tools.Item(tr("Data Transfer")).Icon(lucide.ArrowRightLeft).Clicked() {
				ui.After(func() { w.transferFrom(n.at) })
			}
		}
		if (n.kind == databaseNode || n.kind == schemaNode || table && n.of == tableKind) && !only && w.comparesData(c) {
			if tools.Item(tr("Compare Data")).Icon(lucide.ArrowRightLeft).Clicked() {
				ui.After(func() { w.compareDataFrom(n.at, n.object.Name) })
			}
		}
		if table {
			s.tableExportMenu(tools, n)
		}
	}).Icon(lucide.ArrowRightLeft)
	if n.kind == objectNode {
		return
	}
	menu.Sub(tr("SQL and code"), func(tools *ui.MenuItems) {
		tools.RowHeight(24)
		tools.FontSize(13)
		s.askItem(tools, n, nil)
		s.historyItems(tools, n)
		if tools.Item(tr("Execute SQL File")).Icon(lucide.FileCode).Clicked() {
			ui.After(func() { w.runSQLFile(n.at, "") })
		}
	}).Icon(lucide.CodeXml)
}

// connectionTools is what the menu of a connection does with all that is on its server.
func (s *sidebar) connectionTools(menu *ui.MenuItems, n *treeNode) {
	w, id := s.workspace, n.at.ConnectionID
	c := w.connection(id)
	if c == nil || !c.hasTables() || looksOnly(c.DatabaseType) {
		return
	}
	menu.Sub(tr("Database tools"), func(tools *ui.MenuItems) {
		tools.RowHeight(24)
		tools.FontSize(13)
		s.askItem(tools, n, nil)
		s.historyItems(tools, n)
		if s.connected(n) && hasUserEntry(effectiveType(c.DatabaseType, c.DriverProfile)) {
			menuItem(tools, "Users & Privileges", lucide.Users, func() { w.openUsers(id) })
		}
		menuItem(tools, "Execute SQL File", lucide.FileCode, func() { w.runSQLFile(n.at, "") })
		menuItem(tools, "Export All Databases", lucide.Upload, func() { w.exportDatabases(id) })
		if c.backsUp() {
			menuItem(tools, "Database Backups", lucide.CalendarClock, w.openBackups)
		}
	}).Icon(lucide.Wrench)
}

// tablesChanged lists the tables of a connection again after something wrote to them.
func (w *workspace) tablesChanged(at target) {
	for _, root := range w.sidebar.contents.roots {
		if root.at.ConnectionID == at.ConnectionID && root.expanded {
			w.sidebar.refresh(root)
		}
	}
}
