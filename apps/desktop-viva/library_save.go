package main

import (
	"errors"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// sqlLibrary is the saved queries as last read, and what is being done with them. Its
// panel is in library_panel.go.
type sqlLibrary struct {
	savedLibrary
	loaded  bool
	version int        // counts the reads, for what is made from the library
	writing sync.Mutex // one change at a time, each made to what is stored
	saving  saveDialog
	panel   libraryPanel
}

// loadLibrary reads the library.
func (w *workspace) loadLibrary() { w.changeLibrary(nil, nil) }

// changeLibrary makes a change to the library as it is stored now, which another client
// may have changed too, and shows the result. change runs off the UI thread; then is
// called on it, if it is not nil, with the error of the change.
func (w *workspace) changeLibrary(change func(library *savedLibrary) error, then func(error)) {
	w.background.run(func() func() {
		w.library.writing.Lock()
		defer w.library.writing.Unlock()
		library, err := w.core.savedLibrary()
		if err == nil && change != nil {
			err = change(&library)
			if again, reading := w.core.savedLibrary(); reading == nil {
				library = again
			}
		}
		read := err == nil || change != nil
		return func() {
			if read {
				w.library.savedLibrary, w.library.loaded = library, true
				w.library.version++
				w.sidebar.libraryChanged()
			}
			if then != nil {
				then(err)
			} else {
				w.report(err)
			}
		}
	})
}

// savedQuery is the saved query a tab shows, or nil.
func (tab *queryTab) savedQuery() *savedFile { return tab.workspace.library.file(tab.savedID) }

// saveTab saves the SQL of a tab: to the file it came from, over the saved query it shows,
// or as a new one the user names. done tells whether it was saved.
func (w *workspace) saveTab(tab *queryTab, done func(saved bool)) {
	if tab.source != nil {
		tab.source.save(tab, done)
		return
	}
	if tab.editor.path != "" {
		done(tab.editor.saveFile(""))
		return
	}
	saved := tab.savedQuery()
	if saved == nil {
		w.library.saving.start(w, tab, done)
		return
	}
	file := *saved
	w.storeTab(tab, file, func(_ savedFile, err error) {
		if err != nil {
			w.toaster.Show(trf("Failed to save SQL: %s", err.Error()), "", ui.ToastError)
		} else {
			w.toaster.Show(tr("SQL saved"), "", ui.ToastDefault)
		}
		done(err == nil)
	})
}

// storeTab stores the SQL of a tab, with where it runs, as file, and has the tab show it.
func (w *workspace) storeTab(tab *queryTab, file savedFile, then func(savedFile, error)) {
	sql := tab.editor.text()
	file.ConnectionID, file.Database, file.Schema, file.Catalog = tab.at.ConnectionID, tab.at.Database, tab.at.Schema, ""
	file.SQL, file.HasSQL, file.Updated = sql, true, timestamp()
	w.changeLibrary(func(library *savedLibrary) error {
		if err := library.checkName(file); err != nil {
			return err
		}
		if file.ID == "" {
			file = library.addFile(file)
		} else if stored := library.file(file.ID); stored != nil {
			file.FolderID, file.Order, file.Opened, file.OpenedAt = stored.FolderID, stored.Order, stored.Opened, stored.OpenedAt
		}
		return w.core.saveLibrary(savedLibrary{Files: []savedFile{file}})
	}, func(err error) {
		if err == nil {
			tab.savedID, tab.title, tab.saved = file.ID, file.Name, sql
			numberTabs(w.tabs)
		}
		then(file, err)
	})
}

// openSaved shows a saved query, in the tab it is open in or a new one. here opens it on
// the database of the tab on screen instead of its own.
func (w *workspace) openSaved(file savedFile, here bool) *queryTab {
	shown := w.tab()
	defer w.noteOpened(file.ID)
	at := target{ConnectionID: file.ConnectionID, Database: file.Database, Schema: file.Schema}
	switch {
	case file.DefaultQuery: // of its database, wherever the tab on screen is
	case (here || prefs.SavedTarget == currentTarget) && shown != nil:
		at = shown.at
	case at.Database == "" && shown != nil && (at.ConnectionID == "" || at.ConnectionID == shown.at.ConnectionID):
		at = shown.at
	case at.Database == "":
		if c := w.connection(at.ConnectionID); c != nil {
			at.Database = c.Database
		}
	}
	for _, tab := range w.queryTabs() {
		if tab.savedID == file.ID {
			tab.at = at
			w.activate(tab)
			return tab
		}
	}
	tab := w.openQuery(file.Name, at, file.SQL)
	tab.savedID, tab.editor.focus = file.ID, true
	return tab
}

// noteOpened counts that a saved query was opened, for the start page.
func (w *workspace) noteOpened(id string) {
	w.changeLibrary(func(library *savedLibrary) error {
		file := library.file(id)
		if file == nil {
			return nil
		}
		file.Opened++
		file.OpenedAt, file.HasSQL = timestamp(), false
		return w.core.saveLibrary(savedLibrary{Files: []savedFile{*file}})
	}, func(error) {}) // it is only a hint
}

// renameSaved gives a saved query another name, also on the tab that shows it.
func (w *workspace) renameSaved(id, name string) {
	name = withSQLSuffix(name)
	w.changeLibrary(func(library *savedLibrary) error {
		file := library.file(id)
		if file == nil || file.Name == name {
			return nil
		}
		file.Name, file.Updated, file.HasSQL = name, timestamp(), false
		if err := library.checkName(*file); err != nil {
			return err
		}
		return w.core.saveLibrary(savedLibrary{Files: []savedFile{*file}})
	}, func(err error) {
		if err != nil {
			w.toaster.Show(trf("Failed to rename SQL: %s", err.Error()), "", ui.ToastError)
			return
		}
		for _, tab := range w.queryTabs() {
			if file := tab.savedQuery(); file != nil {
				tab.title = file.Name
			}
		}
		numberTabs(w.tabs)
	})
}

// deleteSaved deletes files and folders with all that is in them, and closes the tabs that
// show them.
func (w *workspace) deleteSaved(files, folders []string, then func()) {
	gone := slices.Clone(files)
	for _, folder := range folders {
		for _, file := range w.library.filesWithin(folder) {
			gone = append(gone, file.ID)
		}
	}
	w.changeLibrary(func(*savedLibrary) error {
		for _, id := range files {
			if err := w.core.deleteSavedFile(id); err != nil {
				return err
			}
		}
		for _, id := range folders {
			if err := w.core.deleteSavedFolder(id); err != nil {
				return err
			}
		}
		return nil
	}, func(err error) {
		w.report(err)
		for _, tab := range w.queryTabs() {
			if slices.Contains(gone, tab.savedID) && w.library.file(tab.savedID) == nil {
				w.removeTab(tab)
			}
		}
		if err == nil && then != nil {
			then()
		}
	})
}

// saveDialog asks for the name and the folder of a query that is saved for the first time.
type saveDialog struct {
	open     bool
	tab      *queryTab
	done     func(saved bool)
	name     ui.Field
	proposed string // the name as it was made up
	folder   string // an ID, or one of the two below
	naming   bool   // a new folder
	newName  ui.Field
	busy     bool
}

const (
	noFolder       = "root"
	databaseFolder = "database" // the one named after the database, made when it is used
)

var spaces = regexp.MustCompile(`\s+`)

// libraryName is a title as the name of a saved query (defaultSavedSqlName).
func libraryName(title string) string {
	return withSQLSuffix(spaces.ReplaceAllString(strings.TrimSpace(title), "_"))
}

func (d *saveDialog) start(w *workspace, tab *queryTab, done func(bool)) {
	name := libraryName(tab.title)
	if tab.title == "" {
		name = libraryName(tab.baseTitle() + "_query_" + strconv.Itoa(tab.id))
	}
	*d = saveDialog{open: true, tab: tab, done: done, proposed: name, folder: noFolder}
	d.name.SetText(name)
	d.name.Select(0, len(name))
	if tab.at.Database == "" || w.connection(tab.at.ConnectionID) == nil {
		return
	}
	d.folder = databaseFolder
	if folder := w.library.databaseFolder(tab.at); folder != "" {
		d.folder = folder
	}
}

// databaseFolder is the folder of a connection that is named after a database, or "".
func (l *savedLibrary) databaseFolder(at target) string {
	for _, folder := range l.Folders {
		if folder.ConnectionID == at.ConnectionID && folder.Name == at.Database {
			return folder.ID
		}
	}
	return ""
}

func (d *saveDialog) close(saved bool) {
	done := d.done
	*d = saveDialog{}
	done(saved)
}

func (d *saveDialog) declare(w *workspace) {
	if !d.open {
		return
	}
	ui.Key("save query")
	cancel, save, asFile := false, false, false
	dismissed, closed := dialog{title: tr("Save to SQL Library"), width: 420}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Column().FillWidth().Gap(6).Children(func() {
				ui.Text(tr("File name")).FontSize(12).LineHeight(12).Weight(gfx.WeightMedium).Color(mutedInk)
				save = ui.TextField(&d.name, tr("File name"), "").FillWidth().AutoFocus().Submitted()
			})
			ui.Column().FillWidth().Gap(6).Children(func() { d.declareFolder(w) })
		})
	}, func() {
		ui.Spacer()
		asFile = textButton(tr("Save Locally"), outlineButton, nil).Clicked()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		ready := !d.busy && strings.TrimSpace(d.name.Text()) != ""
		save = (enabled(textButton(tr("Save"), primaryButton, nil), ready).Clicked() || save) && ready
	})
	switch {
	case d.busy: // the reply that is on its way ends the dialog
	case save:
		d.save(w)
	case asFile:
		tab, name := d.tab, d.name.Text()
		if tab.editor.saveFile(name) {
			d.close(true)
		}
	case cancel || dismissed || closed:
		d.close(false)
	}
}

