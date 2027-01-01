package main

import (
	"bytes"
	"encoding/json"
	"maps"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// elasticParts is what the window has for Elasticsearch.
type elasticParts struct {
	facts  indexFacts
	create indexForm
}

func (e *elasticParts) declare(w *workspace) {
	e.facts.declare(w)
	e.create.declare(w)
}

// indexFactsKind is what the server is asked about an index.
type indexFactsKind string

const (
	indexMapping  indexFactsKind = "mapping"
	indexSettings indexFactsKind = "settings"
	indexStats    indexFactsKind = "stats"
)

var indexFactsTitles = map[indexFactsKind]string{indexMapping: "View Mapping", indexSettings: "View Index Settings", indexStats: "View Index Stats"}

// fieldTypes are those the web client offers for a new field.
var fieldTypes = []string{"keyword", "text", "integer", "long", "float", "double", "boolean", "date", "ip", "geo_point", "object", "nested"}

// indexFacts shows what the server says of an index, and writes the request that adds a
// field or changes the number of replicas. The request runs when the user runs it.
type indexFacts struct {
	open    bool
	loads   int
	loading bool
	index   objectRequest
	kind    indexFactsKind
	text    string
	failure string
	view    jsonView
	find    textFind

	fields    map[string]bool // the index has, or nil when none can be added
	name      string
	fieldType string
	replicas  string
	current   *int // replicas, when their number can be changed
}

func (f *indexFacts) ask(w *workspace, index objectRequest, kind indexFactsKind) {
	*f = indexFacts{open: true, loads: f.loads, index: index, kind: kind, fieldType: fieldTypes[0]}
	f.load(w)
}

func (f *indexFacts) load(w *workspace) {
	f.loads++
	load, index, kind := f.loads, f.index, f.kind
	f.loading, f.failure, f.fields, f.current, f.replicas = true, "", nil, nil, ""
	w.background.run(func() func() {
		var facts json.RawMessage
		err := w.core.call("elastic.metadata", struct {
			target
			Name string         `json:"name"`
			Kind indexFactsKind `json:"kind"`
		}{index.target, index.Name, kind}, &facts)
		return func() {
			if f.loads != load {
				return
			}
			if f.loading = false; err != nil {
				f.text, f.failure = "", err.Error()
				return
			}
			var text bytes.Buffer
			_ = json.Indent(&text, facts, "", "  ") // it was read already
			f.text = text.String()
			if w.databaseType(index.target) != "elasticsearch" || w.readOnlyNow(index.ConnectionID) {
				return
			}
			switch kind {
			case indexMapping:
				f.fields = mappedFields(facts, index.Name)
			case indexSettings:
				if f.current = replicaCount(facts, index.Name); f.current != nil {
					f.replicas = strconv.Itoa(*f.current)
				}
			}
		}
	})
}

type jsonObject map[string]json.RawMessage

func readObject(data json.RawMessage) jsonObject {
	var object jsonObject
	if len(data) == 0 || data[0] != '{' || json.Unmarshal(data, &object) != nil {
		return nil
	}
	return object
}

// mappingOptions are what can be in a mapping besides fields, with what its value begins with.
var mappingOptions = map[string]string{
	"dynamic": `tf"`, "subobjects": `tf"`, "date_detection": "tf", "enabled": "tf", "numeric_detection": "tf", "dynamic_date_formats": "[",
	"dynamic_templates": "[", "_data_stream_timestamp": "{", "_field_names": "{", "_meta": "{", "_routing": "{", "_size": "{", "_source": "{",
}

// mappedFields are the fields of one index, or nil when a field cannot be added to what the
// server told of: it is several indices, or its mapping has types as servers before 7 have.
func mappedFields(facts json.RawMessage, index string) map[string]bool {
	all := readObject(facts)
	mappings := readObject(readObject(all[index])["mappings"])
	if !requestName.MatchString(index) || len(all) != 1 || mappings == nil {
		return nil
	}
	fields := map[string]bool{}
	known := false
	for _, part := range []string{"properties", "runtime"} {
		if data, found := mappings[part]; found {
			object := readObject(data)
			if object == nil {
				return nil
			}
			for name := range maps.Keys(object) {
				fields[name] = true
			}
			known = true
			delete(mappings, part)
		}
	}
	for option, value := range mappings {
		if !known && (mappingOptions[option] == "" || !strings.ContainsRune(mappingOptions[option], rune(value[0]))) {
			return nil
		}
	}
	return fields
}

// replicaCount is the number of replicas of one index, when it is a fixed one.
func replicaCount(facts json.RawMessage, index string) *int {
	all := readObject(facts)
	settings := readObject(readObject(readObject(all[index])["settings"])["index"])
	expands := string(settings["auto_expand_replicas"])
	if !namesOneIndex(index) || len(all) != 1 || expands != "" && expands != "false" && expands != `"false"` {
		return nil
	}
	return readReplicas(strings.Trim(string(settings["number_of_replicas"]), `"`))
}

// readReplicas reads a number the server takes, which is an int of Java.
func readReplicas(text string) *int {
	count, err := strconv.Atoi(strings.TrimSpace(text))
	if err != nil || count < 0 || count > math.MaxInt32 {
		return nil
	}
	return &count
}

var newFieldName = regexp.MustCompile(`^[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*$`)

func (f *indexFacts) declare(w *workspace) {
	if !f.open {
		return
	}
	title := tr(indexFactsTitles[f.kind]) + " - " + f.index.Name
	shut, again, copying := false, false, false
	dismissed, closed := dialog{name: "index facts", title: title, width: 760}.declare(func() {
		ui.Column().FillWidth().Height(max(w.height*0.6, 320)).MarginBottom(16).Radius(4).Border(1, hairline).Clip().Children(func() {
			switch {
			case f.loading:
				ui.Column().Fill().Center().Children(func() { ui.Text(tr("Loading...")).FontSize(14).Color(mutedInk) })
				return
			case f.failure != "":
				ui.Column().Fill().Center().Gap(12).Pad(16).Children(func() {
					ui.Wrap(f.failure).FontSize(14).LineHeight(20).Color(danger).TextCenter()
					again = compactButton("Retry", &lucide.RefreshCw).Clicked()
				})
				return
			}
			f.find.over(&f.view.sqlView, func() ui.Box { return f.view.declare(title, f.text).Basis(0).Grow(1).FillWidth() })
			switch {
			case f.fields != nil:
				f.declareNewField(w)
			case f.current != nil:
				f.declareReplicas(w)
			}
		})
	}, func() {
		ui.Spacer()
		shut = textButton("Close", outlineButton, nil).Clicked()
		again = enabled(textButton("Refresh", outlineButton, &lucide.RefreshCw), !f.loading).Clicked() || again
		copying = enabled(textButton("Copy", outlineButton, &lucide.Clipboard), f.text != "").Clicked()
	})
	switch {
	case copying:
		w.copyText(f.text)
	case again:
		ui.After(func() { f.load(w) })
	case shut || dismissed || closed:
		f.open = false
		f.loads++
	}
}

// declareChange is the form below the facts. request is nil while it is not complete.
func (f *indexFacts) declareChange(w *workspace, note string, wrong bool, label string, fields func() bool, request func() (path string, body any)) {
	ui.Column().FillWidth().Shrink(0).Pad(12).Gap(6).DrawOver(drawUpperEdge).Children(func() {
		send := false
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.Text(tr(label)).FontSize(14).Weight(500).Color(ink)
			send = fields()
			send = enabled(workButton("Open in Editor", primaryButton, nil), request != nil).Clicked() || send
		})
		text := ui.Wrap(tr(note)).FontSize(12).LineHeight(16).Color(mutedInk)
		if wrong {
			text.Color(danger)
		}
		if send && request != nil {
			path, body := request()
			f.open = false
			ui.After(func() { w.openElasticRequest(f.index.target, path, body) })
		}
	})
}

