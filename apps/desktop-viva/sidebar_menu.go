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
	if n.kind == moreNode || n.kind == mqNode || n.kind == overviewNode { // the web client has no menu for the last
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
	if s.declareElasticMenu(row, n) {
		return
	}
	if s.declareItemsMenu(row, n) || s.declareVectorMenu(row, n) {
		return
	}
	if s.declareMongoMenu(row, n) {
		return
	}
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		if s.selected != n {
			s.selected, s.used = n, true
			ui.Canvas().RequestFrame()
		}
		menu.RowHeight(24)
		menu.FontSize(13)
		item := func(name string, icon gfx.Icon, act func()) {
			if menu.Item(tr(name)).Icon(icon).Clicked() {
				ui.After(act)
			}
		}
		s.browseItems(n, item)
		s.triggerItems(n, menu)
		data := n.kind == objectNode && n.of.opensData()
		switch {
		case n.kind == connectionNode && s.connected(n):
			open := slices.DeleteFunc(s.actsOn(n.at.ConnectionID), func(id string) bool { return !s.connected(s.connectionRoot(id)) })
			if menu.Item(tr(ofSeveral("Close Connection", "Close Selected %d Connections", len(open)))).Icon(lucide.Unplug).Keys(ui.Primary|gfx.ModifierShift, "e").Clicked() {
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
			item("View in New Tab", lucide.Table, func() { s.openData(n, true) })
			if n.of == tableKind && s.workspace.changesTables(n.at) {
				item("Edit Table Structure", lucide.PencilRuler, func() { s.workspace.openStructure(n.request()) })
			}
		case n.kind == objectNode && n.of.hasSource():
			item("View Source", lucide.FileCode, func() { s.openSource(n) })
		}
		if n.kind == connectionNode && s.workspace.queryable(n.at) || n.kind == databaseNode || n.kind == schemaNode || data {
			item("New Query", lucide.FilePlus2, func() { s.newQuery(n) })
		}
		if s.holdsTables(n) && s.workspace.changesTables(n.at) {
			item("Create Table", lucide.Plus, func() { s.workspace.createTable(n.at) })
		}
		if n.kind == connectionNode {
			if menu.Item(tr("Edit Connection")).Icon(lucide.Pencil).Keys(ui.Primary, "e").Clicked() {
				ui.After(func() { s.workspace.editConnection(n.at.ConnectionID) })
			}
		}
		if ids := s.actsOn(n.at.ConnectionID); n.kind == connectionNode && len(ids) > 1 {
			item(trf("Test connections (%d)", len(ids)), lucide.Activity, func() { s.workspace.testConnections(ids) })
		}
		if n.kind != connectionNode || n.loaded {
			if menu.Item(tr("Refresh")).Icon(lucide.RefreshCw).Keys(0, "f5").Clicked() {
				ui.After(func() { s.refresh(n) })
			}
		}
		s.databaseExportMenu(n, item)
		s.adminItems(n, menu)
		s.nacosItems(n, item)
		if _, ok := s.pinOf(n); ok {
			s.pinItem(menu, n)
		}
		menu.Separator()
		compares := s.comparesSchema(n)
		defines := data && hasDefinitions(s.workspace.databaseType(n.at))
		if defines || compares || s.hasDiagram(n) {
			menu.Sub(tr("Structure tools"), func(tools *ui.MenuItems) {
				tools.RowHeight(24)
				tools.FontSize(13)
				if compares {
					s.compareMenu(tools, n)
				}
				if s.renames(n) && tools.Item(tr("Rename")).Icon(lucide.Pencil).Keys(0, "f2").Clicked() {
					ui.After(func() { s.workspace.renameObject(n.request()) })
				}
				if s.hasDiagram(n) && tools.Item(tr("View Diagram")).Icon(lucide.Workflow).Clicked() {
					ui.After(func() { s.openDiagram(n) })
				}
				if defines && tools.Item(tr("View DDL")).Icon(lucide.FileCode).Keys(ui.Primary|gfx.ModifierShift, "d").Clicked() {
					ui.After(func() { s.openSource(n) })
				}
			}).Icon(lucide.ListTree)
		}
		menu.Sub(tr("Copy"), func(copies *ui.MenuItems) {
			copies.RowHeight(24)
			copies.FontSize(13)
			if copies.Item(tr("Copy Name · Name")).Icon(lucide.Copy).Keys(ui.Primary, "c").Clicked() {
				_ = app.SetClipboardText(n.copyName())
			}
			if n.kind == connectionNode {
				if copies.Item(tr("Copy Name · Connection ID")).Icon(lucide.Copy).Clicked() {
					_ = app.SetClipboardText(n.at.ConnectionID)
				}
				s.workspace.declareCopies(copies, n.at.ConnectionID)
			}
			if n.kind == databaseNode || n.kind == schemaNode || n.kind == objectNode {
				if copies.Item(tr("Copy Name · Full Path")).Icon(lucide.Copy).Clicked() {
					_ = app.SetClipboardText(n.path())
				}
			}
		}).Icon(lucide.Clipboard)
		if n.kind == databaseNode {
			s.moveItem(menu, n)
		}
		if n.kind == connectionNode {
			menu.Sub(tr("Connection management"), func(manage *ui.MenuItems) { s.declareManagement(manage, n) }).Icon(lucide.Settings2)
		}
		s.declareDataTools(menu, n)
		if s.droppable(n) || n.kind == connectionNode {
			menu.Separator()
			menu.Sub(tr("Dangerous operations"), func(dangers *ui.MenuItems) { s.declareDangers(dangers, n) }).
				Icon(lucide.TriangleAlert).Destructive()
		}
	})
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
	if n.of == tableKind {
		if menu.Item(tr("Truncate Table")).Icon(lucide.Scissors).Destructive().Clicked() {
			ui.After(func() { s.alter(n, truncateAction) })
		}
		if menu.Item(tr("Empty Table")).Icon(lucide.Eraser).Destructive().Clicked() {
			ui.After(func() { s.alter(n, emptyAction) })
		}
	}
	if menu.Item(tr(n.dropTitle())).Icon(lucide.Trash2).Keys(0, "delete").Destructive().Clicked() {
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
	if looksOnly(s.workspace.databaseType(n.at)) {
		return false
	}
	return n.kind == objectNode && n.of.hasSource() || (n.kind == databaseNode || n.kind == schemaNode) && s.administered(n) || n.kind == databaseNode && s.workspace.databaseType(n.at) == "mysql"
}

