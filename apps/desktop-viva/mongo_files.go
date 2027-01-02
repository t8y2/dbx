package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mongoExport is the documents a query finds, to be written to a file.
type mongoExport struct {
	target
	ID         string `json:"exportId"`
	Collection string `json:"collection"`
	Filter     string `json:"filter,omitempty"`
	Sort       string `json:"sort,omitempty"`
	Projection string `json:"projection,omitempty"`
	Collation  string `json:"collation,omitempty"`
	Format     string `json:"format"`
	Header     bool   `json:"includeHeader"`
	Gzip       bool   `json:"gzip"`
	Path       string `json:"filePath"`
}

type mongoExportFormat struct {
	label, format, extension string
}

var mongoExportFormats = []mongoExportFormat{
	{"CSV", "csv", "csv"}, {"NDJSON", "ndjson", "ndjson"}, {"JavaScript (mongosh)", "js", "js"}, {"BSON dump", "bson", "bson"}, {"BSON dump (gzip)", "bson", "bson.gz"},
}

// exportDocuments asks for a file and writes the documents of a collection to it.
func (w *workspace) exportDocuments(request mongoExport, format mongoExportFormat) {
	path, err := app.SaveFile(app.SaveFileOptions{
		SuggestedName: safeFileName(request.Collection) + "." + format.extension, DefaultExtension: format.extension[strings.LastIndexByte(format.extension, '.')+1:],
		Filters: []app.FileFilter{{Name: format.label, Pattern: "*." + format.extension}},
	})
	if err != nil {
		w.reportPicker(err)
		return
	}
	request.Path, request.Format, request.Gzip, request.Header = path, format.format, strings.HasSuffix(format.extension, ".gz"), true
	task := &backgroundTask{icon: lucide.LoaderCircle, spins: true, title: filepath.Base(path), path: path}
	runTask(w, task, "mongo.export", request, func(progress struct {
		Read  int `json:"documentsRead"`
		Total int `json:"totalDocuments"`
	}) {
		task.counts = trf("%s documents", grouped(progress.Read))
		if progress.Total > 0 {
			task.share = float32(progress.Read) / float32(progress.Total)
			task.counts = grouped(progress.Read) + " / " + grouped(progress.Total)
		}
	}, func() {
		switch task.state {
		case taskDone:
			w.tasks.say(w, "Exported", path)
		case taskFailed:
			w.toaster.Show(trf("Export failed: %s", task.failure), "", ui.ToastError)
		case taskCancelled:
			task.detail = func() { smallText(tr("No file was written.")) }
		}
	})
}

// mongoParseOptions is MongoImportParseOptions of the core.
type mongoParseOptions struct {
	Encoding    string            `json:"encoding"`
	Delimiter   string            `json:"delimiter"`
	Header      bool              `json:"hasHeader"`
	Trim        bool              `json:"trim"`
	EmptyAsNull bool              `json:"emptyAsNull"`
	TypeMode    string            `json:"typeMode"`
	ObjectIDs   bool              `json:"recognizeObjectIdHex"`
	SkipErrors  bool              `json:"skipErrorRows"`
	ColumnTypes map[string]string `json:"columnTypes"`
}

type mongoImportPreview struct {
	Format  string `json:"format"`
	Columns []struct {
		Name string `json:"name"`
		Type string `json:"inferredType"`
	} `json:"columns"`
	Rows      []map[string]json.RawMessage `json:"rows"`
	Numbers   []int                        `json:"rowNumbers"`
	Errors    []mongoImportIssue           `json:"errors"`
	Estimated int                          `json:"estimatedRows"`
}

type mongoImportIssue struct {
	Message string `json:"message"`
}

type mongoImportProgress struct {
	Phase     string             `json:"phase"`
	Read      int                `json:"rowsRead"`
	Inserted  int                `json:"rowsInserted"`
	Failed    int                `json:"rowsFailed"`
	Batches   int                `json:"batchesCommitted"`
	Total     int                `json:"totalRows"`
	ErrorRows []mongoImportIssue `json:"errorRows"`
}

