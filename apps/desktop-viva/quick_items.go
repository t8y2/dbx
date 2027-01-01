package main

import (
	"cmp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// quickKind is what an entry of quick open is, under the names the kind: filter takes.
type quickKind string

const (
	quickConnection   quickKind = "connection"
	quickDatabase     quickKind = "database"
	quickSchema       quickKind = "schema"
	quickTable        quickKind = "table"
	quickColumn       quickKind = "column"
	quickView         quickKind = "view"
	quickMaterialized quickKind = "materialized_view"
	quickProcedure    quickKind = "procedure"
	quickFunction     quickKind = "function"
	quickSequence     quickKind = "sequence"
	quickPackage      quickKind = "package"
	quickPackageBody  quickKind = "package-body"
	quickSaved        quickKind = "sql_library_file"
	quickCommand      quickKind = "plugin_command"
	quickWorkbench    quickKind = "plugin_workbench" // a page of a plugin that no connection leads to
)

// quickKinds are the kinds in the order that decides between equal matches.
var quickKinds = []quickKind{
	quickConnection, quickWorkbench, quickDatabase, quickSchema, quickTable, quickColumn, quickView, quickMaterialized,
	quickProcedure, quickFunction, quickSequence, quickPackage, quickPackageBody, quickSaved, quickCommand,
}

var quickKindLabels = map[quickKind]string{
	quickConnection: "Connection", quickDatabase: "Database", quickSchema: "Schema", quickTable: "Table", quickColumn: "Column",
	quickView: "View", quickMaterialized: "Materialized View", quickProcedure: "Procedure", quickFunction: "Function",
	quickSequence: "Sequence", quickPackage: "Package", quickPackageBody: "Package Body", quickSaved: "SQL Library",
	quickCommand: "Command", quickWorkbench: "Plugin",
}

// quickObjectKinds are the kinds that the tree has as objects.
var quickObjectKinds = map[objectKind]quickKind{
	tableKind: quickTable, viewKind: quickView, materializedViewKind: quickMaterialized, procedureKind: quickProcedure,
	functionKind: quickFunction, sequenceKind: quickSequence, packageKind: quickPackage, packageBodyKind: quickPackageBody,
}

func (k quickKind) icon() gfx.Icon {
	switch k {
	case quickConnection:
		return lucide.Cable
	case quickDatabase:
		return lucide.Database
	case quickSchema, quickColumn:
		return lucide.Layers
	case quickSaved:
		return lucide.FileText
	case quickCommand, quickWorkbench:
		return lucide.Terminal
	}
	return lucide.Table2
}

// quickCategory is a part of the results, chosen in the bar over them.
type quickCategory uint8

const (
	allQuick quickCategory = iota
	quickConnections
	quickDatabases
	quickObjects
	quickFields
	quickFiles
	quickFileContent // matches in files, which are no items
	quickCommands
	quickCategories // how many there are
)

func (k quickKind) category() quickCategory {
	switch k {
	case quickConnection:
		return quickConnections
	case quickDatabase, quickSchema:
		return quickDatabases
	case quickColumn:
		return quickFields
	case quickSaved:
		return quickFiles
	case quickCommand, quickWorkbench:
		return quickCommands
	}
	return quickObjects
}

// part is the heading of the results that the kind is under.
func (k quickKind) part() quickCategory {
	if of := k.category(); of == quickFiles || of == quickCommands {
		return of
	}
	return quickObjects
}

// quickItem is something quick open leads to.
type quickItem struct {
	Kind         quickKind `json:"type"`
	Name         string    `json:"label"`
	ConnectionID string    `json:"connectionId"`
	Database     string    `json:"database,omitempty"`
	Schema       string    `json:"schema,omitempty"`
	Object       string    `json:"objectName,omitempty"` // the table or routine it is, or a column is in
	ObjectKind   quickKind `json:"objectType,omitempty"` // of a column's table
	Signature    string    `json:"signature,omitempty"`
	Comment      string    `json:"comment,omitempty"`
	FileID       string    `json:"sqlFileId,omitempty"`
	Plugin       string    `json:"pluginId,omitempty"`
	Command      string    `json:"commandId,omitempty"`
	Contribution string    `json:"contributionId,omitempty"` // the page of a workbench
	Remote       bool      `json:"remote,omitempty"`         // the server was asked, and not the tree
}

// key is the same for what is the same, wherever it was found.
func (item *quickItem) key() string {
	return strings.Join([]string{string(item.Kind), item.ConnectionID, item.Database, item.Schema, item.Object, item.Name, item.Signature, item.FileID, item.Plugin, item.Command, item.Contribution}, "\x00")
}

func (item *quickItem) place() target {
	return target{ConnectionID: item.ConnectionID, Database: item.Database, Schema: item.Schema}
}

// path is where the item is: its connection and what is around it.
func (item *quickItem) path(w *workspace, last bool) string {
	parts := []string{w.connectionName(item.ConnectionID), item.Database, item.Schema}
	if last {
		parts = append(parts, item.Object)
	}
	return strings.Join(slices.DeleteFunc(parts, func(part string) bool { return part == "" }), " / ")
}

// description is the line under the name.
func (item *quickItem) description(w *workspace) string {
	switch item.Kind {
	case quickCommand, quickWorkbench:
		return item.Comment
	case quickConnection:
		return w.connectionName(item.ConnectionID)
	case quickDatabase:
		return w.connectionName(item.ConnectionID)
	case quickSchema:
		return w.connectionName(item.ConnectionID) + " / " + item.Database
	case quickColumn:
		path := item.path(w, true)
		if item.Comment != "" {
			path += " · " + item.Comment
		}
		return path
	case quickProcedure:
		if item.Remote && item.Comment != "" { // where the source has what was looked for
			return item.Comment
		}
	}
	return item.path(w, false)
}

func (item *quickItem) source() string {
	switch {
	case item.Kind == quickSaved:
		return "file"
	case item.Kind.category() == quickCommands:
		return "plugin"
	case item.Remote:
		return "remote"
	}
	return "cache"
}

// badge names what the item is, and for a command the plugin it is of.
func (item *quickItem) badge(w *workspace) string {
	if plugin := w.plugins.plugin(item.Plugin); item.Kind == quickCommand && plugin != nil {
		return plugin.Manifest.Name
	}
	return tr(quickKindLabels[item.Kind])
}

var quickSourceLabels = map[string]string{"plugin": "Command", "file": "File", "remote": "Connected database", "cache": "Cache"}

// passes reports whether the filters let the item through.
func (item *quickItem) passes(w *workspace, q quickQuery) bool {
	has := func(text, part string) bool { return strings.Contains(strings.ToLower(text), strings.ToLower(part)) }
	for _, filter := range q.filters {
		ok := false
		switch filter.key {
		case "kind":
			ok = filter.value == string(item.Kind) || filter.value == "file" && item.Kind == quickSaved || filter.value == "command" && item.Kind == quickCommand ||
				filter.value == "object" && item.Kind != quickSaved && item.Kind.category() != quickCommands
		case "database":
			ok = has(item.Database, filter.value)
		case "schema":
			ok = has(cmp.Or(item.Schema, item.Database), filter.value)
		case "comment":
			ok = has(item.Comment, filter.value)
		case "file":
			ok = item.Kind == quickSaved && has(item.Name, filter.value)
		case "connection":
			ok = has(w.connectionName(item.ConnectionID), filter.value)
		case "source":
			ok = item.source() == filter.value
		case "category":
			ok = filter.value == "files" && item.Kind == quickSaved || filter.value == "commands" && item.Kind.category() == quickCommands ||
				filter.value == "objects" && item.Kind != quickSaved && item.Kind.category() != quickCommands
		}
		if !ok {
			return false
		}
	}
	return true
}

// quickResult is an item that matches what is typed.
type quickResult struct {
	quickItem
	quickMatch
}

// rankQuickItems are the items that match q, from the best on, each once.
func rankQuickItems(w *workspace, items []quickItem, q quickQuery) []quickResult {
	var results []quickResult
	seen := map[string]bool{}
	for _, item := range items {
		if key := item.key(); seen[key] || !item.passes(w, q) {
			continue
		} else {
			seen[key] = true
		}
		match := matchName(q.text, item.Name)
		if match.score == noQuickMatch {
			context := item.path(w, true)
			if plugin := w.plugins.plugin(item.Plugin); plugin != nil {
				context = plugin.Manifest.Name
			}
			score := min(matchText(q.text, item.Comment), matchText(q.text, strings.ReplaceAll(context, " / ", " ")))
			if score == noQuickMatch {
				continue
			}
			match = quickMatch{score: score + 1000}
		}
		results = append(results, quickResult{item, match})
	}
	slices.SortStableFunc(results, func(a, b quickResult) int {
		return cmp.Or(cmp.Compare(a.Kind.part(), b.Kind.part()), a.score-b.score, slices.Index(quickKinds, a.Kind)-slices.Index(quickKinds, b.Kind),
			len(a.Name)-len(b.Name), strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)))
	})
	return results
}