func (s *sidebar) drop(n *treeNode) {
	if looksOnly(s.workspace.databaseType(n.at)) {
		return
	}
	if !s.dropMongo(n) && !s.dropVectors(n) && !s.dropPlace(n) {
		s.alter(n, dropAction)
	}
}

var dropNames = map[objectKind]string{
	tableKind: "Table", viewKind: "View", materializedViewKind: "Materialized View", procedureKind: "Procedure",
	functionKind: "Function", sequenceKind: "Sequence",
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

// dangerDialog asks before a statement that cannot be undone, and shows the statement.
type dangerDialog struct {
	open    bool
	node    *treeNode
	action  alterAction
	cascade bool
	sql     string
	title   string
	message string
	failure string
	running bool
}

// alter asks for confirmation of an action, once the core has written its statement.
func (s *sidebar) alter(n *treeNode, action alterAction) {
	dialog := dangerDialog{open: true, node: n, action: action}
	switch action {
	case truncateAction:
		dialog.title = tr("Truncate Table")
		dialog.message = trf(`Are you sure you want to truncate "%s"? This will remove all rows.`, n.label)
	case emptyAction:
		dialog.title = tr("Empty Table")
		dialog.message = trf(`Are you sure you want to delete all data from "%s"?`, n.label)
	default:
		dialog.title = n.dropTitle()
		dialog.message = trf("Are you sure you want to drop "+lowerFirst(dropNames[n.of])+` "%s"?`, n.label)
		if n.of == tableKind {
			dialog.message = trf(`Are you sure you want to drop "%s"? This will permanently delete the table and all its data.`, n.label)
		}
	}
	s.writeAlter(dialog)
}

func lowerFirst(name string) string { return string(name[0]+'a'-'A') + name[1:] }

// writeAlter shows a dialog with the statement for what it is about to do.
func (s *sidebar) writeAlter(dialog dangerDialog) {
	n := dialog.node
	request := alterRequest{objectRequest: n.request(), Action: dialog.action, Cascade: dialog.cascade}
	s.ask(n, "tree.alter", request, func(sql string) {
		dialog.sql = sql
		s.danger = dialog
	})
}

func (d *dangerDialog) declare(s *sidebar) {
	if !d.open {
		return
	}
	ui.Key("danger")
	ui.Part("cancel")
	cancelID := ui.ID()
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: tr(d.title), icon: &lucide.TriangleAlert, danger: true, width: 480, focus: cancelID}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Wrap(tr(d.message)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			if d.offersCascade(s) {
				d.declareCascade(s)
			}
			ui.Column().FillWidth().Radius(6).Background(muted).Pad(12).Children(func() {
				ui.Wrap(d.sql).FontSize(12).Mono().Color(ink).FillWidth()
			})
			if d.failure != "" {
				ui.Wrap(d.failure).FontSize(12).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		confirmed = enabled(textButton(tr(d.title), dangerButton, nil), !d.running).Clicked()
	})
	if confirmed {
		ui.After(func() { d.execute(s) })
	} else if cancel || dismissed || closed {
		d.open = false
	}
}

func (d *dangerDialog) offersCascade(s *sidebar) bool {
	return d.node.of == tableKind && d.action != emptyAction && s.contents.profiles[d.node.at.ConnectionID].Cascades
}

func (d *dangerDialog) declareCascade(s *sidebar) {
	hint := "Also drop dependent objects such as views. Leave off to use PostgreSQL's default RESTRICT behavior."
	if d.action == truncateAction {
		hint = "Also truncate tables that reference this table through foreign keys. Leave off to use PostgreSQL's default RESTRICT behavior."
	}
	ui.Column().FillWidth().Radius(6).Border(1, hairline).PadX(12).PadY(8).Children(func() {
		cascade := d.cascade
		if ui.Checkbox(&cascade, tr("Use CASCADE")).Disabled(d.running).Changed() {
			dialog := *d
			dialog.cascade = cascade
			ui.After(func() { s.writeAlter(dialog) })
		}
		ui.Wrap(tr(hint)).FontSize(12).LineHeight(20).Color(mutedInk).PadLeft(22)
	})
}

// execute runs the confirmed statement as it was shown, and lists the group again when
// an object is gone.
func (d *dangerDialog) execute(s *sidebar) {
	dialog := *d
	s.workspace.guardChange(dialog.node.at, fromSidebar, dialog.sql, func() { d.run(s, dialog) })
}

func (d *dangerDialog) run(s *sidebar, dialog dangerDialog) {
	d.running, d.failure = true, ""
	s.workspace.background.run(func() func() {
		err := s.workspace.core.runStatement(dialog.node.at, dialog.sql, dialog.node.label)
		return func() {
			s.workspace.historyChanged()
			d.running = false
			if err != nil {
				d.failure = err.Error()
				return
			}
			d.open = false
			if dialog.action == dropAction {
				if s.selected == dialog.node {
					s.selected = nil
				}
				s.refresh(dialog.node.parent)
			}
		}
	})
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
