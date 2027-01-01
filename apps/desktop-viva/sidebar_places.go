package main

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// menuItem adds an entry to a menu that acts after the paint.
func menuItem(menu *ui.MenuItems, name string, icon gfx.Icon, act func()) {
	if menu.Item(tr(name)).Icon(icon).Clicked() {
		ui.After(act)
	}
}

// placeTools are the entries about the structure that only a database or a schema has.
func (s *sidebar) placeTools(menu *ui.MenuItems, n *treeNode) {
	w := s.workspace
	if s.offers(n, "ddl") {
		menuItem(menu, "View DDL", lucide.FileCode, func() { w.openDatabaseSource(n.at) })
	}
	if s.offers(n, "aggregates") {
		menuItem(menu, "Aggregate Functions", lucide.Braces, func() { w.openAggregates(n.at) })
	}
	if s.offers(n, "rowSecurity") {
		menuItem(menu, "View Row-Level Security", lucide.ShieldCheck, func() { w.openRowSecurity(n.at, n.label) })
	}
}

// placeSettings are the entries that change a database or a schema.
func (s *sidebar) placeSettings(menu *ui.MenuItems, n *treeNode) {
	w, at := s.workspace, n.at
	title := "Database settings"
	if n.kind == schemaNode {
		title = "Schema settings"
	}
	menu.Sub(tr(title), func(menu *ui.MenuItems) {
		menu.RowHeight(24)
		menu.FontSize(13)
		menuItem(menu, "Set sidebar alias", lucide.Pencil, func() { s.editAlias(n) })
		if n.kind == schemaNode {
			s.defaultSchemaItem(menu, n)
			if s.offers(n, "rename") {
				if menu.Item(tr("Rename schema")).Icon(lucide.Pencil).Keys(0, "f2").Clicked() {
					ui.After(func() { w.renameSchema(at) })
				}
			}
			if s.offers(n, "comment") {
				menuItem(menu, "Edit Comment", lucide.SquarePen, func() { w.editSchemaComment(at, n.comment) })
			}
			return
		}
		if n.standard && s.offers(n, "clearDefault") || !n.standard && s.offers(n, "setDefault") {
			s.defaultItem(menu, n)
		}
		if s.offers(n, "comment") {
			menuItem(menu, "Edit Database Properties", lucide.SquarePen, func() { w.editDatabaseComment(at) })
		}
		if s.offers(n, "charset") {
			menuItem(menu, "Edit Database Properties", lucide.SquarePen, func() { w.admin.encoding.show(w, at) })
		}
		if s.offers(n, "rename") {
			if menu.Item(tr("Rename Database")).Icon(lucide.Pencil).Keys(0, "f2").Clicked() {
				ui.After(func() { w.renameDatabase(at) })
			}
		}
		if s.offers(n, "createSchema") {
			menuItem(menu, "Create Schema", lucide.Plus, func() { w.createSchema(at) })
		}
		if _, ok := n.scopeOf(); ok {
			s.moveEntries(menu, n, trIn("connectionGroup.moveToGroup", "Move to Group")+" · ")
		}
	}).Icon(lucide.Settings2)
}

// defaultSchemaItem makes a schema the one where names are looked up first, or none.
func (s *sidebar) defaultSchemaItem(menu *ui.MenuItems, n *treeNode) {
	w := s.workspace
	c := w.connection(n.at.ConnectionID)
	if c == nil {
		return
	}
	label, schema := "Set as Default Schema", &n.at.Schema
	if c.DefaultSchema == n.at.Schema {
		label, schema = "Clear Default Schema", nil
	}
	menuItem(menu, label, lucide.Database, func() {
		s.changeConnection("connections.setSchema", map[string]any{"id": n.at.ConnectionID, "schema": schema}, nil)
	})
}

// changeConnection stores a change of a connection that a menu makes.
func (s *sidebar) changeConnection(method string, request any, then func()) {
	w := s.workspace
	w.background.run(func() func() {
		var changed connection
		err := w.core.call(method, request, &changed)
		return func() {
			if err != nil {
				w.toaster.Show(trf("Failed to save connection: %s", err.Error()), "", ui.ToastError)
				return
			}
			s.contents.accept(changed)
			w.putConnection(changed)
			s.stale = true
			if then != nil {
				then()
			}
		}
	})
}

