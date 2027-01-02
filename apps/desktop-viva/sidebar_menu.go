package main

import (
	"slices"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// declareMenu is the context menu of a row. Its entries are those of the web client
// that this client can do.
func (s *sidebar) declareMenu(row ui.Box, n *treeNode) {
	if n.kind == moreNode || n.kind == mqNode || n.kind == overviewNode || n.kind == systemNode { // the web client has no menu for the last
		return
	}
	if n.kind == connectionGroupNode {
		s.declareGroupMenu(row, n)
		return
	}
	if n.kind == keysNode && n.of != "" { // the web client has none for these
		return
	}
	if n.kind == keysNode {
		ui.ContextMenu(row, func(menu *ui.MenuItems) {
			s.selected, s.used = n, true
			menu.RowHeight(24)
			menu.FontSize(13)
			if menu.Item(tr("Browse Keys")).Icon(lucide.KeyRound).Clicked() {
				ui.After(func() { s.workspace.openKeys(n.at.ConnectionID) })
			}
		})
		return
	}
	if n.kind == redisNode {
		s.declareRedisMenu(row, n)
		return
	}
	if n.kind == linksNode || n.kind == linkNode {
		s.declareLinksMenu(row, n)
		return
	}
	if n.kind == namespaceNode || n.kind == nacosAccessNode {
		s.declareNacosMenu(row, n)
		return
	}
	if n.kind == queriesNode || n.kind == queryNode {
		s.declareQueryMenu(row, n)
		return
	}
	if n.kind == databaseGroupNode {
		s.declareDatabaseGroupMenu(row, n)
		return
	}
	if s.declareElasticMenu(row, n) || s.declareHBaseMenu(row, n) {
		return
	}
	if s.declareItemsMenu(row, n) || s.declareVectorMenu(row, n) {
		return
	}
	if s.declareMongoMenu(row, n) {
		return
	}
	grouped := func(menu *ui.MenuItems) {
		item := func(name string, icon gfx.Icon, act func()) {
			if menu.Item(tr(name)).Icon(icon).Clicked() {
				ui.After(act)
			}
		}
		keyed := func(name string, icon gfx.Icon, keys shortcutID, act func()) {
			if showKeys(menu.Item(tr(name)).Icon(icon), keys).Clicked() {
				ui.After(act)
			}
		}
		if n.kind == groupNode {
			s.groupMenu(menu, n)
			return
		}
		if n.kind == databaseNode && s.databaseOpen(n) {
			item("Close Database Connection", lucide.Unplug, func() { s.closeDatabase(n) })
		}
		if n.kind != connectionNode {
			s.browseItems(n, item)
		}
		s.triggerItems(n, menu)
		data := n.kind == objectNode && n.of.opensData()
		switch {
		case n.kind == connectionNode && s.connected(n):
			open := slices.DeleteFunc(s.actsOn(n.at.ConnectionID), func(id string) bool { return !s.connected(s.connectionRoot(id)) })
			if showKeys(menu.Item(tr(ofSeveral("Close Connection", "Close Selected %d Connections", len(open)))).Icon(lucide.Unplug), "disconnectSidebarConnection").Clicked() {
				ui.After(func() {
					for _, id := range open {
						s.contents.disconnect(s.connectionRoot(id))
					}
					s.stale = true
				})
			}
			item("Reconnect", lucide.RefreshCw, func() { s.workspace.askReconnect(n.at.ConnectionID) })
		case n.kind == connectionNode:
			item("Open Connection", lucide.Plug, func() { s.contents.open(n, nil); s.stale = true })
		case data:
			item("View Data", lucide.TableProperties, func() { s.openData(n, false) })
			item("View in New Tab", lucide.PanelTopOpen, func() { s.openData(n, true) })
			if n.isView() {
				item("Edit View", lucide.Pencil, func() { s.openSource(n) })
			}
			if n.of == tableKind && s.workspace.changesTables(n.at) {
				item("Edit Structure", lucide.PencilRuler, func() { s.workspace.openStructure(n.request()) })
			}
		case n.kind == objectNode && n.of == eventKind:
			item("Edit Object", lucide.Pencil, func() { s.workspace.openEvent(n.at, n.object.Name, false) })
			item("View", lucide.Eye, func() { s.workspace.openEvent(n.at, n.object.Name, true) })
		case n.kind == objectNode && s.readsSource(n):
			if n.of == procedureKind || n.of == functionKind {
				item("Edit Object", lucide.Pencil, func() { s.openSource(n) }) // the same tab, as in the web client
			}
			item("View Source", lucide.FileCode, func() { s.viewSource(n) })
		}
		if n.kind == connectionNode && s.workspace.queryable(n.at) || n.kind == databaseNode || n.kind == schemaNode || data {
			keyed("New Query", lucide.FilePlus2, "newQuery", func() { s.newQuery(n) })
		}
		if s.offers(n, "defaultQuery") {
			keyed("Open Default Query", lucide.SquareTerminal, "executeSql", func() { s.workspace.openDefaultQuery(s.queriedAt(n)) })
		}
		if n.kind == connectionNode {
			s.browseItems(n, item)
		}
		if (n.kind == databaseNode || n.kind == schemaNode) && s.workspace.changesTables(n.at) {
			keyed("Create Table", lucide.Plus, "createSidebarTable", func() { s.workspace.createTable(n.at) })
		}
		if s.offers(n, "createDatabase") && (n.kind != connectionNode || s.connected(n)) {
			keyed("Create Database", lucide.Plus, "createSidebarDatabase", func() { s.workspace.createDatabase(n.at.ConnectionID) })
		}
		s.attachItem(n, item)
		if n.kind == connectionNode {
			if showKeys(menu.Item(tr("Edit Connection")).Icon(lucide.Pencil), "editSidebarConnection").Clicked() {
				ui.After(func() { s.workspace.editConnection(n.at.ConnectionID) })
			}
		}
		if ids := s.actsOn(n.at.ConnectionID); n.kind == connectionNode && len(ids) > 1 {
			item(trf("Test connections (%d)", len(ids)), lucide.Activity, func() { s.workspace.testConnections(ids) })
		}
		if n.kind != connectionNode || n.loaded {
			if showKeys(menu.Item(tr("Refresh")).Icon(lucide.RefreshCw), "refreshData").Clicked() {
				ui.After(func() { s.refresh(n) })
			}
		}
		if isTable(n) {
			item("View Structure", lucide.Columns3, func() { s.workspace.peekTable(n) })
		}
		s.databaseExportMenu(n, item)
		s.adminItems(n, menu)
		s.nacosItems(n, item)
		if _, ok := s.pinOf(n); ok {
			s.pinItem(menu, n)
		}
		if s.filters(n) {
			item("Filters...", lucide.ListFilter, func() { s.editFilter(n) })
		}
		s.visible.items(s, n, item)
		menu.Separator()
		compares := s.comparesSchema(n)
		defines := data && hasDefinitions(s.workspace.databaseType(n.at)) && !n.at.isLinked()
		place := n.kind == databaseNode || n.kind == schemaNode
		if defines || compares || s.hasDiagram(n) || s.renames(n) || place && s.offers(n, "dictionary") {
			menu.Sub(tr("Structure tools"), func(tools *ui.MenuItems) { s.structureTools(tools, n, compares, defines) }).
				Icon(lucide.FolderTree)
		}
		menu.Sub(tr("Copy"), func(copies *ui.MenuItems) {
			copies.RowHeight(24)
			copies.FontSize(13)
			s.viewClipboardItem(copies, n)
			if showKeys(copies.Item(tr("Copy Name · Name")).Icon(lucide.Copy), "copySidebarSelection").Clicked() {
				s.copyNames(n)
			}
			if n.kind == connectionNode {
				if copies.Item(tr("Copy Name · Connection ID")).Icon(lucide.Copy).Clicked() {
					_ = app.SetClipboardText(n.at.ConnectionID)
				}
			}
			if n.kind == databaseNode || n.kind == schemaNode || n.kind == objectNode {
				if copies.Item(tr("Copy Name · Full Path")).Icon(lucide.Copy).Clicked() {
					_ = app.SetClipboardText(n.path())
				}
			}
			if n.kind == connectionNode || place {
				s.connectionCopies(copies, n)
			}
			if data && !looksOnly(s.workspace.databaseType(n.at)) {
				s.copyItems(copies, n)
			}
			if place && s.workspace.changesTables(n.at) {
				s.pasteItem(copies, n, lucide.Clipboard)
			}
		}).Icon(lucide.Clipboard)
		s.declareDataTools(menu, n)
		if data && !looksOnly(s.workspace.databaseType(n.at)) {
			menu.Sub(tr("SQL and code"), func(tools *ui.MenuItems) {
				tools.RowHeight(24)
				tools.FontSize(13)
				if n.of == tableKind { // not views
					s.askItem(tools, n, s.several(n, hasRows))
					menuItem(tools, "Generate model", lucide.CodeXml, func() { s.workspace.generateModel(n) })
				}
				s.statementItems(tools, n)
				s.historyItems(tools, n)
			}).Icon(lucide.CodeXml)
		}
		switch {
		case place:
			s.placeSettings(menu, n)
		case data:
			s.objectSettings(menu, n)
		case n.kind == objectNode:
			s.moveItem(menu, n)
		case n.kind == connectionNode:
			menu.Sub(tr("Connection management"), func(manage *ui.MenuItems) { s.declareManagement(manage, n) }).Icon(lucide.Settings2)
			s.connectionTools(menu, n)
		}
		if n.kind == schemaNode {
			s.templateItem(menu, n)
		}
		s.pluginItems(menu, n)
		if s.droppable(n) || n.kind == connectionNode {
			menu.Separator()
			menu.Sub(tr("Dangerous operations"), func(dangers *ui.MenuItems) { s.declareDangers(dangers, n) }).
				Icon(lucide.TriangleAlert).Destructive()
		}
	}
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		if s.selected != n {
			s.selected, s.used = n, true
			ui.Canvas().RequestFrame()
		}
		menu.RowHeight(24)
		menu.FontSize(13)
		if scope := menuScopeOf(n); scope != "" {
			s.declareLaidOut(menu, scope, grouped)
			return
		}
		grouped(menu)
	})
}