type mongoImportStep int

const (
	mongoSourceStep mongoImportStep = iota
	mongoConfirmStep
	mongoRunStep
)

// mongoImport is the dialog that reads documents from a file into a collection.
type mongoImport struct {
	open    bool
	object  objectRequest
	step    mongoImportStep
	path    string
	format  string
	options mongoParseOptions
	batch   string

	asked   string // what the preview was asked for
	asks    int
	loading bool
	preview *mongoImportPreview
	failure string

	task     *backgroundTask
	progress mongoImportProgress
	text     ui.TextSelectionState
}

func (w *workspace) importDocuments(object objectRequest) {
	w.mongo.reading = mongoImport{open: true, object: object, format: "csv", batch: "500", options: mongoParseOptions{
		Encoding: "auto", Delimiter: ",", Header: true, EmptyAsNull: true, TypeMode: "auto",
	}}
}

func (d *mongoImport) choose(w *workspace) {
	paths, err := app.OpenFiles(app.OpenFileOptions{Filters: []app.FileFilter{{Name: "MongoDB data", Pattern: "*.bson;*.gz;*.csv;*.json;*.ndjson;*.jsonl;*.tsv"}}})
	if err != nil || len(paths) == 0 {
		w.reportPicker(err)
		return
	}
	d.path, d.step, d.preview, d.failure, d.options.ColumnTypes = paths[0], mongoSourceStep, nil, "", nil
	switch name := strings.ToLower(d.path); {
	case strings.HasSuffix(name, ".bson"), strings.HasSuffix(name, ".bson.gz"):
		d.format = "bson"
	case strings.HasSuffix(name, ".ndjson"), strings.HasSuffix(name, ".jsonl"):
		d.format = "ndjson"
	case strings.HasSuffix(name, ".json"):
		d.format = "json"
	case strings.HasSuffix(name, ".tsv"):
		d.format, d.options.Delimiter = "csv", "\t"
	default:
		d.format = "csv"
	}
}

// follow reads the first documents of the file again when the options changed.
func (d *mongoImport) follow(w *workspace) {
	if d.path == "" || d.step != mongoSourceStep {
		return
	}
	options := d.options
	options.SkipErrors = false // it changes nothing of what is shown
	request := map[string]any{"filePath": d.path, "format": d.format, "parseOptions": options, "previewLimit": 50}
	asked, _ := json.Marshal(request)
	if string(asked) == d.asked {
		return
	}
	d.asked, d.loading = string(asked), true
	d.asks++
	asks := d.asks
	w.background.run(func() func() {
		preview := new(mongoImportPreview)
		err := w.core.call("mongo.importPreview", request, preview)
		return func() {
			if d.asks != asks {
				return
			}
			if d.loading, d.failure = false, ""; err != nil {
				d.preview, d.failure = nil, err.Error()
				return
			}
			d.preview = preview
		}
	})
}

func (d *mongoImport) ready() bool {
	return d.preview != nil && !d.loading && d.failure == "" && d.preview.Format == d.format && (len(d.preview.Errors) == 0 || d.options.SkipErrors)
}

func (d *mongoImport) batchSize() int { return typedNumber(d.batch, 100, 5000, 500) }