func (f *indexFacts) declareNewField(w *workspace) {
	name := strings.TrimSpace(f.name)
	note := "Start with a letter or number. Use letters, numbers, underscores or hyphens. Review and run the request in the editor."
	if f.fields[name] {
		note = "This field already exists. Choose another name."
	}
	valid := newFieldName.MatchString(name) && !f.fields[name]
	var request func() (string, any)
	if valid {
		request = func() (string, any) {
			return "PUT /" + f.index.Name + "/_mapping", map[string]any{"properties": map[string]any{name: map[string]string{"type": f.fieldType}}}
		}
	}
	f.declareChange(w, note, name != "" && !valid, "Add Column", func() bool {
		sent := ui.TextField(&f.name, tr("Column"), tr("Column")).Basis(0).Grow(1).Height(32).Submitted()
		ui.Row().Width(128).Shrink(0).Children(func() { ui.Select(&f.fieldType, fieldTypes, itself).Label(tr("Type")).Height(32).FillWidth() })
		return sent
	}, request)
}

func (f *indexFacts) declareReplicas(w *workspace) {
	count := readReplicas(f.replicas)
	var request func() (string, any)
	if count != nil && *count != *f.current {
		request = func() (string, any) {
			return "PUT /" + f.index.Name + "/_settings", map[string]any{"index": map[string]int{"number_of_replicas": *count}}
		}
	}
	f.declareChange(w, "Review and run the request in the new query tab. Setting this to 0 leaves each primary shard without a replica.", false, "Replicas per shard", func() bool {
		return ui.TextField(&f.replicas, tr("Replicas per shard"), "").Basis(0).Grow(1).Height(32).Submitted()
	}, request)
}

// openElasticRequest opens a tab with a request the user is to look at before it runs.
func (w *workspace) openElasticRequest(at target, path string, body any) {
	text, _ := json.MarshalIndent(body, "", "  ") // made of texts and numbers
	w.openQuery(path, at, path+"\n"+string(text))
}

// indexForm asks for a new index and writes the request that creates it.
type indexForm struct {
	open     bool
	at       target
	server   string
	name     string
	shards   string
	replicas string
	fields   []*indexField
	next     int
}