// groupMenu is that of the tables, the views or another kind of what a database or a schema has.
func (s *sidebar) groupMenu(menu *ui.MenuItems, n *treeNode) {
	item := func(name string, icon gfx.Icon, act func()) { menuItem(menu, name, icon, act) }
	s.viewClipboardItem(menu, n)
	s.browseItems(n, item)
	changes := s.holdsTables(n) && s.workspace.changesTables(n.at)
	if changes {
		if showKeys(menu.Item(tr("Create Table")).Icon(lucide.Plus), "createSidebarTable").Clicked() {
			ui.After(func() { s.workspace.createTable(n.at) })
		}
	}
	s.templateItem(menu, n)
	s.groupsItems(menu, n)
	if changes {
		s.pasteItem(menu, n, lucide.Clipboard)
	}
	s.declareDataTools(menu, n)
	if n.of.opensData() {
		item("Expand All", lucide.ChevronsDown, func() { s.contents.loadAll(n) })
	}
	if s.filters(n) {
		item("Filters...", lucide.ListFilter, func() { s.editFilter(n) })
	}
	if showKeys(menu.Item(tr("Refresh")).Icon(lucide.RefreshCw), "refreshData").Clicked() {
		ui.After(func() { s.refresh(n) })
	}
}

// structureTools are the entries about what a node is made of.
func (s *sidebar) structureTools(tools *ui.MenuItems, n *treeNode, compares, defines bool) {
	tools.RowHeight(24)
	tools.FontSize(13)
	w, view := s.workspace, n.isView()
	if view && defines && tools.Item(tr("View Source")).Icon(lucide.CodeXml).Clicked() {
		ui.After(func() { s.viewSource(n) })
	}
	if defines && showKeys(tools.Item(tr("View DDL")).Icon(lucide.FileCode), "viewTableDdl").Clicked() {
		ui.After(func() {
			if n.kind == objectNode && n.of.opensData() && n.of != collectionKind {
				s.viewDDL(n)
				return
			}
			s.openSource(n)
		})
	}
	place := n.kind == databaseNode || n.kind == schemaNode
	if place {
		s.placeTools(tools, n)
	}
	if s.renames(n) && tools.Item(tr("Rename")).Icon(lucide.Pencil).Keys(0, "f2").Clicked() {
		ui.After(func() { w.renameObject(n.request()) })
	}
	if s.hasDiagram(n) && tools.Item(tr("View Diagram")).Icon(lucide.Workflow).Clicked() {
		ui.After(func() { s.openDiagram(n) })
	}
	if place && s.offers(n, "diagram") {
		menuItem(tools, "Documentation", lucide.BookOpen, func() { w.openDocumentation(n.at) })
	}
	if compares {
		s.compareMenu(tools, n)
	}
	if place && s.offers(n, "dictionary") {
		s.dictionaryItem(tools, n, nil)
	}
	if defines && !looksOnly(w.databaseType(n.at)) {
		s.structureItems(tools, n)
	}
}