func (d *mongoImport) start(w *workspace) {
	object := d.object
	about := fmt.Sprintf("db.%s.insertMany(/* %d documents from %s */)", object.Name, d.preview.Estimated, filepath.Base(d.path))
	request := struct {
		target
		ID         string            `json:"importId"`
		Collection string            `json:"collection"`
		Path       string            `json:"filePath"`
		Format     string            `json:"format"`
		Options    mongoParseOptions `json:"parseOptions"`
		Batch      int               `json:"batchSize"`
	}{object.target, "", object.Name, d.path, d.format, d.options, d.batchSize()}
	w.gate.ask(w, object.target, "MongoDB import", about, func() {
		d.step, d.progress = mongoRunStep, mongoImportProgress{Phase: "preparing"}
		task := &backgroundTask{icon: lucide.FileUp, title: trf("Import: %s", object.Name)}
		d.task = task
		runTask(w, task, "mongo.import", request, func(progress mongoImportProgress) {
			if d.task == task {
				d.progress = progress
			}
			task.counts = trf("%s documents", grouped(progress.Inserted))
			if progress.Total > 0 {
				task.share = float32(progress.Read) / float32(progress.Total)
			}
		}, func() {
			w.documentsChanged(object.target, object.Name)
			if task.state != taskDone {
				return
			}
			w.toast(trf("Imported %d documents", d.progress.Inserted))
			if d.task == task && d.progress.Failed == 0 {
				d.open = false
			}
		})
	})
}

// documentsChanged reads the documents of a collection again where they are shown and
// nothing of them is being changed.
func (w *workspace) documentsChanged(at target, collection string) {
	for _, page := range w.tabs {
		p, ok := page.(*documentsPage)
		if !ok || p.at != at || p.object.Name != collection || p.reader.editing || p.rows.results.pending() > 0 || p.shown == nil {
			continue
		}
		p.refresh()
	}
}

var mongoImportTypes = []string{"string", "boolean", "integer", "decimal", "date", "objectId", "object", "array", "mixed"}

var mongoTypeNames = map[string]string{
	"string": "String", "boolean": "Boolean", "integer": "Integer", "decimal": "Decimal", "date": "Date", "objectId": "ObjectId",
	"object": "Object", "array": "Array", "mixed": "Mixed",
}

var mongoImportFormatNames = map[string]string{"csv": "CSV", "json": "JSON", "ndjson": "NDJSON", "bson": "BSON dump"}
var encodingNames = map[string]string{
	"auto": "Auto-detect", "utf8": "UTF-8", "gbk": "GBK / GB18030", "windows1252": "Windows-1252", "utf16Le": "UTF-16 LE", "utf16Be": "UTF-16 BE",
}
var typeModeNames = map[string]string{"string": "All strings", "auto": "Auto detect", "extendedJson": "Extended JSON"}

func (d *mongoImport) declare(w *workspace) {
	if !d.open {
		return
	}
	d.follow(w)
	running := d.task != nil && d.task.running()
	_, closed := workDialog{title: "Import data", icon: lucide.FileUp, width: 980, busy: running, page: int(d.step), compact: true}.declare(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.Row().Basis(0).Grow(1).Height(40).PadX(12).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).Children(func() {
				smallText(tr("Target collection")).Shrink(0)
				ui.Text(d.object.Database + "." + d.object.Name).FontSize(14).Weight(gfx.WeightMedium).Ellipsis()
			})
			label := "Select File"
			if d.path != "" {
				label = "Change File"
			}
			if enabled(textButton(label, outlineButton, &lucide.Upload).Height(40), d.step != mongoRunStep).Clicked() {
				ui.After(func() { d.choose(w) })
			}
		})
		switch d.step {
		case mongoSourceStep:
			d.declareSource()
		case mongoConfirmStep:
			ui.Column().FillWidth().Gap(8).Children(func() {
				for _, line := range []string{
					"Documents will be appended. Existing documents are not truncated or upserted.", trf("Batch size: %d", d.batchSize()),
					"Duplicate _id values stop the import. Already committed batches are not rolled back.",
				} {
					ui.Wrap(tr(line)).FontSize(14).LineHeight(20).FillWidth()
				}
			})
		default:
			d.declareRun()
		}
	}, func() {
		ui.Spacer()
		switch {
		case running:
			if enabled(wizardButton("Cancel", dangerButton, lucide.Square), !d.task.cancelling).Clicked() {
				d.task.cancel()
			}
		case wizardButton("Close", outlineButton, lucide.X).Clicked():
			d.open = false
		}
		if d.step == mongoConfirmStep {
			if wizardButton("Back", outlineButton, lucide.ArrowLeft).Clicked() {
				d.step = mongoSourceStep
			}
			if wizardButton("Start Import", primaryButton, lucide.Upload).Clicked() {
				ui.After(func() { d.start(w) })
			}
		}
		if d.step == mongoSourceStep && enabled(wizardButton("Next", primaryButton, lucide.ArrowRight), d.ready()).Clicked() {
			d.step = mongoConfirmStep
		}
	})
	if closed {
		d.open = false
	}
}

