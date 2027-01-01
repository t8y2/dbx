package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// dataDictionary is the dialog that describes tables in a document, in the steps of
// DataDictionaryDialog.vue. The web client's code makes the file; see docs.rs.
type dataDictionary struct {
	open    bool
	step    dictionaryStep
	at      target // what it was opened on
	wanted  []string
	schemas bool // the databases have some

	databases []dictionaryPlace
	places    []dictionaryPlace // the schemas of the chosen databases
	objects   []dictionaryObject
	order     []int // the chosen objects, by their place in the list
	search    string

	template string
	layout   dictionaryLayout
	margin   string // as typed
	format   string
	path     string
	stamped  bool // the time goes into the name of the file
	replaces bool
	goesOn   bool // without what cannot be read

	loading bool
	loads   int // tells the reply of the last load from one it replaced
	failure string
	running map[string]bool // the connections with an export
}

type dictionaryStep uint8

const (
	placesStep dictionaryStep = iota
	objectsStep
	templateStep
	layoutStep
	fileStep
)

var dictionarySteps = []string{"Choose databases and schemas", "Choose objects and order", "Choose template", "Adjust layout", "File path and generate"}

// dictionaryPlace is a database, or a schema of one.
type dictionaryPlace struct {
	Database string
	Schema   string
	on       bool
}

func (p dictionaryPlace) name() string {
	if p.Schema == "" || p.Schema == p.Database {
		return p.Database
	}
	return p.Database + "." + p.Schema
}

