package main

import (
	"slices"
	"strings"
)

// openedObject is a tab the sidebar opened on an object, so that opening the object
// again shows the tab, and the tab can be located in the tree.
type openedObject struct {
	tab    *queryTab
	at     target
	object treeObject
}

func (s *sidebar) openTab(n *treeNode, title, sql string) {
	s.keepOpened(n, s.workspace.openQuery(title, n.at, sql))
}

func (s *sidebar) keepOpened(n *treeNode, tab *queryTab) {
	s.opened = slices.DeleteFunc(s.opened, func(opened openedObject) bool { return !slices.Contains(s.workspace.queryTabs(), opened.tab) })
	s.opened = append(s.opened, openedObject{tab, n.at, n.object})
}

// remember is keepOpened for a tab of an earlier run, or one that was closed.
func (s *sidebar) remember(tab *queryTab, object *treeObject) {
	if object != nil {
		s.opened = append(s.opened, openedObject{tab, tab.at, *object})
	}
}

// openedOn is the object tab was opened on, or nil.
func (s *sidebar) openedOn(tab *queryTab) *treeObject {
	for i := range s.opened {
		if s.opened[i].tab == tab {
			object := s.opened[i].object
			return &object
		}
	}
	return nil
}

// ask runs a method that returns SQL and hands it to show. A failure is shown at the
// node.
func (s *sidebar) ask(n *treeNode, method string, params any, show func(sql string)) {
	n.failure = ""
	s.workspace.background.run(func() func() {
		var sql string
		err := s.contents.call(method, params, &sql)
		return func() {
			if err != nil {
				n.failure = err.Error()
				return
			}
			show(sql)
		}
	})
}

// openData shows the rows of a table. another opens a second tab on it.
func (s *sidebar) openData(n *treeNode, another bool) {
	if !another {
		for _, opened := range s.opened {
			same := opened.tab.kind() == dataKind && opened.at == n.at && opened.object.Name == n.object.Name && opened.object.Kind == n.object.Kind
			if same && slices.Contains(s.workspace.queryTabs(), opened.tab) {
				s.workspace.activate(opened.tab)
				if t := opened.tab.table; t != nil && t.waiting { // the tab is of the last session
					t.open()
				}
				return
			}
		}
	}
	if n.object.holdsVectors() {
		s.workspace.openVectors(n.request())
		return
	}
	if s.workspace.databaseType(n.at) == hbaseStore {
		s.workspace.openHBase(n.at, n.object.Name, another)
		return
	}
	if n.of == collectionKind {
		s.workspace.openDocuments(n.request(), another)
		return
	}
	s.keepOpened(n, s.workspace.openTable(n.request(), ""))
}

// readsSource reports whether the statement that creates an object can be shown. That
// of a type only Oracle and those like it have.
func (s *sidebar) readsSource(n *treeNode) bool {
	if n.of == typeObjectKind || n.of == "TYPE_BODY" {
		return slices.Contains([]string{"oracle", "oceanbase-oracle", "dameng", "xugu"}, s.workspace.databaseType(n.at))
	}
	return n.of.hasSource()
}

func (s *sidebar) openSource(n *treeNode) { s.showSource(n, true) }

// viewSource is openSource for a source that is to be read, which a dialog keeps from
// being changed until asked.
func (s *sidebar) viewSource(n *treeNode) { s.showSource(n, false) }

func (s *sidebar) showSource(n *treeNode, editing bool) {
	if n.of != tableKind {
		if prefs.SourceOpenMode == openInDialog {
			s.source.show(s.workspace, n.request(), n.label, editing)
		} else {
			s.workspace.openSource(n.request(), n.label)
		}
		return
	}
	n.failure = ""
	s.workspace.tableDDL(n.request(), func(sql string, err error) {
		if err != nil {
			n.failure = err.Error()
			return
		}
		s.openTab(n, trf("DDL - %s", n.label), sql)
	})
}

func (s *sidebar) newQuery(n *treeNode) {
	if n.kind == objectNode && n.of.opensData() && n.of != collectionKind {
		s.ask(n, "tree.select", n.request(), func(sql string) { s.openTab(n, "", sql) })
		return
	}
	at := n.at
	if n.kind == connectionNode {
		if connection := s.workspace.connection(at.ConnectionID); connection != nil {
			at.Database = connection.Database
		}
	}
	s.workspace.openQuery("", at, "")
}