func (d *mongoImport) declareSource() {
	o := &d.options
	before, name := []any{d.format, o.Header, o.TypeMode}, ""
	if d.path != "" {
		name = filepath.Base(d.path)
	}
	var cells []func()
	cell := func(label string, control func()) {
		cells = append(cells, func() { titled(label, control).Basis(0).Grow(1).Items(ui.Start) })
	}
	cell("Source format", func() {
		ui.Select(&d.format, []string{"csv", "json", "ndjson", "bson"}, func(f string) string { return tr(mongoImportFormatNames[f]) }).Label(tr("Source format")).Height(32).FontSize(12)
	})
	if d.format != "bson" {
		cell("Encoding", func() {
			ui.Select(&o.Encoding, []string{"auto", "utf8", "gbk", "windows1252", "utf16Le", "utf16Be"}, func(e string) string { return tr(encodingNames[e]) }).Label(tr("Encoding")).Height(32).FontSize(12)
		})
	}
	if d.format == "csv" {
		cell("Delimiter", func() {
			ui.TextField(&o.Delimiter, tr("Delimiter"), "").FillWidth().Height(32).FontSize(12).Mono()
		})
	}
	if d.format != "bson" {
		cell("Type mode", func() {
			ui.Select(&o.TypeMode, []string{"string", "auto", "extendedJson"}, func(m string) string { return tr(typeModeNames[m]) }).Label(tr("Type mode")).Height(32).FontSize(12)
		})
	}
	cell("Batch size", func() { ui.TextField(&d.batch, tr("Batch size"), "").FillWidth().Height(32).FontSize(12) })
	cell("Source file", func() { shownValue(cmp.Or(name, tr("No file selected"))) })
	// Three to a row, as the grid of the web client.
	panel().Gap(12).Children(func() {
		for i := 0; i < len(cells); i += 3 {
			ui.KeyInt(i)
			ui.Row().FillWidth().Gap(12).Items(ui.Start).Children(func() {
				for column := range 3 {
					ui.KeyInt(column)
					if i+column < len(cells) {
						cells[i+column]()
					} else {
						ui.Column().Basis(0).Grow(1)
					}
				}
			})
		}
	})
	if !slices.Equal(before, []any{d.format, o.Header, o.TypeMode}) {
		o.ColumnTypes = nil
	}
	panel().Gap(8).Children(func() {
		line := func(left *bool, label string, right *bool, other string) {
			ui.Row().FillWidth().Gap(16).Children(func() {
				ui.Row().Basis(0).Grow(1).Children(func() { smallCheck(left, label) })
				ui.Row().Basis(0).Grow(1).Children(func() {
					if right != nil {
						smallCheck(right, other)
					}
				})
			})
		}
		if d.format == "bson" {
			smallCheck(&o.SkipErrors, "Skip error rows")
			return
		}
		line(&o.Header, "First row is header", &o.Trim, "Trim values")
		line(&o.EmptyAsNull, "Empty cells as null", &o.ObjectIDs, "Treat 24-character hex as ObjectId")
		line(&o.SkipErrors, "Skip error rows", nil, "")
	})
	switch {
	case d.failure != "":
		failureLine(d.failure, &d.text)
	case d.preview != nil:
		d.declarePreview()
	case d.loading:
		smallText(tr("Refreshing preview…"))
	}
}

