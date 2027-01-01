package main

import (
	"errors"
	"path/filepath"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// attachment is a file a connection is going to have as one more database.
type attachment struct {
	Name string `json:"name"`
	Path string `json:"path"`
	SQL  string `json:"sql"`
}

// attachItem takes one more file into the connection of a SQLite or DuckDB file.
func (s *sidebar) attachItem(n *treeNode, item func(name string, icon gfx.Icon, act func())) {
	c := s.workspace.connection(n.at.ConnectionID)
	if n.kind != connectionNode || c == nil || c.ReadOnly || c.Host == ":memory:" {
		return
	}
	switch c.DatabaseType {
	case "sqlite":
		item("Attach SQLite Database", lucide.Plus, func() {
			paths, err := app.OpenFiles(app.OpenFileOptions{Title: tr("Attach SQLite Database"), Filters: []app.FileFilter{{Name: "SQLite", Pattern: "*.db;*.db3;*.sqlite;*.sqlite3;*.sqlitedb"}}})
			if err == nil && len(paths) > 0 {
				s.attach(n.at.ConnectionID, paths[0], `SQLite database "%s" attached`)
			} else if err != nil && !errors.Is(err, app.ErrCanceled) {
				s.workspace.reportOperation(err)
			}
		})
	case "duckdb": // it makes the file when it is not there
		item("Create Database File", lucide.Plus, func() {
			path, err := app.SaveFile(app.SaveFileOptions{SuggestedName: "database.duckdb", DefaultExtension: "duckdb", Filters: []app.FileFilter{{Name: "DuckDB", Pattern: "*.duckdb;*.db"}}})
			if err == nil {
				s.attach(n.at.ConnectionID, path, `DuckDB database file "%s" created and attached`)
			} else if !errors.Is(err, app.ErrCanceled) {
				s.workspace.reportOperation(err)
			}
		})
	}
}

// fileItems are the entries of a connection that is a file: where it is, and a copy of it.
func (s *sidebar) fileItems(menu *ui.MenuItems, connectionID string) {
	w := s.workspace
	c := w.connection(connectionID)
	if c == nil || c.DatabaseType != "sqlite" && c.DatabaseType != "duckdb" && c.DatabaseType != "access" {
		return
	}
	path := strings.TrimSpace(c.Host)
	memory := strings.EqualFold(path, ":memory:")
	if path != "" && !memory && menu.Item(trIn("contextMenu.revealDatabaseFile", "Reveal in File Manager")).Icon(lucide.FolderOpen).Clicked() {
		ui.After(func() { w.reveal(path) })
	}
	root := s.connectionRoot(connectionID)
	// What is in memory is there only while the connection is open.
	if c.DatabaseType == "sqlite" && path != "" && (!memory || root != nil && s.connected(root)) && menu.Item(tr("Backup SQLite Database")).Icon(lucide.HardDriveDownload).Clicked() {
		ui.After(func() { w.backupFile(connectionID, backupName(path)) })
	}
}

// backupName is the name of a file with .backup before its ending.
func backupName(path string) string {
	name := path[strings.LastIndexAny(path, `/\`)+1:]
	if name == ":memory:" {
		name = "memory.db"
	}
	ending := filepath.Ext(name)
	if ending == "" || ending == name {
		return name + ".backup.db"
	}
	return strings.TrimSuffix(name, ending) + ".backup" + ending
}

func (w *workspace) backupFile(connectionID, name string) {
	path, err := app.SaveFile(app.SaveFileOptions{SuggestedName: name, DefaultExtension: "db", Filters: []app.FileFilter{{Name: "SQLite", Pattern: "*.db;*.sqlite;*.sqlite3"}}})
	if errors.Is(err, app.ErrCanceled) {
		return
	}
	failed := func(err error) {
		w.toaster.Show(trf("Failed to backup SQLite database: %s", said(err.Error())), "", ui.ToastError)
	}
	if err != nil {
		failed(err)
		return
	}
	w.toast("Backing up SQLite database...")
	w.background.run(func() func() {
		err := w.core.call("connections.copyFile", map[string]string{"id": connectionID, "path": path}, new(any))
		return func() {
			if err != nil {
				failed(err)
				return
			}
			w.say(tr("SQLite database backed up"))
		}
	})
}

// attach runs the statement for a file, keeps the file with the connection and shows it.
func (s *sidebar) attach(connectionID, path, done string) {
	w := s.workspace
	w.background.run(func() func() {
		var file attachment
		err := w.core.call("connections.planAttachment", map[string]string{"id": connectionID, "path": path}, &file)
		return func() {
			if err != nil {
				w.reportOperation(err)
				return
			}
			at := target{ConnectionID: connectionID}
			w.guardChange(at, fromSidebar, file.SQL, func() { s.attachFile(at, file, done) })
		}
	})
}

func (s *sidebar) attachFile(at target, file attachment, done string) {
	w := s.workspace
	w.background.run(func() func() {
		var changed connection
		err := w.core.runStatement(at, file.SQL, file.Name)
		if err == nil {
			err = w.core.call("connections.keepAttachment", map[string]string{"id": at.ConnectionID, "name": file.Name, "path": file.Path}, &changed)
		}
		return func() {
			w.historyChanged()
			if err != nil {
				w.reportOperation(err)
				return
			}
			s.contents.accept(changed)
			w.putConnection(changed)
			w.say(trf(done, file.Name))
			s.stale = true
			if root := s.connectionRoot(at.ConnectionID); root != nil {
				root.expanded = true
				s.contents.load(root, func() {
					if database := root.find(databaseNode, file.Name); database != nil {
						s.selected, s.shown = database, database
					}
				})
			}
		}
	})
}
