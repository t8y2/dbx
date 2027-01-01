package main

import (
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
)

type importStep int

const (
	sourceStep importStep = iota
	optionsStep
	mappingStep
	reviewStep
	runStep
)

var importStepNames = []string{"Source", "Options", "Mapping", "Review", "Run"}

const (
	conflictError  = "error"
	conflictSkip   = "skip"
	conflictUpdate = "updateExisting"
)

// tableImport is the dialog that reads a file into a table (TableImportDialog.vue).
type tableImport struct {
	open bool
	step importStep

	at      target
	given   string // the table it was opened on, or ""
	schemas []string
	tables  []string // to choose from, without a given one
	create  bool     // a new table
	table   string   // an existing one
	name    string   // of the new one
	columns []treeColumn
	filled  target // what schemas and tables were read for
	fills   int    // tells the reply of the last load of the target from one it replaced
	filling bool

	path                                string
	options                             importOptions
	titleRow, dataRow, lastRow, preview string // as typed

	file    *importPreview
	read    importPreviewRequest // what file is the preview of
	reads   int
	reading bool
	failure string
	failed  ui.TextSelectionState

	targets, types []string // of the columns of the file
	skipped        []string // where a column went that is skipped now
	conflict       string
	goOn, truncate bool
	batch          string

	sample importSample
	run    *importRun // once it has started
}

// importInto opens the dialog on a table, or on a schema for a table of the user's choice.
func (w *workspace) importInto(at target, table string) {
	d := &w.imports
	*d = tableImport{
		open: true, at: at, given: table, table: table, create: table == "", fills: d.fills, reads: d.reads,
		options: newImportOptions("csv"), preview: "50", conflict: conflictError, batch: strconv.Itoa(importBatch(w.connection(at.ConnectionID))),
	}
	d.showRows()
	d.fill(w)
}

func (d *tableImport) showRows() {
	o := d.options
	d.titleRow, d.dataRow, d.lastRow = strconv.Itoa(o.TitleRow), strconv.Itoa(o.DataStartRow), strconv.Itoa(o.LastDataRow)
}

// fill reads what the target can be, and the columns of the table that is chosen.
func (d *tableImport) fill(w *workspace) {
	d.fills++
	d.filling, d.columns = true, nil
	fill, at, table, given := d.fills, d.at, d.table, d.given
	w.background.run(func() func() {
		var profile treeProfile
		var schemas, tables []string
		var columns []treeColumn
		err := w.core.call("tree.profile", at, &profile)
		if err == nil && profile.Schemas {
			schemas, err = w.core.schemas(target{ConnectionID: at.ConnectionID, Database: at.Database})
			if at.Schema == "" {
				at.Schema = usualSchema(schemas, "")
			}
		}
		if err == nil && given == "" {
			var infos []listedTable
			infos, err = w.core.exportableTables(at)
			for _, info := range infos {
				if !info.isView() {
					tables = append(tables, info.Name)
				}
			}
		}
		if err == nil && table != "" {
			err = w.core.call("tree.columns", objectRequest{target: at, Name: table, Kind: tableKind}, &columns)
		}
		return func() {
			if d.fills != fill {
				return
			}
			d.filling, d.at, d.schemas, d.tables, d.columns = false, at, schemas, tables, columns
			d.filled = at
			if err != nil {
				d.failure = err.Error()
				return
			}
			d.remap()
		}
	})
}

func (d *tableImport) columnNames() []string {
	names := make([]string, len(d.columns))
	for i, column := range d.columns {
		names[i] = column.Name
	}
	return names
}

// remap starts the mapping again.
func (d *tableImport) remap() {
	if d.file == nil {
		d.targets, d.types, d.skipped = nil, nil, nil
		return
	}
	if d.create {
		d.targets = slices.Clone(d.file.Columns)
		d.types = make([]string, len(d.file.Columns))
		copy(d.types, d.file.Types)
	} else {
		headerless := d.options.TitleRow == 0 && (delimited(d.options.Format) || d.options.Format == "excel")
		d.targets, d.types = autoMap(d.file.Columns, d.columnNames(), headerless), nil
	}
	d.skipped = make([]string, len(d.targets))
}