type dictionaryObject struct {
	Database string `json:"database"`
	Schema   string `json:"schema"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
}

func (o dictionaryObject) path() string {
	return dictionaryPlace{Database: o.Database, Schema: o.Schema}.name() + "." + o.Name
}

// dictionaryLayout is DictionaryLayout of dataDictionary.ts.
type dictionaryLayout struct {
	Cover        bool    `json:"includeCover"`
	Header       string  `json:"header"`
	Title        string  `json:"title"`
	Subtitle     string  `json:"subtitle"`
	Remarks      string  `json:"remarks"`
	CoverFooter  string  `json:"coverFooter"`
	Contents     bool    `json:"includeToc"`
	Breadcrumbs  bool    `json:"includeBreadcrumbs"`
	Footer       bool    `json:"includeLeftFooter"`
	LeftFooter   string  `json:"leftFooter"`
	PageNumbers  bool    `json:"includePageNumber"`
	Introduces   bool    `json:"includeIntroduction"`
	Introduction string  `json:"introduction"`
	Paper        string  `json:"paper"`
	Orientation  string  `json:"orientation"`
	Margin       float64 `json:"marginCm"`
	HeadingSize  int     `json:"headingSize"`
	BodySize     int     `json:"bodySize"`
	Details      bool    `json:"includeIndexesAndForeignKeys"`
}

var dictionaryFormats = []struct{ extension, name string }{
	{"pdf", "PDF"}, {"docx", "Word (.docx)"}, {"md", "Markdown"}, {"xlsx", "Excel (.xlsx)"}, {"html", "HTML (.html)"},
}

// dictionaryProfile is what the web client saves of the choices.
type dictionaryProfile struct {
	Version   int      `json:"version"`
	Databases []string `json:"databases"`
	Schemas   []struct {
		Database string `json:"database"`
		Name     string `json:"name"`
	} `json:"schemas"`
	Objects  []dictionaryObject `json:"objects"`
	Layout   *dictionaryLayout  `json:"layout"`
	Stamped  bool               `json:"appendTimestamp"`
	Replaces bool               `json:"overwrite"`
	GoesOn   bool               `json:"continueOnError"`
	Path     string             `json:"fileName"`
	Format   string             `json:"format"`
}

// describesTables reports whether a data dictionary can be made of a database.
func (w *workspace) describesTables(at target) bool {
	c := w.connection(at.ConnectionID)
	return c != nil && c.hasTables() && c.DatabaseType != "nebula"
}

// openDictionary opens the dialog on a database or a schema, with some of its tables
// chosen or all.
func (w *workspace) openDictionary(at target, tables []string) {
	d := &w.dictionary
	*d = dataDictionary{open: true, at: at, wanted: tables, template: "standard", format: "pdf", replaces: true, goesOn: true, loads: d.loads, running: d.running}
	d.load(w, func() (func(), error) {
		var profile treeProfile
		if err := w.core.call("tree.profile", at, &profile); err != nil {
			return nil, err
		}
		var names []string
		var err error
		if profile.RootSchemas {
			names, err = w.core.schemas(at)
		} else {
			names, err = w.core.databases(target{ConnectionID: at.ConnectionID})
		}
		if !slices.Contains(names, at.Database) && at.Database != "" {
			names = append([]string{at.Database}, names...)
		}
		return func() {
			d.schemas = profile.Schemas
			for i, name := range names {
				place := dictionaryPlace{Database: name, on: name == at.Database || at.Database == "" && i == 0}
				if profile.RootSchemas {
					place.Schema = name
				}
				d.databases = append(d.databases, place)
			}
			d.listSchemas(w, nil)
		}, err
	})
}

// load runs work in the background; what it returns takes up what it read.
func (d *dataDictionary) load(w *workspace, work func() (func(), error)) {
	d.loads++
	load := d.loads
	d.loading, d.failure = true, ""
	w.background.run(func() func() {
		then, err := work()
		return func() {
			if d.loads != load {
				return
			}
			if d.loading = false; err != nil {
				d.failure = trf("Could not read structure: %s", said(err.Error()))
				return
			}
			then()
		}
	})
}

// listSchemas reads the schemas of the chosen databases. Those that were there keep their
// choice; the first time the one the dialog was opened on is chosen, or all.
func (d *dataDictionary) listSchemas(w *workspace, then func()) {
	if !d.schemas {
		if d.places = nil; then != nil {
			then()
		}
		return
	}
	before, first := map[string]bool{}, len(d.places) == 0
	for _, place := range d.places {
		before[place.name()] = place.on
	}
	databases := chosenPlaces(d.databases)
	d.load(w, func() (func(), error) {
		var places []dictionaryPlace
		for _, database := range databases {
			names, err := w.core.schemas(target{ConnectionID: d.at.ConnectionID, Database: database.Database})
			if err != nil {
				return nil, err
			}
			for _, name := range names {
				place := dictionaryPlace{Database: database.Database, Schema: name}
				on, known := before[place.name()]
				place.on = known && on || first && (d.at.Schema == "" || database.Database == d.at.Database && name == d.at.Schema)
				places = append(places, place)
			}
		}
		return func() {
			if d.places = places; then != nil {
				then()
			}
		}, nil
	})
}

func chosenPlaces(places []dictionaryPlace) []dictionaryPlace {
	return slices.DeleteFunc(slices.Clone(places), func(place dictionaryPlace) bool { return !place.on })
}

// sources are the places the objects are in.
func (d *dataDictionary) sources() []dictionaryPlace {
	if d.schemas {
		return chosenPlaces(d.places)
	}
	return chosenPlaces(d.databases)
}

func (d *dataDictionary) listObjects(w *workspace, then func()) {
	sources := d.sources()
	d.load(w, func() (func(), error) {
		var objects []dictionaryObject
		for _, place := range sources {
			// The web client lists them so too, and keeps the order.
			var tables []listedTable
			if err := w.core.call("export.tables", target{ConnectionID: d.at.ConnectionID, Database: place.Database, Schema: place.Schema}, &tables); err != nil {
				return nil, err
			}
			for _, table := range tables {
				objects = append(objects, dictionaryObject{place.Database, place.Schema, table.Name, string(table.kind())})
			}
		}
		return func() {
			d.objects, d.order = objects, nil
			for i, object := range objects {
				if len(d.wanted) == 0 && object.Kind == string(tableKind) || slices.Contains(d.wanted, object.Name) {
					d.order = append(d.order, i)
				}
			}
			if len(d.order) == 0 {
				for i := range objects {
					d.order = append(d.order, i)
				}
			}
			if len(objects) == 0 {
				d.failure = tr("No tables to export.")
				return
			}
			then()
		}, nil
	})
}

// choose takes up the layout of a template.
func (d *dataDictionary) choose(w *workspace, template string) {
	d.template = template
	var names []string
	for _, place := range chosenPlaces(d.databases) {
		names = append(names, place.Database)
	}
	title := cmp.Or(strings.Join(names, ", "), "Data Dictionary")
	introduction := tr("A data dictionary is a collection of metadata such as object name, data type, size, and relationships with other data assets.")
	texts := map[string]string{
		"title": title, "leftFooter": title, "introduction": introduction,
		"detailedIntroduction": introduction + "\n" + tr("Detailed properties (data type, size, nullability, indexes, foreign keys, and constraints) are organized in tables."),
	}
	d.load(w, func() (func(), error) {
		var layout dictionaryLayout
		err := w.core.call("docs.template", map[string]any{"id": template, "texts": texts}, &layout)
		return func() { d.arrange(layout) }, err
	})
}

func (d *dataDictionary) arrange(layout dictionaryLayout) {
	d.layout, d.margin = layout, fmt.Sprintf("%g", layout.Margin)
}

// next goes on a step once what it shows is there.
func (d *dataDictionary) next(w *workspace) {
	if d.step == placesStep {
		d.listObjects(w, func() { d.step = objectsStep; d.choose(w, d.template) })
		return
	}
	d.step++
}

func (d *dataDictionary) canGoOn() bool {
	if d.loading {
		return false
	}
	return d.step != placesStep && len(d.order) > 0 || d.step == placesStep && len(d.sources()) > 0
}

// fileName is the name the file has when the user gives none.
func (d *dataDictionary) fileName() string {
	name := "DataDictionary"
	if sources := d.sources(); len(sources) > 0 {
		name = safeFileName(sources[0].Database)
	}
	return name + "-data-dictionary." + d.format
}

// stampedPath has the time before the extension of a path.
func stampedPath(path string, now time.Time) string {
	extension := filepath.Ext(path)
	return strings.TrimSuffix(path, extension) + now.Format("_20060102150405") + extension
}

func (d *dataDictionary) browse(w *workspace) bool {
	name := ""
	for _, format := range dictionaryFormats {
		if format.extension == d.format {
			name = format.name
		}
	}
	options := app.SaveFileOptions{SuggestedName: cmp.Or(filepath.Base(d.path), "."), DefaultExtension: d.format, Filters: []app.FileFilter{{Name: name, Pattern: "*." + d.format}}}
	if d.path == "" {
		options.SuggestedName = d.fileName()
	}
	path, err := app.SaveFile(options)
	if err != nil {
		w.reportPicker(err)
		return false
	}
	d.path = path
	return true
}

// dictionaryLabels are the words of the document.
func dictionaryLabels() map[string]string {
	word := func(name, english string) string {
		path := "dataDictionary." + name
		return trIn(path, english)
	}
	return map[string]string{
		"object": word("exportObjectHeading", "Object"), "warnings": word("exportWarningsHeading", "Warnings"), "column": word("column", "Column"),
		"type": word("type", "Type"), "length": word("length", "Length"), "precision": word("precision", "Precision"), "scale": word("scale", "Scale"),
		"primaryKey": word("primaryKey", "Primary key"), "nullable": word("nullable", "Nullable"), "unique": word("unique", "Unique"),
		"defaultValue": word("defaultValue", "Default"), "extra": word("extra", "Extra"), "comment": word("comment", "Comment"),
		"indexName": word("indexName", "Index"), "indexColumns": word("indexColumns", "Columns"), "indexType": word("indexType", "Type"),
		"constraintName": word("constraintName", "Constraint"), "refSchema": word("refSchema", "Referenced schema"),
		"refTable": word("refTable", "Referenced table"), "refColumn": word("refColumn", "Referenced column"),
		"onUpdate": word("onUpdate", "ON UPDATE"), "onDelete": word("onDelete", "ON DELETE"), "yes": word("yes", "Yes"), "no": word("no", "No"),
		"indexesHeading": word("indexesHeading", "Indexes"), "foreignKeysHeading": word("foreignKeysHeading", "Foreign keys"),
		"contentsHeading": word("contentsHeading", "Contents"), "kindTable": word("kindTable", "Table"), "kindView": word("kindView", "View"),
		"kindMaterializedView": word("kindMaterializedView", "Materialized view"),
	}
}

// request is what docs.dictionary takes.
func (d *dataDictionary) request(path, format string, replaces bool) map[string]any {
	type schema struct {
		Database string `json:"database"`
		Name     string `json:"name"`
	}
	databases, schemas, objects := []string{}, []schema{}, []dictionaryObject{}
	for _, place := range d.sources() {
		if !slices.Contains(databases, place.Database) {
			databases = append(databases, place.Database)
		}
		if place.Schema != "" {
			schemas = append(schemas, schema{place.Database, place.Schema})
		}
	}
	for _, i := range d.order {
		objects = append(objects, d.objects[i])
	}
	return map[string]any{
		"connectionId": d.at.ConnectionID, "path": path, "overwrite": replaces, "format": format, "lang": language.Code(), "databases": databases,
		"schemas": schemas, "objects": objects, "layout": d.layout, "labels": dictionaryLabels(), "continueOnError": d.goesOn,
		"texts": map[string]string{
			"skipped":       trf("%s was skipped: %s", "{table}", "{reason}"),
			"noForeignKeys": trf("%s does not report foreign keys.", "{engine}"), "noComments": trf("%s does not support table or column comments.", "{engine}"),
			"unavailable": tr("The object was not found during export."),
			"procedures":  tr("Procedures"), "functions": tr("Functions"), "triggers": tr("Triggers"),
		},
	}
}

// preview makes a PDF and shows it in the program of the system for those.
func (d *dataDictionary) preview(w *workspace) {
	path := filepath.Join(os.TempDir(), "dbx-viva-data-dictionary.pdf")
	d.write(w, d.request(path, "pdf", true), tr("Preview"), func(int) { w.report(app.OpenPath(path)) })
}

func (d *dataDictionary) export(w *workspace) {
	if strings.TrimSpace(d.path) == "" && !d.browse(w) {
		return
	}
	path := strings.TrimSpace(d.path)
	if !strings.EqualFold(filepath.Ext(path), "."+d.format) {
		d.failure = trf("Choose a file name ending in .%s.", d.format)
		return
	}
	if d.stamped {
		path = stampedPath(path, time.Now())
	}
	if d.write(w, d.request(path, d.format, d.replaces), filepath.Base(path), func(warnings int) {
		w.tasks.say(w, "Exported", path)
		if warnings > 0 {
			w.toast(trf("%d warning(s)", warnings))
		}
	}) {
		d.open = false
		w.toast("Export started in background tasks.")
	}
}

// dictionaryNews is how far a dictionary is; see DictionaryNews in docs.rs.
type dictionaryNews struct {
	Phase     string `json:"phase"`
	Completed int    `json:"completed"`
	Total     int    `json:"total"`
	Object    string `json:"object"`
	Warnings  int    `json:"warnings"`
}

// write runs an export, one for a connection at a time, and reports whether it began.
func (d *dataDictionary) write(w *workspace, request map[string]any, title string, done func(warnings int)) bool {
	id := d.at.ConnectionID
	if d.running[id] {
		d.failure = tr("An export is already running for this connection.")
		return false
	}
	if d.running == nil {
		d.running = map[string]bool{}
	}
	running := d.running // the dialog can be opened anew meanwhile
	running[id] = true
	warnings := 0
	task := &backgroundTask{icon: lucide.LoaderCircle, spins: true, title: title, path: request["path"].(string)}
	runTask(w, task, "docs.dictionary", request, func(news dictionaryNews) {
		switch news.Phase {
		case "reading":
			task.object, task.counts = news.Object, fmt.Sprintf("%d / %d", news.Completed, news.Total)
			if news.Total > 0 {
				task.share = float32(news.Completed) / float32(news.Total)
			}
		case "writing":
			task.object, task.share = tr("Generating file"), -1
		case "written":
			warnings = news.Warnings
		}
	}, func() {
		delete(running, id)
		task.object = ""
		switch task.state {
		case taskDone:
			done(warnings)
		case taskFailed:
			w.toaster.Show(trf("Data dictionary export failed: %s", said(task.failure)), "", ui.ToastError)
		}
	})
	return true
}

func (d *dataDictionary) saveProfile(w *workspace) {
	path, err := app.SaveFile(app.SaveFileOptions{SuggestedName: "data-dictionary.json", DefaultExtension: "json", Filters: []app.FileFilter{{Name: "JSON", Pattern: "*.json"}}})
	if err != nil {
		w.reportPicker(err)
		return
	}
	profile := dictionaryProfile{Version: 1, Databases: []string{}, Objects: []dictionaryObject{}, Layout: &d.layout, Stamped: d.stamped, Replaces: d.replaces, GoesOn: d.goesOn, Path: d.path, Format: d.format}
	for _, place := range chosenPlaces(d.databases) {
		profile.Databases = append(profile.Databases, place.Database)
	}
	profile.Schemas = profile.Schemas[:0:0]
	for _, place := range chosenPlaces(d.places) {
		profile.Schemas = append(profile.Schemas, struct {
			Database string `json:"database"`
			Name     string `json:"name"`
		}{place.Database, place.Schema})
	}
	for _, i := range d.order {
		profile.Objects = append(profile.Objects, d.objects[i])
	}
	data, err := json.MarshalIndent(profile, "", "  ")
	if err == nil {
		err = os.WriteFile(path, data, 0o600)
	}
	w.report(err)
}

func readDictionaryProfile(data []byte) (dictionaryProfile, bool) {
	profile := dictionaryProfile{Format: "pdf"}
	known := json.Unmarshal(data, &profile) == nil && profile.Version == 1 && profile.Layout != nil && profile.Databases != nil && profile.Objects != nil
	known = known && slices.ContainsFunc(dictionaryFormats, func(format struct{ extension, name string }) bool { return format.extension == profile.Format })
	return profile, known
}

func (d *dataDictionary) loadProfile(w *workspace) {
	paths, err := app.OpenFiles(app.OpenFileOptions{Filters: []app.FileFilter{{Name: "JSON", Pattern: "*.json"}}})
	if err != nil {
		w.reportPicker(err)
		return
	}
	data, err := os.ReadFile(paths[0])
	profile, known := readDictionaryProfile(data)
	if err != nil || !known {
		d.failure = trf("Could not read structure: %s", tr("This profile cannot be read."))
		return
	}
	d.stamped, d.replaces, d.goesOn, d.path, d.format = profile.Stamped, profile.Replaces, profile.GoesOn, profile.Path, profile.Format
	for i := range d.databases {
		d.databases[i].on = slices.Contains(profile.Databases, d.databases[i].Database)
	}
	d.listSchemas(w, func() {
		for i := range d.places {
			d.places[i].on = false
			for _, schema := range profile.Schemas {
				d.places[i].on = d.places[i].on || schema.Database == d.places[i].Database && schema.Name == d.places[i].Schema
			}
		}
		d.listObjects(w, func() {
			d.order = nil
			for _, wanted := range profile.Objects {
				if i := slices.IndexFunc(d.objects, func(object dictionaryObject) bool {
					return object.Database == wanted.Database && object.Schema == wanted.Schema && object.Name == wanted.Name
				}); i >= 0 {
					d.order = append(d.order, i)
				}
			}
			d.step = max(d.step, objectsStep)
			d.arrange(*profile.Layout)
		})
	})
}

// dictionaryItem opens the dictionary on a database, a schema or some tables.
func (s *sidebar) dictionaryItem(menu *ui.MenuItems, n *treeNode, tables []*treeNode) {
	if !s.workspace.describesTables(n.at) || !menu.Item(tr("Export Data Dictionary")).Icon(lucide.FileText).Clicked() {
		return
	}
	names := make([]string, len(tables))
	for i, table := range tables {
		names[i] = table.object.Name
	}
	ui.After(func() { s.workspace.openDictionary(n.at, names) })
}
