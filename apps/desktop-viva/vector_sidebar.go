package main

import (
	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// vectorProducts are the databases that search vectors. Only Milvus has databases, which
// its collections are below; the others have them right below the connection.
var vectorProducts = map[string]string{"qdrant": "Qdrant", "milvus": "Milvus", "weaviate": "Weaviate", "chromadb": "ChromaDB"}

var vectorIcon = nodeIcon{&lucide.TableProperties, cyan400}

func (o *treeObject) holdsVectors() bool { return o.TableType == "VECTORS" }

func (s *sidebar) hasVectors(n *treeNode) bool {
	return n.kind != connectionGroupNode && vectorProducts[s.workspace.databaseType(n.at)] != ""
}

// declareVectorMenu is the menu of what is in such a connection, and reports whether the
// node is of one.
func (s *sidebar) declareVectorMenu(row ui.Box, n *treeNode) bool {
	if n.kind != databaseNode && n.kind != objectNode || !s.hasVectors(n) {
		return false
	}
	w := s.workspace
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		if s.selected != n {
			s.selected = n
			ui.Canvas().RequestFrame()
		}
		menu.RowHeight(24)
		menu.FontSize(13)
		item := func(name string, icon gfx.Icon, act func()) ui.MenuItem {
			item := menu.Item(tr(name)).Icon(icon)
			if item.Clicked() {
				ui.After(act)
			}
			return item
		}
		s.pinItem(menu, n)
		name := "Drop Database"
		if n.kind == databaseNode {
			showKeys(item("New Query", lucide.FilePlus2, func() { s.newQuery(n) }), "newQuery")
			s.defaultItem(menu, n)
		} else {
			name = "Drop Collection"
			item("Copy Name", lucide.Copy, func() { _ = app.SetClipboardText(n.copyName()) }).Keys(ui.Primary, "c")
			menu.Separator()
			item("View Data", lucide.TableProperties, func() { s.openData(n, false) })
			showKeys(item("New Query", lucide.FilePlus2, func() { s.newQuery(n) }), "newQuery")
			if s.vectorsDroppable(n) {
				item("Rename", lucide.Pencil, func() { w.renameVectors(n.request()) }).Keys(0, "f2")
			}
		}
		if s.vectorsDroppable(n) {
			menu.Separator()
			item(name, lucide.Trash2, func() { s.drop(n) }).Keys(0, "delete").Destructive()
		}
	})
	return true
}

// vectorsDroppable reports whether the node is something of Milvus that can be dropped. The
// database a connection opens with has to stay, and so has the one every server has.
func (s *sidebar) vectorsDroppable(n *treeNode) bool {
	w := s.workspace
	if w.databaseType(n.at) != "milvus" || w.readOnlyNow(n.at.ConnectionID) {
		return false
	}
	return n.kind == objectNode || n.kind == databaseNode && n.at.Database != "default" && n.at.Database != w.connection(n.at.ConnectionID).Database
}

// vectorChange is a change of the menus; see vectors.rs.
type vectorChange struct {
	target
	Action  string `json:"action"`
	Name    string `json:"name,omitempty"`
	NewName string `json:"newName,omitempty"`
}

// shell is the request the change is.
func (c vectorChange) shell() string {
	body := requestBody{{"dbName", c.Database}}
	path := "databases/drop"
	switch c.Action {
	case "dropCollection":
		path, body = "collections/drop", append(body, requestMember{"collectionName", c.Name})
	case "renameCollection":
		path, body = "collections/rename", append(body, requestMember{"collectionName", c.Name}, requestMember{"newCollectionName", c.NewName})
	}
	text, _ := plainJSON(body) // it has nothing that cannot be written
	return "POST /v2/vectordb/" + path + "\n" + string(text)
}

// changeVectors makes a change, and hands why it failed to done.
func (w *workspace) changeVectors(change vectorChange, done func(err error)) {
	w.guardMongo(change.target, fromSidebar, change.shell(), func() {
		w.background.run(func() func() {
			err := w.core.call("vectors.change", change, new(any))
			return func() {
				w.metadata.forget(change.ConnectionID)
				done(err)
			}
		})
	})
}

func (s *sidebar) dropVectors(n *treeNode) bool {
	if !s.hasVectors(n) {
		return false
	}
	w := s.workspace
	change := vectorChange{target: n.at, Action: "dropDatabase"}
	question := mongoQuestion{title: "Drop Database", action: "Drop Database", language: "milvus",
		message: trf(`Are you sure you want to drop database "%s"? This will permanently delete the database and all its data.`, n.at.Database)}
	above, dropped := target{ConnectionID: n.at.ConnectionID}, trf(`Database "%s" dropped`, n.at.Database)
	if n.kind == objectNode {
		change.Action, change.Name = "dropCollection", n.object.Name
		question.title, question.action = "Drop Collection", "Drop Collection"
		question.message = trf(`Are you sure you want to drop collection "%s"? This will permanently delete the collection and all its documents.`, n.object.Name)
		above, dropped = n.at, trf(`Collection "%s" dropped`, n.object.Name)
	}
	question.shell = change.shell()
	question.agreed = func() {
		w.changeVectors(change, func(err error) {
			if err == nil && change.Name == "" {
				w.closeTabsAt(change.target)
			}
			w.changedCollections(above, dropped, err)
		})
	}
	w.mongo.question.ask(question)
	return true
}

func (w *workspace) renameVectors(object objectRequest) {
	form := &w.admin.name
	*form = nameForm{open: true, title: "Rename Object", hint: "New name", action: "Rename", width: 420, before: object.Name, value: object.Name, submit: func(name string) {
		w.changeVectors(vectorChange{target: object.target, Action: "renameCollection", Name: object.Name, NewName: name}, func(err error) {
			if err != nil {
				form.failure = err.Error()
				return
			}
			form.open = false
			w.changedCollections(object.target, trf(`"%s" renamed to "%s"`, object.Name, name), nil)
		})
	}}
}