// postgresText is a text in a statement of PostgreSQL, whatever standard_conforming_strings says.
func postgresText(text string) string {
	return "E'" + strings.NewReplacer(`\`, `\\`, "'", "''").Replace(text) + "'"
}

// openAggregates lists the aggregate functions of a schema: openPostgresAggregateFunctions of
// SidebarTreeRuntimeHost.vue.
func (w *workspace) openAggregates(at target) {
	sql := `SELECT p.proname AS aggregate_name,
       pg_catalog.pg_get_function_arguments(p.oid) AS argument_types,
       pg_catalog.pg_get_function_result(p.oid) AS return_type,
       pg_catalog.obj_description(p.oid, 'pg_proc') AS comment
FROM pg_catalog.pg_aggregate AS a
JOIN pg_catalog.pg_proc AS p ON p.oid = a.aggfnoid
JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
WHERE n.nspname = ` + postgresText(at.Schema) + `
ORDER BY p.proname, argument_types;`
	w.openAndRun(tr("Aggregate Functions")+" - "+at.Schema, at, sql)
}

// openRowSecurity lists the tables with row-level security and their policies:
// openPostgresRowLevelSecurity of SidebarTreeRuntimeHost.vue.
func (w *workspace) openRowSecurity(at target, label string) {
	schema := ""
	if at.Schema != "" {
		schema = "\n  AND n.nspname = " + postgresText(at.Schema)
	}
	sql := `SELECT n.nspname AS schema_name, c.relname AS table_name,
       c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced,
       p.policyname AS policy_name, p.permissive, p.roles, p.cmd AS command,
       p.qual AS using_expression, p.with_check AS check_expression
FROM pg_catalog.pg_class AS c
JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
LEFT JOIN pg_catalog.pg_policies AS p ON p.schemaname = n.nspname AND p.tablename = c.relname
WHERE (c.relrowsecurity OR c.relforcerowsecurity OR p.policyname IS NOT NULL)` + schema + `
ORDER BY n.nspname, c.relname, p.policyname;`
	w.openAndRun(tr("View Row-Level Security")+" - "+label, at, sql)
}

func (w *workspace) openAndRun(title string, at target, sql string) {
	w.openQuery(title, at, sql).execute(sql)
}

// openDocumentation writes the pages about a database or a schema and shows them in the browser.
func (w *workspace) openDocumentation(at target) {
	directory, err := os.MkdirTemp("", "dbx-documentation-")
	if err != nil {
		w.report(err)
		return
	}
	name := strings.Map(func(r rune) rune {
		if strings.ContainsRune(`/\:*?"<>|`, r) || r < ' ' {
			return '_'
		}
		return r
	}, firstText(at.Schema, at.Database))
	path := filepath.Join(directory, name+".html")
	task := &backgroundTask{icon: lucide.LoaderCircle, spins: true, title: tr("Documentation") + ": " + firstText(at.Schema, at.Database), path: path}
	request := struct {
		target
		Path     string `json:"path"`
		Language string `json:"language"`
	}{at, path, language.Code()}
	runTask(w, task, "docs.pages", request, func(news dictionaryNews) {
		task.object, task.share = news.Object, -1
		if news.Phase == "reading" && news.Total > 0 {
			task.counts, task.share = fmt.Sprintf("%d / %d", news.Completed, news.Total), float32(news.Completed)/float32(news.Total)
		}
	}, func() {
		task.object = ""
		switch task.state {
		case taskDone:
			w.report(app.OpenURL("file://" + filepath.ToSlash(path)))
		case taskFailed:
			w.reportOperation(errorText(task.failure))
		}
	})
}

type errorText string

func (e errorText) Error() string { return string(e) }

// templateItem starts the statement that makes an object of the kind a group holds.
func (s *sidebar) templateItem(menu *ui.MenuItems, n *treeNode) {
	w, kind := s.workspace, n.of
	if n.kind == groupNode && kind == eventKind && w.databaseType(n.at) == "mysql" {
		menuItem(menu, "Create Event", lucide.Plus, func() { w.openEvent(n.at, "", false) })
		return
	}
	if w.ownMysql(n.at) { // its routines and triggers start as drafts that saving creates
		switch kind {
		case procedureKind:
			menuItem(menu, "Create Procedure", lucide.Plus, func() { w.openTemplate(n.at, "Create Procedure", newProcedure) })
			return
		case functionKind:
			menuItem(menu, "Create Function", lucide.Plus, func() { w.openTemplate(n.at, "Create Function", newFunction) })
			return
		case triggerKind:
			menuItem(menu, "Create Trigger", lucide.Plus, func() { w.openTemplateFor(n.at, "Create Trigger", newTrigger, n.object.Name) })
			return
		}
	}
	if n.kind == schemaNode {
		kind = sequenceKind
	}
	if n.kind == groupNode && kind == viewKind && hasDefinitions(s.workspace.databaseType(n.at)) && !looksOnly(s.workspace.databaseType(n.at)) {
		menuItem(menu, "Create View", lucide.Plus, func() { s.workspace.openTemplate(n.at, "Create View", newView) })
		return
	}
	names := map[objectKind]string{procedureKind: "Create Procedure", functionKind: "Create Function", triggerKind: "Create Trigger", sequenceKind: "Create Sequence"}
	if names[kind] == "" || !slices.Contains(s.entries(n.at.ConnectionID).Templates, kind) || n.kind == schemaNode && !s.offers(n, "sequence") {
		return
	}
	menuItem(menu, names[kind], lucide.Plus, func() { s.workspace.openObjectTemplate(n.at, kind, n.object.Name, names[kind]) })
}

// openObjectTemplate opens a tab that begins with the web client's template for an object.
func (w *workspace) openObjectTemplate(at target, kind objectKind, table, title string) {
	w.background.run(func() func() {
		var sql string
		err := w.core.call("tables.write", map[string]any{
			"connectionId": at.ConnectionID, "action": "objectTemplate", "kind": kind, "database": at.Database, "schema": at.Schema, "table": table,
		}, &sql)
		return func() {
			if err != nil {
				w.reportOperation(err)
				return
			}
			w.openQuery(tr(title), at, sql).saved = "" // there is nothing yet that it could be the same as
		}
	})
}

// changesEachTable reports whether all tables of a database can be emptied or dropped at once.
func (s *sidebar) changesEachTable(n *treeNode) bool {
	return s.offers(n, "eachTable") && !slices.Contains(systemDatabases, strings.ToLower(n.at.Database))
}
