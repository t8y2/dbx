package main

import (
	"errors"
	"path/filepath"
	"slices"
	"strconv"

	"github.com/vivaui/viva/app"
)

// allSchemas stands for all schemas of a PostgreSQL database in one file.
const allSchemas = "\x00all"

// databaseExport is the dialog that writes databases to SQL files (DatabaseExportDialog.vue).
type databaseExport struct {
	open  bool
	whole bool // several databases, each to a file of its own

	place         target // what is chosen in the fields
	shown         target // what they were last filled for
	databaseNames []string
	schemas       []string
	databases     pickList
	tables        pickList
	views         map[string]bool
	loads         int // tells the reply of the last load from one it replaced
	loading       bool
	failure       string // of the load

	options            dumpOptions
	partSize, rowLimit string // as typed

	run *dumpRun // once it has started
}

// exportDatabase opens the dialog on a database or a schema of it. With a table, only
// that is ticked.
func (w *workspace) exportDatabase(at target, table string) {
	w.dump.start(w, at, false)
	w.dump.load(w, table)
}

// exportDatabases opens the dialog on all databases of a connection.
func (w *workspace) exportDatabases(connectionID string) {
	w.dump.start(w, target{ConnectionID: connectionID}, true)
	w.dump.load(w, "")
}

func (d *databaseExport) start(w *workspace, at target, whole bool) {
	*d = databaseExport{open: true, whole: whole, place: at, loads: d.loads, options: defaultDumpOptions}
	if kept := w.panes.layout.Export; kept != nil {
		d.options = *kept
	}
	d.partSize, d.rowLimit = strconv.Itoa(d.options.PartMegabytes), strconv.Itoa(d.options.RowLimit)
}

// load fills the lists for the place that is chosen, and chooses where there is one
// choice or a usual one.
func (d *databaseExport) load(w *workspace, table string) {
	d.loads++
	d.loading, d.failure, d.shown = true, "", d.place
	load, at, whole := d.loads, d.place, d.whole
	w.background.run(func() func() {
		var profile treeProfile
		var schemas []string
		var tables []listedTable
		databases, err := w.core.databases(target{ConnectionID: at.ConnectionID})
		if err == nil && at.Database == "" && len(databases) == 1 {
			at.Database = databases[0]
		}
		if err == nil && !whole && at.Database != "" {
			err = w.core.call("tree.profile", at, &profile)
			if err == nil && profile.Schemas {
				schemas, err = w.core.schemas(target{ConnectionID: at.ConnectionID, Database: at.Database})
				at.Schema = usualSchema(schemas, at.Schema)
			} else if !profile.Schemas {
				at.Schema = at.Database
			}
			if err == nil && at.Schema != "" && at.Schema != allSchemas {
				tables, err = w.core.exportableTables(at)
			}
		}
		return func() {
			if d.loads != load {
				return
			}
			d.loading, d.databaseNames, d.schemas = false, databases, schemas
			d.place, d.shown = at, at
			if err != nil {
				d.failure = err.Error()
			}
			if whole {
				d.databases.set(databases, func(string) bool { return true })
				return
			}
			d.setTables(tables, table)
		}
	})
}

// usualSchema is the schema to start with: the one that was asked for, or else public or
// the first.
func usualSchema(schemas []string, wanted string) string {
	switch {
	case wanted == allSchemas || slices.Contains(schemas, wanted):
		return wanted
	case slices.Contains(schemas, "public"):
		return "public"
	case len(schemas) > 0:
		return schemas[0]
	}
	return ""
}

func (d *databaseExport) setTables(tables []listedTable, only string) {
	names := make([]string, len(tables))
	d.views = map[string]bool{}
	for i, table := range tables {
		names[i] = table.Name
		d.views[table.Name] = table.isView()
	}
	if !slices.Contains(names, only) {
		only = ""
	}
	d.tables.set(names, func(name string) bool { return only == "" || name == only })
	if d.views[only] {
		d.options.Objects = true // a view is one of those
	}
}

func (d *databaseExport) ready() bool {
	content := d.options.Structure || d.options.Data
	switch {
	case d.loading || d.failure != "" || !content && !d.options.Objects:
		return false
	case d.whole:
		return len(d.databases.chosen()) > 0
	case d.place.Schema == allSchemas:
		return true
	}
	return d.place.Schema != "" && (!content || len(d.tables.names) == 0 || len(d.tables.chosen()) > 0)
}

// requests asks where to write and returns what the core is to do, or nothing when the
// user thinks better of it.
func (d *databaseExport) requests(w *workspace) ([]dumpRequest, string) {
	d.options.PartMegabytes = typedNumber(d.partSize, minPartMegabytes, maxPartMegabytes, 100)
	d.options.RowLimit = typedNumber(d.rowLimit, 1, maxRowLimit, 1)
	kept := d.options
	w.keepLayout(func(l *layout) { l.Export = &kept })
	request, extension := d.options.request(), d.options.extension()
	request.ConnectionID = d.place.ConnectionID
	if d.whole {
		folder, err := app.OpenDirectory(app.OpenDirectoryOptions{Title: "Select export directory"})
		if err != nil {
			w.reportPicker(err)
			return nil, ""
		}
		var requests []dumpRequest
		for _, database := range d.databases.chosen() {
			request.Database, request.Schema = database, database
			if c := w.connection(d.place.ConnectionID); c != nil && c.DatabaseType == "postgres" {
				request.Schema = "" // all of them in one file
			}
			request.Path = filepath.Join(folder, safeFileName(database)+"."+extension)
			requests = append(requests, request)
		}
		return requests, folder
	}
	request.Database, request.Schema = d.place.Database, d.place.Schema
	stem := d.place.Database
	if d.place.Schema == allSchemas {
		request.Schema = ""
	} else {
		chosen := d.tables.chosen()
		if len(chosen) == 1 {
			stem = chosen[0]
		}
		if (d.options.Structure || d.options.Data) && len(chosen) < len(d.tables.names) {
			request.Tables = chosen
		}
	}
	path, err := app.SaveFile(app.SaveFileOptions{
		SuggestedName: safeFileName(stem) + "." + extension, DefaultExtension: extension,
		Filters: []app.FileFilter{{Name: map[string]string{"zip": "ZIP", "sql": "SQL"}[extension], Pattern: "*." + extension}},
	})
	if err != nil {
		w.reportPicker(err)
		return nil, ""
	}
	request.Path = path
	return []dumpRequest{request}, path
}

// reportPicker tells why a file could not be chosen, unless the user did not want to.
func (w *workspace) reportPicker(err error) {
	if !errors.Is(err, app.ErrCanceled) {
		w.report(err)
	}
}