// objectSettings are the entries that arrange a table or a view.
func (s *sidebar) objectSettings(menu *ui.MenuItems, n *treeNode) {
	if _, ok := n.scopeOf(); !ok {
		return
	}
	title := "Table management"
	if n.isView() {
		title = "View management"
	}
	menu.Sub(tr(title), func(menu *ui.MenuItems) {
		menu.RowHeight(24)
		menu.FontSize(13)
		s.moveEntries(menu, n, trIn("connectionGroup.moveToGroup", "Move to Group")+" · ")
		if n.isView() {
			menuItem(menu, "Change open mode", lucide.Settings2, func() {
				s.workspace.settings.section = navigationSettings
				s.workspace.openSettings()
			})
		}
	}).Icon(lucide.Settings2)
}

// isView reports whether a node is a view, with its rows kept or not.
func (n *treeNode) isView() bool {
	return n.kind == objectNode && (n.of == viewKind || n.of == materializedViewKind)
}

func (s *sidebar) declareDangers(menu *ui.MenuItems, n *treeNode) {
	menu.RowHeight(24)
	menu.FontSize(13)
	if n.kind == connectionNode {
		ids := s.actsOn(n.at.ConnectionID)
		if menu.Item(tr(ofSeveral("Delete Connection", "Delete Selected %d Connections", len(ids)))).Icon(lucide.Trash2).Keys(0, "delete").Destructive().Clicked() {
			ui.After(func() { s.workspace.deleteConnections(ids) })
		}
		return
	}
	nodes := []*treeNode{n}
	if n.kind == objectNode {
		nodes = s.sameKind(n, s.droppable)
		if !slices.ContainsFunc(nodes, func(other *treeNode) bool { return !isTable(other) }) {
			if s.entries(n.at.ConnectionID).Truncates && menu.Item(ofSeveral("Truncate Table", "Truncate selected (%d)", len(nodes))).Icon(lucide.Scissors).Destructive().Clicked() {
				ui.After(func() { s.alter(nodes, truncateAction) })
			}
			if menu.Item(ofSeveral("Empty Table", "Empty selected (%d)", len(nodes))).Icon(lucide.Eraser).Destructive().Clicked() {
				ui.After(func() { s.alter(nodes, emptyAction) })
			}
		}
	}
	if s.changesEachTable(n) {
		for _, drop := range []bool{false, true} {
			label, icon := "Empty all table data", lucide.Eraser
			if drop {
				label, icon = "Drop all tables", lucide.Trash2
			}
			if menu.Item(tr(label)).Icon(icon).Destructive().Clicked() {
				ui.After(func() { s.workspace.changeEachTable(n.at, drop) })
			}
		}
	}
	if menu.Item(ofSeveral(n.dropTitle(), "Drop selected (%d)", len(nodes))).Icon(lucide.Trash2).Keys(0, "delete").Destructive().Clicked() {
		ui.After(func() { s.drop(n) })
	}
}