func (d *saveDialog) declareFolder(w *workspace) {
	ui.Row().FillWidth().Height(16).Items(ui.Center).Children(func() {
		ui.Text(tr("Folder")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
		ui.Spacer()
		if d.naming {
			return
		}
		add := ui.ButtonBase(tr("New Folder")).Gap(4).Items(ui.Center).Focus(focusLook())
		add.Children(func() {
			ui.Icon(lucide.FolderPlus).Size(12, 12).Color(primaryInk)
			ui.Text(tr("New Folder")).FontSize(12).Color(primaryInk)
		})
		if add.Clicked() {
			d.naming = true
			d.newName.SetText("")
		}
	})
	if d.naming {
		ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
			field := ui.TextField(&d.newName, tr("New Folder"), tr("New Folder")).Basis(0).Grow(1).AutoFocus()
			named := strings.TrimSpace(d.newName.Text()) != ""
			if enabled(textButton(tr("Confirm"), primaryButton, nil), named).Clicked() || field.Submitted() && named {
				d.addFolder(w)
			}
			if textButton(tr("Cancel"), quietButton, nil).Clicked() {
				d.naming = false
			}
		})
		return
	}
	choices := []string{noFolder}
	if d.folder == databaseFolder {
		choices = append(choices, databaseFolder)
	}
	folders := slices.Clone(w.library.Folders)
	slices.SortFunc(folders, func(a, b savedFolder) int {
		return compareNames(w.library.path(a.ID, " / "), w.library.path(b.ID, " / "))
	})
	for _, folder := range folders {
		choices = append(choices, folder.ID)
	}
	ui.Select(&d.folder, choices, func(id string) string {
		switch id {
		case noFolder:
			return tr("SQL Library")
		case databaseFolder:
			return d.tab.at.Database
		}
		return w.library.path(id, " / ")
	}).Label(tr("Folder")).FillWidth()
}

