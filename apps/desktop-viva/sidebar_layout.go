package main

import (
	"cmp"
	"encoding/json"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The menus of connections, databases, schemas, tables and views have two layouts in the
// web client (sidebarMenuLayout.ts). The sidebar declares its menus grouped. This file
// rearranges them as the user chose, and into the full menu.

const (
	groupedMenu = "grouped"
	fullMenu    = "full"
)

// menuScope is a kind of row whose menu has layouts of its own.
type menuScope string

const (
	connectionMenu menuScope = "connection"
	databaseMenu   menuScope = "database"
	schemaMenu     menuScope = "schema"
	tableMenu      menuScope = "table"
	viewMenu       menuScope = "view"
)

// name is the scope as the texts of the menu say it.
func (s menuScope) name() string {
	switch s {
	case connectionMenu:
		return trIn("sidebarMenu.scopes.connection", "Connection")
	case databaseMenu:
		return trIn("sidebarMenu.scopes.database", "Database")
	case schemaMenu:
		return trIn("sidebarMenu.scopes.schema", "Schema")
	case tableMenu:
		return trIn("sidebarMenu.scopes.table", "Table")
	}
	return trIn("sidebarMenu.scopes.view", "View")
}

func menuScopeOf(n *treeNode) menuScope {
	switch {
	case n.kind == connectionNode:
		return connectionMenu
	case n.kind == databaseNode:
		return databaseMenu
	case n.kind == schemaNode:
		return schemaMenu
	case n.kind == objectNode && n.of == tableKind:
		return tableMenu
	case n.isView():
		return viewMenu
	}
	return ""
}

// menuIDs are the web client's names of the actions, which its preferences are stored by,
// without "contextMenu.", by the English labels they have here.
var menuIDs = map[string]string{
	"Open Connection": "openConnection", "Close Connection": "disconnectConnection", "Reconnect": "reconnectConnection",
	"Close Database Connection": "closeDatabaseConnection", "Browse Objects": "openObjectBrowser", "Browse Databases": "openDatabaseBrowser",
	"View Data": "viewData", "View in New Tab": "openInNewDataTab", "Edit Structure": "editStructure", "Edit View": "editView",
	"New Query": "newQuery", "Open Default Query": "savedSql.openDefaultQuery", "Create Table": "createTable",
	"Create Database": "createDatabase", "Edit Connection": "editConnection", "Refresh": "refreshChildren",
	"View Structure": "peekStructure", "Export Database": "exportDatabase", "Pin": "sidebar.togglePinnedObject", "Unpin": "sidebar.togglePinnedObject",
	"Filters...": "tableNameFilters", "Schema Filter": "visibleSchemas.title", "Server Dashboard": "serverDashboard",
	"Process List": "processList", "SQL Server Trace": "sqlServerTrace", "Instance Info": "instanceInfo",
	"Visible Object Filter": "configureVisibleObjects", "Visible Database Filter": "configureVisibleObjects",
	"View DDL": "viewDdl", "View Source": "viewSource", "Rename": "renameObject", "View Diagram": "diagram.open",
	"Documentation": "docs.title", "Compare Schemas": "diff.title", "Export Data Dictionary": "dataDictionary.title",
	"Export Structure": "exportStructure", "Clone as New Table": "duplicateStructure", "Run VACUUM": "vacuumTable",
	"Aggregate Functions": "tree.aggregateFunctions", "View Row-Level Security": "viewPostgresRowLevelSecurity",
	"Copy Name": "copyName", "Copy Connection Info": "copyConnectionInfo", "Copy Structure As": "copyStructureAs",
	"Copy Table": "copyTable", "Paste Table": "pasteTable", "Copy View": "copyView", "Paste View": "pasteView",
	"Import Data": "importData", "Export Data": "exportData", "Data Transfer": "transfer.dataTransfer", "Compare Data": "dataCompare.title",
	"Search Database": "databaseSearch.open", "Add to AI": "addToAi", "Generate model": "modelGeneration.title",
	"Generate SQL": "generateSql", "Copy generated SQL": "copyGeneratedSql", "Query History": "sqlHistory",
	"Execute SQL File": "sqlFile.title", "Set sidebar alias": "setSidebarAlias", "Set as Default Database": "setDefaultDatabase",
	"Clear Default Database": "clearDefaultDatabase", "Set as Default Schema": "setDefaultSchema",
	"Clear Default Schema": "clearDefaultSchema", "Edit Database Properties": "editDatabaseProperties",
	"Rename Database": "renameDatabase", "Rename schema": "renameSchema", "Create Schema": "createSchema",
	"Edit Comment": "editSchemaComment", "Move to Group": "connectionGroup.moveToGroup",
	"Move to New Group": "connectionGroup.moveToNewGroup", "New Group": "connectionGroup.newGroup",
	"Duplicate Connection": "duplicateConnection", "Change open mode": "changeOpenMode", "Users & Privileges": "userAdmin",
	"Export All Databases": "exportAllDatabases", "Database Backups": "databaseBackup.title", "Create Sequence": "createSequence",
	"Delete Connection": "deleteConnection", "Drop Database": "dropDatabase", "Drop Schema": "dropSchema", "Drop Table": "dropTable",
	"Truncate Table": "truncateTable", "Empty Table": "emptyTable", "Drop View": "dropView", "Drop Materialized View": "dropMaterializedView",
	"Empty all table data": "emptyAllTables", "Drop all tables": "dropAllTables",
}

// menuGroups are the submenus of a grouped menu, by their titles.
var menuGroups = []struct{ id, title string }{
	{"structure", "Structure tools"}, {"copy", "Copy"}, {"data", "Data tools"}, {"sql", "SQL and code"},
	{"organize", "Connection management"}, {"organize", "Database settings"}, {"organize", "Schema settings"},
	{"organize", "Table management"}, {"organize", "View management"}, {"manage", "Database tools"},
	{"danger", "Dangerous operations"},
}

func menuGroup(title string) string {
	for _, group := range menuGroups {
		if title == tr(group.title) {
			return group.id
		}
	}
	return ""
}

// menuLookup finds the id of an action by the label it has now.
type menuLookup map[string]string

func newMenuLookup() menuLookup {
	lookup := menuLookup{}
	for label, id := range menuIDs {
		if !strings.Contains(id, ".") {
			id = "contextMenu." + id
		}
		lookup[language.Text(label)] = id
	}
	return lookup
}

// id is "" for what the web client has no name for here, such as the entries of plugins.
func (l menuLookup) id(label string) string {
	label, _, _ = strings.Cut(label, " · ")
	if id, ok := l[label]; ok {
		return id
	}
	label, _, _ = strings.Cut(label, " (") // "Export Data (2 tables)"
	return l[label]
}

// rowAction is an action of a menu, with the rows it has: one, or a submenu.
type rowAction struct {
	id    string
	group string // "" for a primary one
	entry ui.MenuEntry
}

// addRowAction puts a row of a grouped menu into the actions. "Copy Name · Name" is the
// row "Name" of the action "Copy Name", as the full menu shows it.
func addRowAction(actions []rowAction, lookup menuLookup, group string, entry ui.MenuEntry) []rowAction {
	title, rest, flat := strings.Cut(entry.Label, " · ")
	if !flat || group == "" {
		return append(actions, rowAction{id: lookup.id(entry.Label), group: group, entry: entry})
	}
	row := entry
	row.Label = rest
	for i := range actions {
		if a := &actions[i]; a.group == group && a.entry.Label == title && a.entry.Submenu {
			a.entry.Items = append(a.entry.Items, row)
			return actions
		}
	}
	submenu := ui.MenuEntry{Label: title, Icon: entry.Icon, Submenu: true, Items: []ui.MenuEntry{row}}
	return append(actions, rowAction{id: lookup.id(title), group: group, entry: submenu})
}

// rowActions are the actions of a grouped menu.
func rowActions(entries []ui.MenuEntry) (actions []rowAction) {
	lookup := newMenuLookup()
	for _, entry := range entries {
		group := ""
		if entry.Submenu {
			group = menuGroup(entry.Label)
		}
		switch {
		case entry.Separator:
		case group == "":
			actions = addRowAction(actions, lookup, "", entry)
		default:
			for _, child := range entry.Items {
				if !child.Separator {
					actions = addRowAction(actions, lookup, group, child)
				}
			}
		}
	}
	return actions
}

// coreMenuActions are those that stay in the first level, and recommendedMenuActions those
// that are there unless they are unchecked.
var coreMenuActions = map[menuScope][]string{
	connectionMenu: {"openConnection", "disconnectConnection", "reconnectConnection", "newQuery", "savedSql.openDefaultQuery", "openDatabaseBrowser", "createDatabase", "editConnection", "refreshChildren"},
	databaseMenu:   {"closeDatabaseConnection", "openObjectBrowser", "newQuery", "savedSql.openDefaultQuery", "createTable", "createDatabase", "refreshChildren"},
	schemaMenu:     {"openObjectBrowser", "newQuery", "savedSql.openDefaultQuery", "createTable", "refreshChildren"},
	tableMenu:      {"viewData", "openInNewDataTab", "editStructure", "newQuery", "refreshChildren"},
	viewMenu:       {"viewData", "openInNewDataTab", "editView", "newQuery", "refreshChildren"},
}

var recommendedMenuActions = map[menuScope][]string{
	connectionMenu: {"serverDashboard", "processList", "sqlServerTrace", "instanceInfo", "configureVisibleObjects", "visibleSchemas.title"},
	databaseMenu:   {"exportDatabase", "sidebar.togglePinnedObject", "tableNameFilters", "visibleSchemas.title"},
	schemaMenu:     {"exportDatabase", "sidebar.togglePinnedObject"},
	tableMenu:      {"peekStructure", "exportDatabase", "sidebar.togglePinnedObject"},
	viewMenu:       {"exportDatabase", "sidebar.togglePinnedObject"},
}

func hasAction(list []string, id string) bool {
	return id != "" && slices.ContainsFunc(list, func(one string) bool {
		if !strings.Contains(one, ".") {
			one = "contextMenu." + one
		}
		return one == id
	})
}

// menuChoices are what the user chose for the grouped menu of one scope.
type menuChoices struct {
	pinned, hidden, order []string
}

func scopeChoices(setting rawSetting, scope menuScope) []string {
	var all map[menuScope][]string
	_ = json.Unmarshal([]byte(setting), &all)
	return all[scope]
}

func menuChoicesOf(p preferences, scope menuScope) menuChoices {
	return menuChoices{scopeChoices(p.MenuPinned, scope), scopeChoices(p.MenuHidden, scope), scopeChoices(p.MenuOrder, scope)}
}

// orderKey is what the saved order knows an entry by. The one that opens or closes a
// connection keeps its place, whatever it says.
func orderKey(id string) string {
	switch id {
	case "contextMenu.openConnection", "contextMenu.disconnectConnection", "contextMenu.reconnectConnection":
		return "action.connectionState"
	}
	return id
}

// inSavedOrder puts entries in the saved order, those it does not have after them.
func inSavedOrder(entries []rowAction, order []string) {
	rank := func(a rowAction) int {
		if i := slices.Index(order, orderKey(a.id)); i >= 0 {
			return i
		}
		return len(order)
	}
	slices.SortStableFunc(entries, func(a, b rowAction) int { return cmp.Compare(rank(a), rank(b)) })
}

// groupMenuEntries is a grouped menu with the actions pinned, unchecked and ordered as chosen.
func groupMenuEntries(entries []ui.MenuEntry, scope menuScope, chosen menuChoices) []ui.MenuEntry {
	if len(chosen.pinned)+len(chosen.hidden)+len(chosen.order) == 0 {
		return entries
	}
	lookup := newMenuLookup()
	removed := func(id string) bool {
		return id != "" && slices.Contains(chosen.hidden, id) && !hasAction(coreMenuActions[scope], id)
	}
	var primary, groups []rowAction
	var pinned []rowAction
	var extensions []ui.MenuEntry
	var dangers *ui.MenuEntry
	for _, entry := range entries {
		group := ""
		if entry.Submenu {
			group = menuGroup(entry.Label)
		}
		switch {
		case entry.Separator:
		case group == "danger":
			dangers = &entry
		case group != "":
			var kept []ui.MenuEntry
			for _, child := range entry.Items {
				id := lookup.id(child.Label)
				switch {
				case child.Separator:
					kept = append(kept, child)
				case slices.Contains(chosen.pinned, id) || hasAction(recommendedMenuActions[scope], id) && !slices.Contains(chosen.hidden, id):
					pinned = addRowAction(pinned, lookup, group, child)
				case !removed(id):
					kept = append(kept, child)
				}
			}
			if entry.Items = withoutIdleSeparators(kept); len(entry.Items) > 0 {
				groups = append(groups, rowAction{id: "group." + group, entry: entry})
			}
		case len(groups) > 0:
			extensions = append(extensions, entry)
		default:
			if id := lookup.id(entry.Label); !removed(id) {
				primary = append(primary, rowAction{id: id, entry: entry})
			}
		}
	}
	slices.SortStableFunc(pinned, func(a, b rowAction) int {
		return cmp.Compare(slices.Index(chosen.pinned, a.id), slices.Index(chosen.pinned, b.id))
	})
	primary = append(primary, pinned...)
	inSavedOrder(primary, chosen.order)
	inSavedOrder(groups, chosen.order)
	var out []ui.MenuEntry
	add := func(line bool, entry ui.MenuEntry) {
		if line {
			out = append(out, ui.MenuEntry{Separator: true})
		}
		out = append(out, entry)
	}
	for _, a := range primary {
		add(false, a.entry)
	}
	for i, a := range groups {
		add(i == 0 && len(primary) > 0, a.entry)
	}
	for i, entry := range extensions {
		add(i == 0, entry)
	}
	if dangers != nil {
		add(len(out) > 0, *dangers)
	}
	return out
}

func withoutIdleSeparators(entries []ui.MenuEntry) (left []ui.MenuEntry) {
	for i, entry := range entries {
		if entry.Separator && (len(left) == 0 || left[len(left)-1].Separator || i == len(entries)-1) {
			continue
		}
		left = append(left, entry)
	}
	return left
}

// The full menus of the web client, action by action. "-" is a line and "more" the submenu
// of what deletes.
var fullMenus = map[menuScope]string{
	connectionMenu: "openConnection disconnectConnection reconnectConnection - copyName copyConnectionInfo - newQuery savedSql.openDefaultQuery addToAi openDatabaseBrowser sqlHistory userAdmin processList serverDashboard instanceInfo sqlServerTrace sqlFile.title exportAllDatabases databaseBackup.title createDatabase - connectionGroup.moveToGroup connectionGroup.moveToNewGroup - connectionGroup.newGroup - refreshChildren configureVisibleObjects visibleSchemas.title editConnection duplicateConnection * - deleteConnection",
	databaseMenu:   "pasteView closeDatabaseConnection - sidebar.togglePinnedObject - setSidebarAlias copyName copyConnectionInfo - tableNameFilters viewPostgresRowLevelSecurity openObjectBrowser newQuery savedSql.openDefaultQuery addToAi sqlHistory setDefaultDatabase clearDefaultDatabase editDatabaseProperties renameDatabase createTable createDatabase importData createSchema sqlFile.title diagram.open docs.title databaseSearch.open - connectionGroup.moveToGroup - refreshChildren visibleSchemas.title - transfer.dataTransfer diff.title dataCompare.title exportDatabase dataDictionary.title * - more",
	schemaMenu:     "pasteView sidebar.togglePinnedObject - setSidebarAlias copyName copyConnectionInfo - openObjectBrowser tree.aggregateFunctions viewPostgresRowLevelSecurity newQuery savedSql.openDefaultQuery addToAi sqlHistory setDefaultSchema clearDefaultSchema createTable createSequence importData renameSchema editSchemaComment sqlFile.title diagram.open docs.title databaseSearch.open refreshChildren - transfer.dataTransfer diff.title dataCompare.title exportDatabase dataDictionary.title * - dropSchema",
	tableMenu:      "sidebar.togglePinnedObject - connectionGroup.moveToGroup copyName newQuery addToAi - viewData openInNewDataTab viewDdl peekStructure editStructure renameObject modelGeneration.title generateSql copyGeneratedSql sqlHistory diagram.open importData dataCompare.title - exportData exportDatabase exportStructure dataDictionary.title copyStructureAs - duplicateStructure copyTable pasteTable * - more - refreshChildren",
	viewMenu:       "copyView pasteView sidebar.togglePinnedObject - connectionGroup.moveToGroup copyName newQuery addToAi - viewData openInNewDataTab editView viewSource viewDdl changeOpenMode renameObject generateSql copyGeneratedSql sqlHistory diagram.open - exportData exportDatabase exportStructure dataDictionary.title copyStructureAs * - more - refreshChildren",
}

// moreMenuActions are what the submenu "More" of a full menu has.
var moreMenuActions = []string{"vacuumTable", "truncateTable", "emptyTable", "emptyAllTables", "dropAllTables", "dropDatabase", "dropTable", "dropView", "dropMaterializedView"}

// fullMenuEntries is the full menu of the actions of a grouped one. Those without a place
// of their own keep their order where "*" stands.
func fullMenuEntries(entries []ui.MenuEntry, scope menuScope) []ui.MenuEntry {
	actions := rowActions(entries)
	layout := strings.Fields(fullMenus[scope])
	id := func(token string) string {
		if strings.Contains(token, ".") {
			return token
		}
		return "contextMenu." + token
	}
	more := scope == databaseMenu || scope == tableMenu || scope == viewMenu
	placed := func(a rowAction) bool {
		return a.id != "" && (more && hasAction(moreMenuActions, a.id) ||
			slices.ContainsFunc(layout, func(token string) bool { return id(token) == a.id }))
	}
	var out []ui.MenuEntry
	for _, token := range layout {
		switch token {
		case "-":
			out = append(out, ui.MenuEntry{Separator: true})
		case "*":
			for _, a := range actions {
				if !placed(a) {
					out = append(out, a.entry)
				}
			}
		case "more":
			submenu := ui.MenuEntry{Label: tr("More"), Icon: lucide.Ellipsis, Submenu: true}
			for _, a := range actions {
				if hasAction(moreMenuActions, a.id) {
					submenu.Items = append(submenu.Items, a.entry)
				}
			}
			if len(submenu.Items) > 0 {
				out = append(out, submenu)
			}
		default:
			for _, a := range actions {
				if a.id == id(token) {
					out = append(out, a.entry)
				}
			}
		}
	}
	return withoutIdleSeparators(out)
}

// declareLaidOut declares a grouped menu in the layout of the user, and under it what
// chooses the layout.
func (s *sidebar) declareLaidOut(menu *ui.MenuItems, scope menuScope, grouped func(*ui.MenuItems)) {
	full := prefs.MenuLayout == fullMenu
	var declared []ui.MenuEntry
	menu.Arrange(grouped, func(entries []ui.MenuEntry) []ui.MenuEntry {
		declared = entries
		if full {
			return fullMenuEntries(entries, scope)
		}
		return groupMenuEntries(entries, scope, menuChoicesOf(prefs, scope))
	})
	menu.Separator()
	if !full && menu.Item(tr("Customize grouped menu…")).Icon(lucide.Blocks).Clicked() {
		ui.After(func() { s.customizer.start(scope, rowActions(declared)) })
	}
	on := full
	if menu.Item(tr("Use full menu")).Flush().Trailing(24, func(canvas *gfx.Canvas, r gfx.Rect, _ gfx.Theme) {
		drawMenuSwitch(canvas, r, on)
	}).Toggled() {
		s.workspace.keepPreferences(func(p *preferences) {
			p.MenuLayout = fullMenu
			if full {
				p.MenuLayout = groupedMenu
			}
		})
	}
}

// drawMenuSwitch is the small switch at the end of a row of a menu.
func drawMenuSwitch(canvas *gfx.Canvas, r gfx.Rect, on bool) {
	track := gfx.Rect{X: r.X + r.Width - 24, Y: r.Y + (r.Height-14)/2, Width: 24, Height: 14}
	color, x := fieldLine, track.X+2
	if on {
		color, x = primaryInk, track.X+12
	}
	canvas.Rounded(track, 7, color)
	canvas.Rounded(gfx.Rect{X: x, Y: track.Y + 2, Width: 10, Height: 10}, 5, paper)
}