func (d *mongoImport) declarePreview() {
	preview := d.preview
	smallText(trf("%d documents estimated", preview.Estimated))
	width := max(170, (938-44)/float32(max(len(preview.Columns), 1))) // few of them share the room
	typed := d.format == "csv" && d.options.TypeMode != "extendedJson"
	ui.Scroll().FillWidth().MaxHeight(224).Radius(6).Border(1, hairline).Sideways().Children(func() {
		ui.Column().Width(44 + width*float32(len(preview.Columns))).Children(func() {
			row := func(height float32, number string, cell func(column int)) {
				ui.Row().FillWidth().Height(height).Shrink(0).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
					mark := ui.Text(number).FontSize(12).Color(mutedInk).Width(44).Shrink(0).PadX(8)
					if number == "#" {
						mark.Color(ink).Weight(gfx.WeightBold)
					}
					for column := range preview.Columns {
						ui.KeyInt(column)
						ui.Column().Width(width).Shrink(0).PadX(8).Children(func() { cell(column) })
					}
				})
			}
			head := float32(28)
			if d.format != "bson" {
				head = 52
			}
			row(head, "#", func(i int) {
				column := preview.Columns[i]
				ui.Text(column.Name).FontSize(12).Weight(gfx.WeightMedium).Ellipsis()
				kind := cmp.Or(d.options.ColumnTypes[column.Name], column.Type)
				switch {
				case typed:
					chosen := kind
					ui.Select(&chosen, mongoImportTypes, func(kind string) string { return tr(mongoTypeNames[kind]) }).Label(trf("Type for %s", column.Name)).Width(136).Height(24).FontSize(11)
					if chosen != kind {
						types := map[string]string{column.Name: chosen}
						for name, kind := range d.options.ColumnTypes {
							if name != column.Name {
								types[name] = kind
							}
						}
						d.options.ColumnTypes = types
					}
				case d.format != "bson":
					smallText("(" + kind + ")")
				}
			})
			for i, document := range preview.Rows {
				number := i + 1
				if i < len(preview.Numbers) {
					number = preview.Numbers[i]
				}
				ui.KeyInt(i)
				row(25, fmt.Sprint(number), func(column int) {
					text := "null"
					if value := document[preview.Columns[column].Name]; len(value) > 0 {
						if json.Unmarshal(value, &text) != nil {
							text = string(value)
						}
					}
					ui.Text(text).FontSize(12).Mono().Ellipsis()
				})
			}
		})
	})
	if len(preview.Errors) > 0 {
		var lines []string
		for _, issue := range preview.Errors {
			lines = append(lines, issue.Message)
		}
		failureLine(strings.Join(lines, "\n"), &d.text)
	}
}

func (d *mongoImport) declareRun() {
	p, task := d.progress, d.task
	state := map[string]string{"preparing": "Preparing", "parsing": "Parsing", "writing": "Writing", "done": "Done"}[p.Phase]
	switch task.state {
	case taskCancelled:
		state = "Import cancelled"
	case taskFailed:
		state = "Import failed"
	}
	ui.Column().FillWidth().Gap(8).Children(func() {
		ui.Text(tr(state)).FontSize(14).Weight(gfx.WeightMedium)
		for _, line := range []struct {
			name  string
			count int
		}{{"Rows read", p.Read}, {"Rows inserted", p.Inserted}, {"Rows failed", p.Failed}, {"Batches committed", p.Batches}} {
			ui.Textf("%s: %d", line.name, line.count).FontSize(14)
		}
		var lines []string
		if task.failure != "" && task.state == taskFailed {
			lines = append(lines, task.failure)
		}
		for _, issue := range p.ErrorRows {
			lines = append(lines, issue.Message)
		}
		if len(lines) > 0 {
			failureLine(strings.Join(lines, "\n"), &d.text)
		}
	})
	if task.running() {
		ui.Canvas().RequestFrameIn(100 * time.Millisecond)
	}
}
