package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// browsable reports whether the node stands for objects that the object browser lists.
func (n *treeNode) browsable() bool {
	switch n.kind {
	case schemaNode:
		return true
	case groupNode:
		return n.of != sequenceKind && n.of != typeObjectKind && slices.Contains(browserKinds, n.of)
	}
	return false
}

// hasDatabases reports whether a connection has databases to browse.
func (s *sidebar) hasDatabases(n *treeNode) bool {
	kind := s.workspace.databaseType(n.at)
	return !speaksElastic(kind) && !s.workspace.isQueue(n.at) && !s.isNacos(n) && !s.hasVectors(n) && kind != pluginDatabase && !slices.Contains(otherStores, kind) &&
		!slices.Contains([]string{meiliStore, hbaseStore, "consul", "etcd", "zookeeper"}, kind)
}

// browseItems are the entries of the menu of a node that open a browser.
func (s *sidebar) browseItems(n *treeNode, item func(name string, icon gfx.Icon, act func())) {
	if n.kind == connectionNode && s.connected(n) && s.hasDatabases(n) {
		item("Browse Databases", lucide.Database, func() { s.workspace.openDatabases(n.at.ConnectionID) })
	}
	browse := n.browsable() || n.kind == databaseNode && !s.contents.profiles[n.at.ConnectionID].Schemas
	if browse {
		item("Browse Objects", lucide.TableProperties, func() {
			s.workspace.openObjects(n.at, map[bool]objectKind{true: n.of}[n.kind == groupNode])
		})
	}
	if n.kind == objectNode && n.of == procedureKind && callsRoutines(s.workspace.databaseType(n.at)) {
		item("Execute Procedure", lucide.Play, func() { s.workspace.executeRoutine(n.request()) })
	}
}

// openObject shows the rows of a table, as a click on it in the tree does.
func (s *sidebar) openObject(at target, object treeObject) {
	s.openData(&treeNode{kind: objectNode, of: object.Kind, label: object.Name, at: at, object: object}, false)
}

// locateObject selects an object in the tree, opening what is around it.
func (s *sidebar) locateObject(at target, object treeObject) {
	if s.workspace.panes.layout.SidebarHidden {
		s.workspace.showSidebar(true)
	}
	i := slices.IndexFunc(s.contents.roots, func(root *treeNode) bool { return root.at.ConnectionID == at.ConnectionID })
	if i >= 0 {
		s.field.SetText("")
		s.locateIn(s.contents.roots[i], at, object)
	}
}

// schemaChanged lists what is in a schema or a database again, as far as it is open.
func (s *sidebar) schemaChanged(at target) {
	for _, root := range s.contents.roots {
		if root.at.ConnectionID != at.ConnectionID || !root.loaded {
			continue
		}
		node := root
		if at.Database != "" {
			if database := root.find(databaseNode, at.Database); database != nil {
				node = database
			}
		}
		if at.Schema != "" {
			if schema := node.find(schemaNode, at.Schema); schema != nil {
				node = schema
			}
		}
		if node.loaded {
			s.contents.refresh(node)
			s.stale = true
		}
	}
}

// trigger names the trigger a detail of a table stands for.
func (n *treeNode) trigger() (objectRequest, bool) {
	if n.kind != detailNode || n.of != triggerKind {
		return objectRequest{}, false
	}
	return objectRequest{target: n.at, Name: n.label[:strings.LastIndex(n.label, " (")], Kind: triggerKind, Table: n.object.Name}, true
}

// triggerItems are the entries of the menu of a trigger.
func (s *sidebar) triggerItems(n *treeNode, menu *ui.MenuItems) {
	trigger, ok := n.trigger()
	if !ok {
		return
	}
	w := s.workspace
	if menu.Item(tr("View Source")).Icon(lucide.CodeXml).Clicked() {
		ui.After(func() { w.openSource(trigger, n.label) })
	}
	if menu.Item(tr("Drop Trigger")).Icon(lucide.Trash2).Destructive().Clicked() {
		ui.After(func() {
			w.changes.ask(w, changeQuestion{
				at: n.at, source: fromSidebar, subject: trigger.Name, title: tr("Drop Trigger"), action: tr("Drop Trigger"),
				message: trf(`Are you sure you want to drop "%s" from "%s"?`, trigger.Name, trigger.Table),
				write: func() ([]string, error) {
					var sql string
					err := w.core.call("tree.alter", alterRequest{objectRequest: trigger, Action: dropAction}, &sql)
					return []string{sql}, err
				},
				done: w.changed(trf(`"%s" dropped`, trigger.Name), func() { s.refresh(n.parent) }),
			})
		})
	}
	menu.Separator()
}