// addFolder makes the folder that was named and chooses it, or the one that has the name.
func (d *saveDialog) addFolder(w *workspace) {
	name, connection := strings.TrimSpace(d.newName.Text()), d.tab.at.ConnectionID
	var made string
	w.changeLibrary(func(library *savedLibrary) error {
		for _, folder := range library.Folders {
			if folder.Name == name || library.path(folder.ID, " / ") == name {
				made = folder.ID
				return nil
			}
		}
		folder := library.newFolder(connection, "", name)
		made = folder.ID
		return w.core.saveLibrary(savedLibrary{Folders: []savedFolder{folder}})
	}, func(err error) {
		if err != nil {
			w.toaster.Show(trf("Failed to create folder: %s", err.Error()), "", ui.ToastError)
			return
		}
		d.folder, d.naming = made, false
	})
}

// save stores the query. A name that was made up counts on when it is taken; one the user
// wrote is an error then.
func (d *saveDialog) save(w *workspace) {
	if d.naming && strings.TrimSpace(d.newName.Text()) != "" {
		d.addFolder(w)
		return
	}
	d.busy = true
	if d.folder != databaseFolder {
		d.store(w, savedFile{Name: libraryName(d.name.Text()), FolderID: d.folder}, false)
		return
	}
	at := d.tab.at
	w.changeLibrary(func(library *savedLibrary) error {
		if library.databaseFolder(at) != "" {
			return nil
		}
		return w.core.saveLibrary(savedLibrary{Folders: []savedFolder{library.newFolder(at.ConnectionID, "", at.Database)}})
	}, func(err error) {
		if err != nil {
			d.busy = false
			w.toaster.Show(trf("Failed to create folder: %s", err.Error()), "", ui.ToastError)
			return
		}
		d.folder = w.library.databaseFolder(at)
		d.store(w, savedFile{Name: libraryName(d.name.Text()), FolderID: d.folder}, false)
	})
}