// droppable reports whether the core writes the statement that drops what the node is.
func (s *sidebar) droppable(n *treeNode) bool {
	if s.isMongo(n) {
		return s.mongoDroppable(n)
	}
	if s.hasVectors(n) {
		return s.vectorsDroppable(n)
	}
	if looksOnly(s.workspace.databaseType(n.at)) || n.at.isLinked() {
		return false
	}
	return n.kind == objectNode && n.of.hasSource() || (n.kind == databaseNode || n.kind == schemaNode) && s.offers(n, "drop")
}

func (s *sidebar) drop(n *treeNode) {
	if looksOnly(s.workspace.databaseType(n.at)) {
		return
	}
	if !s.dropMongo(n) && !s.dropVectors(n) && !s.dropPlace(n) {
		s.alter(s.sameKind(n, s.droppable), dropAction)
	}
}

// alter asks before it drops, truncates or empties objects.
func (s *sidebar) alter(nodes []*treeNode, action alterAction) {
	requests := make([]objectRequest, len(nodes))
	for i, n := range nodes {
		requests[i] = n.request()
	}
	s.workspace.alterObjects(fromSidebar, requests, action, func() {
		if action == dropAction {
			s.objects.clear()
			if slices.Contains(nodes, s.selected) {
				s.selected = nil
			}
		}
	})
}

var dropNames = map[objectKind]string{
	tableKind: "Table", viewKind: "View", materializedViewKind: "Materialized View", procedureKind: "Procedure",
	functionKind: "Function", sequenceKind: "Sequence", triggerKind: "Trigger", eventKind: "Event",
}

func (n *treeNode) dropTitle() string {
	switch n.kind {
	case databaseNode:
		return tr("Drop Database")
	case schemaNode:
		return tr("Drop Schema")
	}
	return tr("Drop " + dropNames[n.of])
}

// looksOnly reports whether the tables of a type of server are only looked at: what is in them
// can be read, and the server has no statement to change or to drop them as tables.
func looksOnly(databaseType string) bool {
	return databaseType == "neo4j" || databaseType == "nebula" || databaseType == "victoriametrics"
}

// hasDefinitions reports whether there is a statement that makes the tables of a server.
func hasDefinitions(databaseType string) bool {
	return databaseType != "neo4j" && databaseType != "victoriametrics"
}
