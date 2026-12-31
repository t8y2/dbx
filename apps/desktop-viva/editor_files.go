package main

import (
	"cmp"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
)

var sqlFiles = []app.FileFilter{{Name: "SQL", Pattern: "*.sql"}}

// save saves the script where it came from, and in the library at first.
func (e *sqlEditor) save() {
	e.tab.workspace.saveTab(e.tab, func(bool) { e.focus = true })
}

// saveFile writes the script to the file it came from, and asks for one at first,
// proposing a name. It reports whether the script was saved.
func (e *sqlEditor) saveFile(name string) bool {
	e.focus = true
	path := e.path
	if path == "" {
		var err error
		path, err = app.SaveFile(app.SaveFileOptions{SuggestedName: withSQLSuffix(cmp.Or(strings.TrimSpace(name), fullTitle(e.tab))), DefaultExtension: "sql", Filters: sqlFiles})
		if errors.Is(err, app.ErrCanceled) {
			return false
		}
		if err != nil {
			e.tab.workspace.toaster.Show(trf("Failed to save file: %s", err.Error()), "", ui.ToastError)
			return false
		}
	}
	if err := os.WriteFile(path, []byte(e.text()), 0o644); err != nil {
		e.tab.workspace.toaster.Show(trf("Failed to save file: %s", err.Error()), "", ui.ToastError)
		return false
	}
	e.path, e.tab.saved = path, e.text()
	e.tab.workspace.toaster.Show(tr("Saved"), filepath.Base(path), ui.ToastSuccess)
	return true
}

// open puts a file in the editor, in a tab of its own unless this one is empty.
func (e *sqlEditor) open() {
	paths, err := app.OpenFiles(app.OpenFileOptions{Filters: sqlFiles})
	if errors.Is(err, app.ErrCanceled) || err == nil && len(paths) == 0 {
		return
	}
	var data []byte
	if err == nil {
		data, err = os.ReadFile(paths[0])
	}
	if err == nil && !utf8.Valid(data) {
		err = errors.New("it is not UTF-8 text") // and saving it again would damage it
	}
	if err != nil {
		e.tab.workspace.toaster.Show(trf("Failed to open file: %s", err.Error()), "", ui.ToastError)
		return
	}
	name, sql, tab := filepath.Base(paths[0]), string(data), e.tab
	if e.text() != "" {
		tab = tab.workspace.openQuery(name, tab.at, sql)
	} else {
		e.setText(sql)
		tab.title, tab.saved = name, sql
	}
	tab.editor.path, tab.editor.focus = paths[0], true
}