func (d *saveDialog) store(w *workspace, file savedFile, renamed bool) {
	if file.FolderID == noFolder {
		file.FolderID = ""
	}
	w.storeTab(d.tab, file, func(stored savedFile, err error) {
		var taken nameTaken
		switch {
		case err == nil && renamed:
			w.toaster.Show(trf("The name was already taken here, so it was saved as \"%s\"", stored.Name), "", ui.ToastDefault)
		case err == nil:
			w.toaster.Show(tr("SQL saved"), "", ui.ToastDefault)
		case errors.As(err, &taken) && file.Name == d.proposed:
			d.proposed = taken.free // so that a name taken meanwhile counts on too
			file.Name = taken.free
			d.store(w, file, true)
			return
		default:
			d.busy = false
			w.toaster.Show(trf("Failed to save SQL: %s", err.Error()), "", ui.ToastError)
			return
		}
		d.close(true)
	})
}

// declareUsedQueries lists the saved queries used most on the start page.
func (w *workspace) declareUsedQueries() {
	startCard().FillWidth().Children(func() {
		ui.Row().FillWidth().Height(44).Shrink(0).PadX(16).Gap(8).Items(ui.Center).Children(func() {
			ui.Icon(lucide.History).Size(16, 16).Color(ink)
			ui.Text(tr("Query History")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		})
		files := w.library.mostUsed(6, time.Now())
		if len(files) == 0 {
			rule()
			ui.Text(tr("No SQL Library records yet")).FontSize(14).Color(mutedInk).MarginSides(32, 16, 32, 16)
		}
		for _, file := range files {
			rule()
			ui.Key(file.ID)
			row := ui.ButtonBase(file.Name).Justify(ui.Start).FillWidth().Height(60).Shrink(0).PadX(16).Gap(12).Items(ui.Center).
				Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4))).Focus(focusLook())
			row.Children(func() {
				ui.Icon(lucide.History).Size(16, 16).Shrink(0).Color(mutedInk)
				ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
					ui.Text(file.Name).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
					ui.Text(w.usedQueryPlace(file)).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
				})
				ui.Icon(lucide.FilePlus2).Size(16, 16).Shrink(0).Color(mutedInk)
			})
			if row.Clicked() {
				ui.After(func() {
					w.openSaved(file, false)
					w.toaster.Show(trf("Opened %s", file.Name), "", ui.ToastDefault)
				})
			}
		}
	})
}

func (w *workspace) usedQueryPlace(file savedFile) string {
	place := tr("Unknown connection")
	if c := w.connection(file.ConnectionID); c != nil {
		place = c.Name
	}
	for _, part := range []string{file.Database, w.library.path(file.FolderID, "/")} {
		if part != "" {
			place += " · " + part
		}
	}
	if file.Opened > 0 {
		place += trf(" · Opened %s times", strconv.Itoa(file.Opened))
	}
	return place
}
