package main

import (
	"errors"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// applyChange writes the statement of a change and runs it at once, except where a
// production database asks first.
func (w *workspace) applyChange(at target, change adminChange, name, value string, done func(outcome []error)) {
	w.background.run(func() func() {
		sql, err := w.core.adminStatement(at, change, name, value)
		return func() {
			if err != nil {
				done([]error{err})
				return
			}
			w.runChange(changeQuestion{at: at, source: fromSidebar, subject: name, statements: []string{sql}, done: done})
		}
	})
}

// holdsTables reports whether tables are made in what a node stands for.
func (s *sidebar) holdsTables(n *treeNode) bool {
	return n.kind == schemaNode || n.kind == groupNode && n.of == tableKind || n.kind == databaseNode && !s.contents.profiles[n.at.ConnectionID].Schemas
}

// renames reports whether the core writes the statement that gives an object another name.
func (s *sidebar) renames(n *treeNode) bool {
	kinds := map[string][]objectKind{"mysql": {tableKind, viewKind}, "postgres": {tableKind, viewKind, materializedViewKind}, "kingbase": {tableKind, viewKind, materializedViewKind}, "sqlserver": {tableKind, viewKind}}
	if n.kind == objectNode && (n.of == procedureKind || n.of == functionKind) {
		return slices.Contains([]string{"mysql", "goldendb", "postgres", "kingbase", "highgo", "vastbase", "sqlserver"}, s.workspace.databaseType(n.at))
	}
	return n.kind == objectNode && slices.Contains(kinds[s.workspace.databaseType(n.at)], n.of)
}

// renameObject asks for another name of a table or a view.
func (w *workspace) renameObject(object objectRequest) {
	w.renameForm("Rename Object", object.Name, func(value string, done func(error)) {
		w.background.run(func() func() {
			var statements []string
			err := w.core.call("tree.rename", struct {
				objectRequest
				NewName string `json:"newName"`
			}{object, value}, &statements)
			return func() {
				if err != nil {
					done(err)
					return
				}
				w.runChange(changeQuestion{at: object.target, source: fromSidebar, subject: object.Name, statements: statements, done: func(outcome []error) { done(outcome[len(outcome)-1]) }})
			}
		})
	}, func() {
		w.forgetObject(object.target, treeObject{Name: object.Name, Kind: object.Kind})
		w.tablesChanged(object.target)
	})
}

// databasesChanged lists the databases of a connection again wherever they show.
func (w *workspace) databasesChanged(connectionID string) {
	w.sidebar.schemaChanged(target{ConnectionID: connectionID})
	for _, tab := range w.tabs {
		if page, ok := tab.(*databasesPage); ok && page.at.ConnectionID == connectionID {
			page.load()
		}
	}
}

// closeTabsAt closes the tabs on a database or a schema that is gone.
func (w *workspace) closeTabsAt(at target) {
	w.closeTabs(slices.DeleteFunc(slices.Clone(w.tabs), func(tab tabPage) bool { return !tab.place().within(at) }))
	w.closed = slices.DeleteFunc(w.closed, func(tab closedTab) bool { return tab.place().within(at) })
}

// within reports whether the target is a database or in it, or a schema when at names one.
func (t target) within(at target) bool {
	return t.ConnectionID == at.ConnectionID && t.Database == at.Database && (at.Schema == "" || t.Schema == at.Schema)
}

func (w *workspace) createSchema(at target) {
	at.Schema = ""
	form := &w.admin.name
	*form = nameForm{open: true, title: "Create Schema", hint: "Schema name", action: "Execute", width: 400, submit: func(name string) {
		form.open = false
		w.applyChange(at, createSchema, name, "", w.changed(trf(`Schema "%s" created`, name), func() { w.sidebar.schemaChanged(at) }))
	}}
}

// renameForm asks for another name. rename calls done with why it failed, or nil. The form
// comes back to tell a failure.
func (w *workspace) renameForm(title, name string, rename func(value string, done func(error)), renamed func()) {
	form := &w.admin.name
	*form = nameForm{open: true, title: title, hint: "New name", action: "Rename", width: 420, before: name, value: name}
	form.submit = func(value string) {
		form.open = false
		rename(value, func(err error) {
			if err != nil {
				form.open, form.failure = true, err.Error()
				return
			}
			w.toast(trf(`"%s" renamed to "%s"`, name, value))
			renamed()
		})
	}
}

func (w *workspace) renameSchema(at target) {
	w.renameForm("Rename schema", at.Schema, func(value string, done func(error)) {
		if slices.ContainsFunc(w.tabs, func(tab tabPage) bool { return tab.place().within(at) }) {
			done(errors.New("Close open tabs for this schema before renaming it."))
			return
		}
		on := at
		on.Schema = ""
		w.applyChange(on, renameSchema, at.Schema, value, func(outcome []error) { done(outcome[0]) })
	}, func() { w.sidebar.schemaChanged(target{ConnectionID: at.ConnectionID, Database: at.Database}) })
}

func (w *workspace) renameDatabase(at target) {
	w.renameForm("Rename Database", at.Database, func(value string, done func(error)) {
		w.background.run(func() func() {
			var rename struct{ Database, SQL string }
			err := w.core.call("admin.renameDatabase", struct {
				target
				NewName string `json:"newName"`
			}{at, value}, &rename)
			return func() {
				if err != nil {
					done(err)
					return
				}
				on := target{ConnectionID: at.ConnectionID, Database: rename.Database}
				w.guardChange(on, fromSidebar, rename.SQL, func() {
					w.background.run(func() func() {
						err := w.core.call("admin.closeDatabase", at, new(any))
						if err == nil {
							err = w.core.runStatement(on, rename.SQL, at.Database)
						}
						return func() {
							w.historyChanged()
							w.metadata.forget(at.ConnectionID)
							done(err)
						}
					})
				})
			}
		})
	}, func() {
		w.closeTabsAt(at)
		w.databasesChanged(at.ConnectionID)
	})
}

// editDatabaseComment is all of a PostgreSQL database that can be changed in place.
func (w *workspace) editDatabaseComment(at target) {
	w.background.run(func() func() {
		databases, err := w.core.browserDatabases(at.ConnectionID, true)
		return func() {
			comment := ""
			for _, database := range databases {
				if err == nil && database.Name == at.Database {
					comment = database.Comment
				}
			}
			w.admin.comment.show(w, commentForm{
				title: trf(`Edit Database Properties: "%s"`, at.Database), label: "Database comment", hint: "Enter database comment...",
				width: 460, at: at, change: commentDatabase, name: at.Database, value: comment,
				message: trf(`Database "%s" properties updated`, at.Database), saved: func() { w.databasesChanged(at.ConnectionID) },
			})
		}
	})
}

func (w *workspace) editSchemaComment(at target, comment string) {
	w.admin.comment.show(w, commentForm{
		title: trf(`Edit Comment: "%s"`, at.Schema), hint: "Enter schema comment...", width: 520, at: at, change: commentSchema,
		name: at.Schema, value: comment, message: trf(`Schema "%s" comment updated`, at.Schema),
		saved: func() { w.sidebar.schemaChanged(target{ConnectionID: at.ConnectionID, Database: at.Database}) },
	})
}

// dropDatabase asks before it drops a database. The statement runs in that of the
// connection.
func (w *workspace) dropDatabase(at target) {
	name := at.Database
	w.changes.ask(w, changeQuestion{
		at: target{ConnectionID: at.ConnectionID}, source: fromSidebar, subject: name, title: "Drop Database", action: "Drop Database",
		message: trf(`Are you sure you want to drop database "%s"? This will permanently delete the database and all its data.`, name),
		write: func() ([]string, error) {
			sql, err := w.core.adminStatement(at, dropDatabase, name, "")
			return []string{sql}, err
		},
		done: w.changed(trf(`Database "%s" dropped`, name), func() {
			w.closeTabsAt(at)
			w.databasesChanged(at.ConnectionID)
		}),
	})
}

func (w *workspace) dropSchema(at target) {
	name := at.Schema
	on := target{ConnectionID: at.ConnectionID, Database: at.Database}
	w.changes.ask(w, changeQuestion{
		at: on, source: fromSidebar, subject: name, title: "Drop Schema", action: "Drop Schema",
		message: trf(`Are you sure you want to drop schema "%s"? This will permanently delete the schema and all its objects.`, name),
		write: func() ([]string, error) {
			sql, err := w.core.adminStatement(on, dropSchema, name, "")
			return []string{sql}, err
		},
		done: w.changed(trf(`Schema "%s" dropped`, name), func() { w.sidebar.schemaChanged(on) }),
	})
}

// openTemplate opens a tab with the statement that creates an object, for the user to
// finish.
func (w *workspace) openTemplate(at target, title string, change adminChange) {
	w.openTemplateFor(at, title, change, "")
}

// openTemplateFor is openTemplate for a trigger of a table.
func (w *workspace) openTemplateFor(at target, title string, change adminChange, table string) {
	w.background.run(func() func() {
		sql, err := w.core.adminStatement(at, change, table, "")
		return func() {
			if err != nil {
				w.reportOperation(err)
				return
			}
			tab := w.openQuery(tr(title), at, sql)
			tab.saved = ""                                              // there is nothing yet that it could be the same as
			if change == newView && w.databaseType(at) != "sqlserver" { // whose source is written with ALTER
				view := objectRequest{target: at, Name: "new_view", Kind: viewKind}
				tab.source = &sourceTab{workspace: w, object: view, label: view.Name, editable: true}
			}
			if kind, ok := templateKinds[change]; ok && w.ownMysql(at) {
				object := objectRequest{target: at, Name: "new_" + strings.ToLower(string(kind)), Kind: kind}
				tab.source = &sourceTab{workspace: w, object: object, label: object.Name, editable: true, draft: true}
			}
		}
	})
}

// templateKinds are the objects whose templates only create one, whatever name it gets.
var templateKinds = map[adminChange]objectKind{newProcedure: procedureKind, newFunction: functionKind, newTrigger: triggerKind}

// administered reports whether the forms know the statements of the server.
func (s *sidebar) administered(n *treeNode) bool {
	return s.workspace.databaseType(n.at) == "postgres"
}

// adminItems are the entries of a node's menu that create and change what it stands for.
func (s *sidebar) adminItems(n *treeNode, menu *ui.MenuItems) {
	if n.kind == connectionNode && s.isMongo(n) && s.connected(n) {
		if menu.Item(tr("Create Database")).Icon(lucide.Plus).Clicked() {
			ui.After(func() { s.workspace.createMongoDatabase(n.at.ConnectionID) })
		}
		return
	}
	if n.kind == connectionNode && s.workspace.databaseType(n.at) == "elasticsearch" && s.connected(n) {
		if !s.workspace.readOnlyNow(n.at.ConnectionID) && menu.Item(tr("Create index")).Icon(lucide.Plus).Clicked() {
			ui.After(func() { s.workspace.elastic.create.ask(s.workspace, n.at.ConnectionID) })
		}
		return
	}
	if n.kind == connectionNode && s.workspace.databaseType(n.at) == "redis" && s.connected(n) {
		if menu.Item(tr("Instance Info")).Icon(lucide.Info).Clicked() {
			ui.After(func() { s.workspace.openRedisDashboard(n.at.ConnectionID) })
		}
		return
	}
	if n.kind == connectionNode && s.workspace.databaseType(n.at) == meiliStore && s.connected(n) {
		if !s.workspace.readOnlyNow(n.at.ConnectionID) && menu.Item(tr("Create index")).Icon(lucide.Plus).Clicked() {
			ui.After(func() { s.workspace.meili.ask(n.at.ConnectionID) })
		}
		return
	}
	if n.kind == connectionNode && s.workspace.databaseType(n.at) == solrStore && s.connected(n) {
		if menu.Item(tr("Server Dashboard")).Icon(lucide.Gauge).Clicked() {
			ui.After(func() { s.workspace.openSolr(n.at.ConnectionID) })
		}
		return
	}
	w, at := s.workspace, n.at
	item := func(menu *ui.MenuItems, name string, icon gfx.Icon, act func()) {
		if menu.Item(tr(name)).Icon(icon).Clicked() {
			ui.After(act)
		}
	}
	server := func() {
		item(menu, "Server Dashboard", lucide.Gauge, func() { w.openDashboard(at.ConnectionID) })
		item(menu, "Process List", lucide.Activity, func() { w.openSessions(at.ConnectionID) })
		menu.Sub(tr("Database tools"), func(menu *ui.MenuItems) {
			menu.RowHeight(24)
			menu.FontSize(13)
			item(menu, "Users & Privileges", lucide.Users, func() { w.openUsers(at.ConnectionID) })
		}).Icon(lucide.Wrench)
	}
	if n.kind == usersNode {
		item(menu, "Open Users & Privileges", lucide.Users, func() { w.openUsers(at.ConnectionID) })
		return
	}
	if w.databaseType(at) == "mysql" {
		switch {
		case n.kind == connectionNode && s.connected(n):
			item(menu, "Create Database", lucide.Plus, func() { w.createDatabase(at.ConnectionID) })
			server()
		case n.kind == databaseNode:
			item(menu, "Create Database", lucide.Plus, func() { w.createDatabase(at.ConnectionID) })
		case n.kind == groupNode && n.of == viewKind:
			item(menu, "Create View", lucide.Plus, func() { w.openTemplate(at, "Create View", newView) })
		case n.kind == groupNode && n.of == eventKind:
			item(menu, "Create Event", lucide.Plus, func() { w.openEvent(at, "", false) })
		case (n.kind == groupNode || n.kind == detailGroupNode) && w.ownMysql(at):
			switch n.of {
			case procedureKind:
				item(menu, "Create Procedure", lucide.Plus, func() { w.openTemplate(at, "Create Procedure", newProcedure) })
			case functionKind:
				item(menu, "Create Function", lucide.Plus, func() { w.openTemplate(at, "Create Function", newFunction) })
			case triggerKind:
				item(menu, "Create Trigger", lucide.Plus, func() { w.openTemplateFor(at, "Create Trigger", newTrigger, n.object.Name) })
			}
		}
	}
	if n.kind == connectionNode && s.connected(n) && w.databaseType(at) == "sqlserver" {
		item(menu, "Activity Trace", lucide.Activity, func() { w.openTrace(at.ConnectionID) })
	}
	if n.kind == groupNode && w.databaseType(at) == "sqlserver" {
		switch n.of {
		case viewKind:
			item(menu, "Create View", lucide.Plus, func() { w.openTemplate(at, "Create View", newView) })
		case procedureKind:
			item(menu, "Create Procedure", lucide.Plus, func() { w.openTemplate(at, "Create Procedure", newProcedure) })
		}
	}
	settings := func(title string, items func(menu *ui.MenuItems)) {
		menu.Sub(tr(title), func(menu *ui.MenuItems) {
			menu.RowHeight(24)
			menu.FontSize(13)
			items(menu)
		}).Icon(lucide.Settings2)
	}
	if n.kind == databaseNode && w.databaseType(at) == "mysql" {
		settings("Database settings", func(menu *ui.MenuItems) {
			item(menu, "Edit Database Properties", lucide.SquarePen, func() { w.admin.encoding.show(w, at) })
		})
	}
	if !s.administered(n) {
		return
	}
	switch {
	case n.kind == connectionNode && s.connected(n):
		item(menu, "Create Database", lucide.Plus, func() { w.createDatabase(at.ConnectionID) })
		server()
	case n.kind == databaseNode:
		item(menu, "Create Database", lucide.Plus, func() { w.createDatabase(at.ConnectionID) })
		settings("Database settings", func(menu *ui.MenuItems) {
			item(menu, "Edit Database Properties", lucide.SquarePen, func() { w.editDatabaseComment(at) })
			item(menu, "Rename Database", lucide.Pencil, func() { w.renameDatabase(at) })
			item(menu, "Create Schema", lucide.Plus, func() { w.createSchema(at) })
		})
	case n.kind == schemaNode:
		settings("Schema settings", func(menu *ui.MenuItems) {
			item(menu, "Rename schema", lucide.Pencil, func() { w.renameSchema(at) })
			item(menu, "Edit Comment", lucide.SquarePen, func() { w.editSchemaComment(at, n.comment) })
		})
		item(menu, "Create Sequence", lucide.Plus, func() { w.openTemplate(at, "Create Sequence", newSequence) })
	case n.kind == groupNode && n.of == viewKind:
		item(menu, "Create View", lucide.Plus, func() { w.openTemplate(at, "Create View", newView) })
	case n.kind == groupNode && n.of == sequenceKind:
		item(menu, "Create Sequence", lucide.Plus, func() { w.openTemplate(at, "Create Sequence", newSequence) })
	case n.kind == objectNode && n.of == sequenceKind:
		item(menu, "Sequence properties", lucide.Settings2, func() { w.openSequence(n.request()) })
	case n.kind == extensionsNode:
		item(menu, "Manage Extensions...", lucide.Package, func() { w.manageExtensions(at) })
	case n.kind == extensionNode || n.kind == eventTriggerNode:
		item(menu, "View details", lucide.Info, func() { w.openDetails(n) })
	}
}

// dropPlace asks before it drops the database or schema a node stands for, and reports
// whether it is one.
func (s *sidebar) dropPlace(n *treeNode) bool {
	switch {
	case !s.droppable(n):
		return false
	case n.kind == databaseNode:
		s.workspace.dropDatabase(n.at)
	case n.kind == schemaNode && s.administered(n):
		s.workspace.dropSchema(n.at)
	default:
		return false
	}
	return true
}