func (d *tableImport) mappings() []columnMapping {
	var mappings []columnMapping
	for i, source := range d.file.Columns {
		if d.targets[i] == "" {
			continue
		}
		mapping := columnMapping{Source: source, Target: d.targets[i]}
		if d.create {
			kind := strings.TrimSpace(d.types[i])
			mapping.Type = &kind
		}
		mappings = append(mappings, mapping)
	}
	return mappings
}

// tableName is the table the rows go to.
func (d *tableImport) tableName() string {
	if d.create {
		return strings.TrimSpace(d.name)
	}
	return d.table
}

func (d *tableImport) primaryKeys() []string {
	keys := []string{}
	for _, column := range d.columns {
		if column.PrimaryKey {
			keys = append(keys, column.Name)
		}
	}
	return keys
}

// conflictProblem is why the rows that are there cannot be updated, or "".
func (d *tableImport) conflictProblem() string {
	if d.create || d.conflict != conflictUpdate {
		return ""
	}
	keys := d.primaryKeys()
	if len(keys) == 0 {
		return tr("Updating conflicts requires primary-key metadata for the target table.")
	}
	missing := slices.DeleteFunc(slices.Clone(keys), func(key string) bool { return slices.Contains(d.targets, key) })
	if len(missing) > 0 {
		return trf("Map every primary-key column to update conflicts. Missing: %s", strings.Join(missing, ", "))
	}
	if !slices.ContainsFunc(d.targets, func(name string) bool { return name != "" && !slices.Contains(keys, name) }) {
		return tr("Map at least one non-primary-key column to update conflicts.")
	}
	return ""
}

// targetReady reports whether it is known where the rows go.
func (d *tableImport) targetReady() bool {
	return d.create || d.table != "" && !d.filling && len(d.columns) > 0
}

// canOpen reports whether the user may go to a step now.
func (d *tableImport) canOpen(step importStep) bool {
	switch {
	case d.run != nil || step == runStep:
		return false
	case step == sourceStep:
		return true
	case step == optionsStep:
		return d.path != ""
	case d.file == nil || d.reading || !d.targetReady():
		return false
	case step == mappingStep:
		return len(d.file.Rows) > 0 && d.tableName() != ""
	}
	return len(d.file.Rows) > 0 && d.tableName() != "" && mappingError(d.mappings()) == "" && d.conflictProblem() == ""
}

func (d *tableImport) choose(w *workspace) {
	var all []string
	filters := make([]app.FileFilter, len(importFormats))
	for i, format := range importFormats {
		pattern := "*." + strings.Join(format.extensions, ";*.")
		filters[i] = app.FileFilter{Name: format.label, Pattern: pattern}
		all = append(all, pattern)
	}
	paths, err := app.OpenFiles(app.OpenFileOptions{Filters: append([]app.FileFilter{{Name: "Data files", Pattern: strings.Join(all, ";")}}, filters...)})
	if err != nil || len(paths) == 0 {
		w.reportPicker(err)
		return
	}
	d.path, d.file, d.failure, d.step = paths[0], nil, "", optionsStep
	d.options = newImportOptions(formatOfFile(d.path))
	d.showRows()
	if d.name == "" {
		d.name = tableForFile(d.path)
	}
	d.readFile(w)
}

func (d *tableImport) request(w *workspace) importPreviewRequest {
	return importPreviewRequest{
		ConnectionID: d.at.ConnectionID, Database: d.at.Database, Path: d.path, Format: d.options.Format,
		Options: d.options.parse(w.connection(d.at.ConnectionID).DatabaseType), Limit: typedNumber(d.preview, 1, 500, 50),
	}
}

