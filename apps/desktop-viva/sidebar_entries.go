package main

import (
	"cmp"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// menuEntries names the entries that the menus of a connection have, as far as that depends
// on its server: the web client's conditions, which js/web-tables.ts reads.
type menuEntries struct {
	Connection []string     `json:"connection"`
	Database   []string     `json:"database"`
	Schema     []string     `json:"schema"`
	Truncates  bool         `json:"truncates"`
	Templates  []objectKind `json:"templates"` // objects that start from a template
	Renames    []objectKind `json:"renames"`
}

// entries are those of a connection. The first time they are asked for and not there yet.
func (s *sidebar) entries(connectionID string) menuEntries {
	w := s.workspace
	c := w.connection(connectionID)
	if c == nil {
		return menuEntries{}
	}
	of := *c // what they depend on changes with the connection
	if entries, asked := s.offered[of]; asked {
		return entries
	}
	if s.offered == nil {
		s.offered = map[connection]menuEntries{}
	}
	s.offered[of] = menuEntries{}
	w.background.run(func() func() {
		var entries menuEntries
		err := w.core.call("tables.write", map[string]any{"connectionId": connectionID, "action": "menus"}, &entries)
		return func() {
			if err != nil {
				w.report(err)
			}
			s.offered[of] = entries
		}
	})
	return menuEntries{}
}

// offers reports whether the menu of a connection, a database or a schema has an entry.
func (s *sidebar) offers(n *treeNode, entry string) bool {
	entries := s.entries(n.at.ConnectionID)
	switch n.kind {
	case connectionNode:
		return slices.Contains(entries.Connection, entry)
	case databaseNode:
		return slices.Contains(entries.Database, entry)
	case schemaNode:
		return slices.Contains(entries.Schema, entry)
	}
	return false
}

// openDefaultQuery opens the query that a database has for what is typed again and again.
// It is made when it is first opened, and keeps what is typed in it.
func (w *workspace) openDefaultQuery(at target) {
	var file savedFile
	w.changeLibrary(func(library *savedLibrary) error {
		of := func(file savedFile) bool {
			return file.DefaultQuery && file.ConnectionID == at.ConnectionID && file.Database == at.Database && file.Catalog == ""
		}
		if i := slices.IndexFunc(library.Files, of); i >= 0 {
			file = library.Files[i]
			return nil
		}
		file = savedFile{ConnectionID: at.ConnectionID, Database: at.Database, DefaultQuery: true, HasSQL: true}
		file.Name = "default.sql"
		for next := nameSeries(file.Name); library.namesake(file) != nil; {
			file.Name = next()
		}
		file = library.addFile(file)
		file.Updated = file.Created
		return w.core.saveLibrary(savedLibrary{Files: []savedFile{file}})
	}, func(err error) {
		if err != nil {
			w.toaster.Show(trf("Failed to save SQL: %s", err.Error()), "", ui.ToastError)
			return
		}
		w.openSaved(file, false)
	})
}

// keepDefaultQuery stores what was typed in a default query, which nobody has to save.
func (tab *queryTab) keepDefaultQuery() {
	file := tab.savedQuery()
	if tab.keeping || file == nil || !file.DefaultQuery || tab.editor.text() == tab.saved {
		return
	}
	tab.keeping = true
	w := tab.workspace
	time.AfterFunc(500*time.Millisecond, func() {
		w.background.post(func() {
			file := tab.savedQuery()
			if file == nil || tab.editor.text() == tab.saved {
				tab.keeping = false
				return
			}
			w.storeTab(tab, *file, func(_ savedFile, err error) {
				// What could not be stored stays marked, and is tried again after the next change.
				tab.keeping = false
				if err != nil {
					w.toaster.Show(trf("Failed to save SQL: %s", err.Error()), "", ui.ToastError)
				}
			})
		})
	})
}

// history are the saved queries a menu offers for what it is on: rankSavedSqlHistory of
// savedSqlHistory.ts. Those it names come before those that were opened more often.
func (l *savedLibrary) history(at target, table string, now time.Time) []savedFile {
	names := func(text, name string) bool { return strings.Contains(strings.ToLower(text), strings.ToLower(name)) }
	fits := func(file savedFile) int {
		score := 0
		if at.Database != "" && file.Database == at.Database {
			score += 100
		}
		if at.Schema != "" && file.Schema == at.Schema {
			score += 30
		}
		if table != "" && (names(file.Name, table) || names(file.SQL, table)) {
			score += 80
			if at.Schema != "" && (names(file.Name, at.Schema+"."+table) || names(file.SQL, at.Schema+"."+table)) {
				score += 40
			}
		}
		return score
	}
	files := slices.DeleteFunc(slices.Clone(l.Files), func(file savedFile) bool {
		return file.ConnectionID != at.ConnectionID || at.Database != "" && file.Database != at.Database ||
			at.Schema != "" && file.Schema != "" && file.Schema != at.Schema
	})
	slices.SortFunc(files, func(a, b savedFile) int {
		return cmp.Or(cmp.Compare(float64(fits(b))+b.used(now), float64(fits(a))+a.used(now)),
			strings.Compare(b.OpenedAt, a.OpenedAt), strings.Compare(b.Updated, a.Updated), compareNames(a.Name, b.Name))
	})
	return files[:min(10, len(files))]
}

// askItem adds what a node is, or the tables chosen with it, to the questions to the assistant.
func (s *sidebar) askItem(menu *ui.MenuItems, n *treeNode, nodes []*treeNode) {
	w := s.workspace
	if takesQuestions(w.databaseType(n.at)) && n.kind != schemaNode {
		label := tr("Add to AI")
		if len(nodes) > 1 {
			label = trf("Add to AI (%d tables)", len(nodes))
		}
		if menu.Item(label).Icon(lucide.Sparkles).Clicked() {
			ui.After(func() {
				tables := make([]objectRequest, 0, len(nodes))
				for _, node := range nodes {
					tables = append(tables, node.request())
				}
				w.addToChat(s.queriedAt(n), tables...)
			})
		}
	}
}

// historyItems open the queries that were saved about what the node is.
func (s *sidebar) historyItems(menu *ui.MenuItems, n *treeNode) {
	w := s.workspace
	if !slices.Contains(s.entries(n.at.ConnectionID).Connection, "defaultQuery") {
		return
	}
	files := w.library.history(n.at, n.object.Name, time.Now())
	if len(files) == 0 {
		menu.Item(tr("Query History") + " · " + tr("No related SQL")).Icon(lucide.ScrollText).Disabled(true)
	}
	for i := range files {
		if menu.Item(tr("Query History") + " · " + files[i].Name).Icon(lucide.ScrollText).Clicked() {
			ui.After(func() { w.openSaved(files[i], false) })
		}
	}
}

// queriedAt is where a query about a node runs: a connection's is its own database.
func (s *sidebar) queriedAt(n *treeNode) target {
	at := n.at
	if c := s.workspace.connection(at.ConnectionID); n.kind == connectionNode && c != nil {
		at.Database = c.Database
	}
	return at
}

// connectionCopies are the addresses of the connection, with the database in them that the node is in.
func (s *sidebar) connectionCopies(menu *ui.MenuItems, n *treeNode) {
	s.workspace.declareCopies(menu, n.at.ConnectionID, n.at.Database)
}

// copyNames copies the name of a node, or the names of all tables that are chosen with it.
func (s *sidebar) copyNames(n *treeNode) {
	names := []string{n.copyName()}
	if n.kind == objectNode {
		names = names[:0]
		for _, node := range s.several(n, func(node *treeNode) bool { return node.kind == objectNode }) {
			names = append(names, node.copyName())
		}
	}
	_ = app.SetClipboardText(strings.Join(names, "\n"))
}