// locateTab selects what the active tab is on, opening what is around it.
func (s *sidebar) locateTab() {
	if tab := s.workspace.tab(); tab != nil {
		s.locate(tab)
	} else if page := s.workspace.page(); page != nil {
		s.locateObject(page.place(), treeObject{})
	}
}

// reveal selects a connection, a database or a schema and opens what is in it.
func (s *sidebar) reveal(w *workspace, at target) {
	if w.panes.layout.SidebarHidden {
		w.showSidebar(true)
	}
	i := slices.IndexFunc(s.contents.roots, func(root *treeNode) bool { return root.at.ConnectionID == at.ConnectionID })
	if i < 0 {
		return
	}
	s.field.SetText("")
	if at.Database == "" {
		root := s.contents.roots[i]
		s.selected, s.shown, s.flash, s.stale = root, root, flash{node: root}, true
		s.contents.open(root, nil)
		return
	}
	s.locateIn(s.contents.roots[i], at, treeObject{})
}

func (s *sidebar) locate(tab *queryTab) {
	at, object := tab.at, treeObject{}
	for _, opened := range s.opened {
		if opened.tab == tab {
			at, object = opened.at, opened.object
		}
	}
	i := slices.IndexFunc(s.contents.roots, func(root *treeNode) bool { return root.at.ConnectionID == at.ConnectionID })
	if i < 0 {
		return
	}
	s.field.SetText("")
	s.groups.layout.reveal(at.ConnectionID)
	s.arranged()
	s.locateIn(s.contents.roots[i], at, object)
}

// locateIn goes one level further down to the object, or to the schema or database it
// would be in, and marks the node where there is no further.
func (s *sidebar) locateIn(n *treeNode, at target, object treeObject) {
	s.revealDatabase(at)
	s.revealObject(n)
	s.selected, s.shown, s.flash = n, n, flash{node: n}
	s.stale = true
	child := func() *treeNode {
		switch n.kind {
		case connectionNode:
			if at.Schema != "" && at.Schema == at.Database {
				if schema := n.find(schemaNode, at.Schema); schema != nil {
					return schema
				}
			}
			if database := n.find(redisNode, at.Database); database != nil {
				return database
			}
			if namespace := n.find(namespaceNode, at.Database); namespace != nil {
				return namespace
			}
			return n.find(databaseNode, at.Database)
		case databaseNode:
			if at.Schema != "" {
				return n.find(schemaNode, at.Schema)
			}
			if object.Kind == collectionKind {
				return n.find(objectNode, object.Name)
			}
			return n.find(groupNode, groupLabels[object.Kind])
		case schemaNode:
			return n.find(groupNode, groupLabels[object.Kind])
		case groupNode:
			return n.find(objectNode, object.Name)
		}
		return nil
	}
	if n.kind == redisNode || n.kind == keysNode || n.kind == namespaceNode || n.kind == objectNode || n.kind == databaseNode && at.Schema == "" && object.Name == "" || n.kind == schemaNode && object.Name == "" {
		return
	}
	s.contents.open(n, func() {
		if next := child(); next != nil {
			s.locateIn(next, at, object)
		}
	})
}

// copyName is the name Copy Name puts on the clipboard: of a group, what it is in.
func (n *treeNode) copyName() string {
	switch n.kind {
	case groupNode:
		if n.at.Schema != "" {
			return n.at.shownSchema()
		}
		return n.at.Database
	case detailGroupNode, partitionsNode:
		return n.object.Name
	case detailNode:
		if n.of == columnDetail || n.of == partitionDetail || n.of == subpartitionDetail {
			return n.columnName()
		}
	}
	return n.label
}

// path is the full path of a node: the connection and what is around the object.
func (n *treeNode) path() string {
	parts := []string{n.connection().label, n.at.Database}
	if n.at.Schema != "" && n.at.Schema != n.at.Database {
		parts = append(parts, n.at.shownSchema())
	}
	if n.kind == objectNode {
		parts = append(parts, n.object.Name)
	}
	return strings.Join(parts, ".")
}