// quickItems are the connections, what the tree knows of them, and the saved queries.
func (w *workspace) quickItems() []quickItem {
	var items []quickItem
	for _, c := range w.connections {
		items = append(items, quickItem{Kind: quickConnection, Name: c.Name, ConnectionID: c.ID})
	}
	if w.sidebar.contents != nil {
		for _, root := range w.sidebar.contents.roots {
			items = appendQuickNodes(items, root.children)
		}
	}
	for _, file := range w.library.Files {
		items = append(items, quickItem{Kind: quickSaved, Name: file.Name, ConnectionID: file.ConnectionID, Database: file.Database, Schema: file.Schema, FileID: file.ID})
	}
	for _, c := range w.plugins.commands(inPalette) {
		items = append(items, quickItem{Kind: quickCommand, Name: c.Label, Comment: cmp.Or(c.Description, c.plugin.Manifest.Name), Plugin: c.plugin.Manifest.ID, Command: c.ID})
	}
	for _, page := range w.plugins.workbenches() {
		items = append(items, quickItem{Kind: quickWorkbench, Name: page.Label, Comment: page.plugin.Manifest.Name, Plugin: page.plugin.Manifest.ID, Contribution: page.ID})
	}
	return items
}

func appendQuickNodes(items []quickItem, nodes []*treeNode) []quickItem {
	for _, n := range nodes {
		item := quickItem{ConnectionID: n.at.ConnectionID, Database: n.at.Database, Schema: n.at.Schema}
		switch n.kind {
		case databaseNode:
			item.Kind, item.Name = quickDatabase, n.label
		case schemaNode:
			item.Kind, item.Name, item.Comment = quickSchema, n.label, n.comment
		case objectNode:
			item.Kind, item.Name, item.Object = quickObjectKinds[n.of], n.object.Name, n.object.Name
			item.Signature, item.Comment = n.object.Signature, n.object.Comment
		case detailNode:
			if n.of == columnDetail {
				item.Kind, item.Name, item.Comment = quickColumn, n.columnName(), n.comment
				item.Object, item.ObjectKind = n.object.Name, quickObjectKinds[n.object.Kind]
			}
		}
		if item.Kind != "" {
			items = append(items, item)
		}
		items = appendQuickNodes(items, n.children)
	}
	return items
}

// table is the table that the item is, or is in.
func (item *quickItem) table() string {
	if item.Kind == quickTable || item.Kind == quickColumn || item.Remote && item.Kind != quickProcedure {
		return item.Object
	}
	return ""
}

// action is what opening the item does. structure reports that the structure of its table
// can be shown.
func (item *quickItem) action(structure bool) string {
	switch item.Kind {
	case quickConnection:
		return "Connect and open"
	case quickTable, quickView, quickMaterialized:
		return "Open data"
	case quickColumn:
		if structure {
			return "Open structure and locate field"
		}
		return "Open table data"
	case quickProcedure, quickFunction, quickPackage, quickPackageBody:
		return "Open source"
	case quickSaved:
		return "Open SQL file"
	case quickCommand:
		return "Execute command"
	}
	return "Open"
}

// other is what opening the item with the primary key does, or "" when there is no second
// way.
func (item *quickItem) other(structure bool) string {
	switch {
	case !structure:
		return ""
	case item.Kind == quickColumn:
		return "Open table data"
	case item.Kind == quickTable || item.Kind == quickView:
		return "Open structure"
	}
	return ""
}