// readFile reads the first rows. The mapping starts again when the columns are others.
func (d *tableImport) readFile(w *workspace) {
	d.reads++
	d.reading, d.failure = true, ""
	read, request := d.reads, d.request(w)
	d.read = request
	w.background.run(func() func() {
		var file importPreview
		err := w.core.call("import.preview", request, &file)
		return func() {
			if d.reads != read {
				return
			}
			if d.reading = false; err != nil {
				d.file, d.failure = nil, err.Error()
				if strings.HasPrefix(d.failure, severalTables) {
					d.runInstead(w)
				}
				return
			}
			before := d.file
			d.file = &file
			if d.options.Format == "excel" && d.options.Sheet == "" && len(file.Sheets) > 0 {
				d.options.Sheet = file.Sheets[0]
				d.read = d.request(w)
			}
			if before == nil || !slices.Equal(before.Columns, file.Columns) || d.create && !slices.Equal(before.Types, file.Types) {
				d.remap()
			}
		}
	})
}

// severalTables starts the core's error about an SQL file that is a script and not the
// rows of one table.
const severalTables = "SQL import supports one table per file; found "

// runInstead opens the dialog that runs SQL files on the file of this one.
func (d *tableImport) runInstead(w *workspace) {
	d.open = false
	w.runSQLFile(d.at, d.path)
}

// takeOptions takes in what was typed and reads the file again when it matters.
func (d *tableImport) takeOptions(w *workspace) {
	o := &d.options
	o.TitleRow = typedNumber(d.titleRow, 0, maxRowLimit, o.TitleRow)
	o.DataStartRow = typedNumber(d.dataRow, 1, maxRowLimit, o.DataStartRow)
	o.LastDataRow = typedNumber(d.lastRow, 0, maxRowLimit, o.LastDataRow)
	if o.Format != d.read.Format {
		format, trim, guard, empty := o.Format, o.Trim, o.DecodeGuard, o.EmptyAsNull
		*o = newImportOptions(format)
		o.Trim, o.DecodeGuard, o.EmptyAsNull = trim, guard, empty
	}
	if request := d.request(w); !sameJSON(request, d.read) {
		d.readFile(w) // not ui.After: a box ticked in this paint is seen in the next, which has no click
	}
}

func (d *tableImport) importRequest(w *workspace) importRequest {
	request := importRequest{
		ConnectionID: d.at.ConnectionID, Database: d.at.Database, Schema: d.at.Schema, Table: d.tableName(), Path: d.file.Path,
		Format: d.options.Format, Options: d.options.parse(w.connection(d.at.ConnectionID).DatabaseType), Mappings: d.mappings(),
		Mode: "append", Create: d.create, BatchSize: typedNumber(d.batch, 1, maxRowLimit, 500),
		Conflict: d.conflict, SkipDuplicates: d.conflict == conflictSkip, ContinueOnError: d.goOn, PrimaryKeys: d.primaryKeys(),
	}
	if d.truncate && !d.create {
		request.Mode = "truncate"
	}
	if delimited(d.options.Format) && d.file.Exact && d.options.Encoding == "auto" && d.file.Encoding != nil {
		request.Options.Encoding = d.file.Encoding
	}
	return request
}

// place is the target in words.
func (d *tableImport) place(w *workspace) string {
	parts := []string{w.connection(d.at.ConnectionID).Name, d.at.Database}
	if d.at.Schema != "" && d.at.Schema != d.at.Database {
		parts = append(parts, d.at.Schema)
	}
	if name := d.tableName(); name != "" {
		parts = append(parts, name)
	}
	return strings.Join(slices.DeleteFunc(parts, func(part string) bool { return part == "" }), " / ")
}

func (d *tableImport) fileName() string {
	if d.path == "" {
		return tr("No file selected")
	}
	return filepath.Base(d.path)
}