type indexField struct {
	id         int
	name, kind string
}

func (f *indexForm) ask(w *workspace, connectionID string) {
	*f = indexForm{open: true, at: target{ConnectionID: connectionID, Database: elasticPlace}, server: w.connection(connectionID).Name, shards: "1", replicas: "1"}
}

// problem is what is wrong with the fields, and ready whether the request can be written.
func (f *indexForm) problem() (problem string, ready bool) {
	names := map[string]bool{}
	ready = true
	for _, field := range f.fields {
		name := strings.TrimSpace(field.name)
		if names[name] {
			problem = "Field names must be unique."
		}
		names[name] = true
		ready = ready && name != ""
	}
	shards, replicas := readReplicas(f.shards), readReplicas(f.replicas)
	return problem, ready && problem == "" && namesOneIndex(f.name) && shards != nil && *shards > 0 && replicas != nil
}

func (f *indexForm) request() string {
	var body strings.Builder
	body.WriteString("PUT /" + f.name + "\n{\n  \"settings\": {\n    \"number_of_shards\": " + strconv.Itoa(*readReplicas(f.shards)) +
		",\n    \"number_of_replicas\": " + strconv.Itoa(*readReplicas(f.replicas)) + "\n  }")
	for i, field := range f.fields {
		switch i {
		case 0:
			body.WriteString(",\n  \"mappings\": {\n    \"properties\": {\n")
		default:
			body.WriteString(",\n")
		}
		body.WriteString("      " + quoted(strings.TrimSpace(field.name)) + ": {\n        \"type\": " + quoted(field.kind) + "\n      }")
	}
	if len(f.fields) > 0 {
		body.WriteString("\n    }\n  }")
	}
	body.WriteString("\n}")
	return body.String()
}

func (f *indexForm) declare(w *workspace) {
	if !f.open {
		return
	}
	problem, ready := f.problem()
	cancel, agreed := false, false
	label := func(text string, field func()) ui.Box {
		return ui.Column().Gap(6).Children(func() {
			ui.Text(tr(text)).FontSize(14).Color(ink)
			field()
		})
	}
	dismissed, closed := dialog{name: "create index", title: tr("Create index") + " · " + f.server, width: 520, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(16).PadBottom(16).Children(func() {
			ui.Wrap(tr("Review the request in a new query tab. The index is created only when you run it.")).FontSize(14).LineHeight(20).Color(mutedInk)
			label("Index Name", func() {
				agreed = ui.TextField(&f.name, tr("Index Name"), tr("orders-2026")).FillWidth().Height(32).AutoFocus().Submitted()
				if f.name != "" && !namesOneIndex(f.name) {
					ui.Wrap(tr("Start with a lowercase letter or digit. Dots, underscores and hyphens are also allowed after it. Limit 255 bytes.")).FontSize(12).LineHeight(16).Color(danger)
				}
			}).FillWidth()
			ui.Row().FillWidth().Gap(12).Children(func() {
				label("Primary shards", func() { ui.TextField(&f.shards, tr("Primary shards"), "").FillWidth().Height(32) }).Basis(0).Grow(1)
				label("Replicas per shard", func() { ui.TextField(&f.replicas, tr("Replicas per shard"), "").FillWidth().Height(32) }).Basis(0).Grow(1)
			})
			ui.Column().FillWidth().Gap(8).Children(func() {
				ui.Row().FillWidth().Items(ui.Center).Children(func() {
					ui.Text(tr("Mapping · ES 7+")).FontSize(14).Color(ink)
					ui.Spacer()
					if compactButton("Add Field", &lucide.Plus).Clicked() {
						f.next++
						f.fields = append(f.fields, &indexField{id: f.next, kind: fieldTypes[0]})
					}
				})
				ui.Scroll().FillWidth().MaxHeight(240).Gap(8).Children(func() {
					for _, field := range slices.Clone(f.fields) {
						ui.KeyInt(field.id)
						ui.Row().FillWidth().Shrink(0).Gap(8).Items(ui.Center).Children(func() {
							ui.TextField(&field.name, tr("Column"), tr("Column")).Basis(0).Grow(1).Height(32)
							ui.Row().Width(128).Shrink(0).Children(func() { ui.Select(&field.kind, fieldTypes, itself).Label(tr("Type")).Height(32).FillWidth() })
							if browserButton("Remove", lucide.Trash2, ink).Clicked() {
								f.fields = slices.DeleteFunc(f.fields, func(other *indexField) bool { return other == field })
							}
						})
					}
				})
				if problem != "" {
					ui.Text(tr(problem)).FontSize(12).Color(danger)
				}
			})
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		agreed = enabled(textButton("Open in Editor", primaryButton, nil), ready).Clicked() || agreed
	})
	switch {
	case agreed && ready:
		f.open = false
		request := f.request()
		ui.After(func() { w.openQuery(f.name, f.at, request) })
	case cancel || dismissed || closed:
		f.open = false
	}
}
