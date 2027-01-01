package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/autocomplete"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mongoCollectionFields are what the script makes a collection of; see
// MongoCreateCollectionForm of the web client. Numbers are text, so that none is not zero.
type mongoCollectionFields struct {
	Name                string `json:"name"`
	Kind                string `json:"kind"`
	CappedSize          string `json:"cappedSize"`
	CappedMax           string `json:"cappedMax"`
	TimeField           string `json:"timeField"`
	MetaField           string `json:"metaField"`
	Granularity         string `json:"granularity"`
	ExpireAfterSeconds  string `json:"expireAfterSeconds"`
	ClusteredIndexName  string `json:"clusteredIndexName"`
	Validator           string `json:"validator"`
	ValidationLevel     string `json:"validationLevel"`
	ValidationAction    string `json:"validationAction"`
	UseCollation        bool   `json:"useCollation"`
	CollationLocale     string `json:"collationLocale"`
	CollationStrength   string `json:"collationStrength"`
	CollationCaseFirst  string `json:"collationCaseFirst"`
	CollationNumericOrd bool   `json:"collationNumericOrdering"`
}

// mongoRequest is what the script makes of a form: what is wrong with it, or the command.
type mongoRequest struct {
	Problem string `json:"problem"`
	Command string `json:"command"`
	Preview string `json:"preview"`
}

// collectionForm asks for a collection with its options.
type collectionForm struct {
	open      bool
	at        target
	page      string
	fields    mongoCollectionFields
	read      mongoCollectionFields // the ones the request is of
	request   mongoRequest
	failure   string
	busy      bool
	validator jsonEditor
}

func (w *workspace) createCollection(at target) {
	f := &w.mongo.collection
	*f = collectionForm{open: true, at: at, page: "Options", fields: mongoCollectionFields{
		Kind: "default", Granularity: "seconds", ValidationLevel: "strict", ValidationAction: "error", CollationLocale: "en",
	}}
	f.validator.set("{\n  \n}")
}

func (f *collectionForm) submit(w *workspace) {
	if f.busy || f.request.Preview == "" {
		return
	}
	name := strings.TrimSpace(f.fields.Name)
	change := mongoChange{target: f.at, Action: "createCollection", Collection: name, Command: f.request.Command, text: f.request.Preview}
	f.failure, f.busy = "", false
	changeMongo(w, change, func(_ any, err error) {
		if err != nil {
			f.failure = err.Error()
			return
		}
		f.open = false
		w.changedCollections(f.at, trf("Created collection %s", name), nil)
	})
}

// smallField is a field of the options of a collection beside its name.
func smallField(value *string, name, hint string, on bool) ui.Box {
	var field ui.Box
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		ui.Text(tr(name)).FontSize(12).Width(184).Shrink(0)
		field = ui.TextField(value, tr(name), tr(hint)).Basis(0).Grow(1).Height(32).FontSize(12).Disabled(!on)
	})
	return field
}

func smallChoice(value *string, name string, choices []string, on bool) {
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		if name != "" {
			ui.Text(tr(name)).FontSize(12).Width(184).Shrink(0)
		}
		ui.Select(value, choices, func(choice string) string { return cmp.Or(choice, tr("(not set)")) }).Label(tr(name)).Basis(0).Grow(1).Height(32).FontSize(12).Disabled(!on)
	})
}

func (f *collectionForm) declare(w *workspace) {
	if !f.open {
		return
	}
	if f.validator.view.Document != nil {
		f.fields.Validator = f.validator.text()
	}
	if f.fields != f.read {
		f.read, f.request = f.fields, mongoRequest{}
		request := map[string]any{"database": f.at.Database, "form": f.fields}
		if err := w.core.call("mongo.collectionRequest", request, &f.request); err != nil {
			f.request.Problem = err.Error()
		}
	}
	cancel, create := false, false
	dismissed, closed := dialog{title: tr("Add New Collection"), width: 600, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Row().Gap(4).Items(ui.Center).Children(func() {
				ui.Icon(lucide.Server).Size(12, 12).Color(mutedInk)
				ui.Text(w.connectionName(f.at.ConnectionID)).FontSize(12).Color(mutedInk)
				ui.Icon(lucide.ChevronRight).Size(12, 12).Color(faded(mutedInk, 0.5))
				ui.Icon(lucide.Database).Size(12, 12).Color(ink)
				ui.Text(f.at.Database).FontSize(12).Weight(gfx.WeightMedium)
			})
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(tr("Collection name")).FontSize(12).Weight(gfx.WeightMedium)
				create = ui.TextField(&f.fields.Name, tr("Collection name"), tr("Collection name")).Basis(0).Grow(1).Height(32).AutoFocus().Submitted()
			})
			ui.Row().Self(ui.Start).Height(36).Pad(3).Radius(8).Background(muted).Children(func() {
				for _, page := range []string{"Options", "Validator", "Collation"} {
					tab := ui.ButtonBase(tr(page)).FillHeight().PadX(8).Radius(6).Center().Focus(focusLook())
					color := mutedInk
					if f.page == page {
						tab.Background(raised)
						color = ink
					}
					tab.Children(func() { ui.Text(tr(page)).FontSize(14).Weight(gfx.WeightMedium).Color(color) })
					if tab.Clicked() {
						f.page = page
					}
				}
			})
			ui.Column().FillWidth().Pad(12).Gap(12).Radius(6).Border(1, hairline).Children(func() {
				switch f.page {
				case "Options":
					f.declareOptions()
				case "Validator":
					f.declareValidator()
				default:
					f.declareCollation()
				}
			})
			if f.request.Problem != "" {
				ui.Wrap(scriptText(f.request.Problem)).FontSize(12).LineHeight(16).Color(danger).FillWidth()
			}
			if f.request.Preview != "" {
				ui.Scroll().FillWidth().MaxHeight(112).Radius(4).Background(muted).Children(func() {
					ui.Wrap(f.request.Preview).FontSize(11).LineHeight(16).Mono().FillWidth().Pad(8)
				})
			}
			if f.failure != "" {
				ui.Wrap(f.failure).FontSize(14).LineHeight(20).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		create = enabled(textButton("Create", primaryButton, nil), f.request.Preview != "" && !f.busy).Clicked() || create
	})
	switch {
	case create:
		ui.After(func() { f.submit(w) })
	case cancel || dismissed || closed:
		f.open = false
	}
}

func (f *collectionForm) declareOptions() {
	kind := func(kind, label string) bool {
		ui.Radio(&f.fields.Kind, kind, tr(label)).FontSize(14).Height(20).Justify(ui.Start)
		return f.fields.Kind == kind
	}
	below := func(on bool, content func()) {
		box := ui.Column().FillWidth().PadLeft(24).Gap(8).Children(content)
		if !on {
			box.Opacity(0.5)
		}
	}
	kind("default", "Create default collection")
	capped := kind("capped", "Create capped collection")
	below(capped, func() {
		smallField(&f.fields.CappedSize, "Maximum size in bytes", "", capped)
		smallField(&f.fields.CappedMax, "Maximum number of documents", "Optional", capped)
	})
	timed := kind("timeseries", "Create time series collection")
	below(timed, func() {
		smallField(&f.fields.TimeField, "Time field", "", timed)
		smallField(&f.fields.MetaField, "Meta field", "Optional", timed)
		smallChoice(&f.fields.Granularity, "Granularity", []string{"seconds", "minutes", "hours"}, timed)
		smallField(&f.fields.ExpireAfterSeconds, "Expire after seconds", "Optional", timed)
	})
	clustered := kind("clustered", "Create clustered collection")
	below(clustered, func() { smallField(&f.fields.ClusteredIndexName, "Index name", "Optional", clustered) })
}

func (f *collectionForm) declareValidator() {
	ui.Row().FillWidth().Gap(12).Children(func() {
		labelled("Validation level", func() { smallChoice(&f.fields.ValidationLevel, "", []string{"strict", "moderate", "off"}, true) }).Basis(0).Grow(1)
		labelled("Validation action", func() { smallChoice(&f.fields.ValidationAction, "", []string{"error", "warn"}, true) }).Basis(0).Grow(1)
	})
	hint(tr("Validator document for this collection. Leave it empty for no validation."))
	ui.Column().FillWidth().Height(192).Radius(4).Border(1, hairline).Clip().Children(func() { f.validator.declare("Validator", false) })
}

func (f *collectionForm) declareCollation() {
	ui.Checkbox(&f.fields.UseCollation, tr("Use custom collation")).FontSize(14)
	on := f.fields.UseCollation
	box := ui.Column().FillWidth().Gap(8).Children(func() {
		smallField(&f.fields.CollationLocale, "Locale", "en, th, en_US, simple", on)
		smallChoice(&f.fields.CollationStrength, "Strength", []string{"", "1", "2", "3", "4", "5"}, on)
		smallChoice(&f.fields.CollationCaseFirst, "Case first", []string{"", "upper", "lower", "off"}, on)
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.Text(tr("Numeric ordering")).FontSize(12).Width(184).Shrink(0)
			ui.Checkbox(&f.fields.CollationNumericOrd, tr("Compare numeric strings as numbers")).FontSize(12).Disabled(!on)
		})
	})
	if !on {
		box.Opacity(0.5)
	}
}

// mongoIndexFields are what the script makes an index of; see MongoCreateIndexForm.
type mongoIndexFields struct {
	Name          string          `json:"name"`
	Fields        []mongoIndexKey `json:"fields"`
	Unique        bool            `json:"unique"`
	Sparse        bool            `json:"sparse"`
	ExpireAfter   string          `json:"expireAfterSeconds"`
	PartialFilter string          `json:"partialFilterExpression"`
	Background    bool            `json:"background"`
	BucketSize    string          `json:"bucketSize"`
	Hidden        bool            `json:"hidden"`
}

type mongoIndexKey struct {
	Path string `json:"path"`
	Type string `json:"type"`
}

// mongoIndex is an index as the manager lists it; see indexRows in js/mongo-forms.ts.
type mongoIndex struct {
	Name          string           `json:"name"`
	Keys          string           `json:"keys"`
	Unique        bool             `json:"isUnique"`
	Protected     bool             `json:"isProtected"`
	Sparse        bool             `json:"isSparse"`
	ExpireAfter   *int64           `json:"expireAfterSeconds"`
	PartialFilter string           `json:"partialFilterExpression"`
	Background    bool             `json:"background"`
	BucketSize    *int64           `json:"bucketSize"`
	Hidden        bool             `json:"hidden"`
	Complete      bool             `json:"propertiesComplete"`
	ExtraOptions  string           `json:"extraOptions"`
	Spec          json.RawMessage  `json:"spec"`
	Form          mongoIndexFields `json:"form"`
}

// indexKeyRow is a field of the index that is being written.
type indexKeyRow struct {
	path  ui.Field
	known *autocomplete.Autocomplete // the fields that documents have
	kind  string
}

func newIndexKeyRow(key mongoIndexKey) *indexKeyRow {
	row := &indexKeyRow{kind: key.Type, known: autocomplete.New()}
	row.path.SetText(key.Path)
	return row
}

// indexManager lists the indexes of a collection, and makes, rebuilds and drops them. The
// menu of the indexes in the sidebar opens its form alone.
type indexManager struct {
	open     bool
	alone    bool // only the form for a new index
	object   objectRequest
	indexes  []mongoIndex
	selected string
	loading  bool
	failure  string

	writing  bool        // a form is open
	original *mongoIndex // the index it rebuilds, or nil
	keys     []*indexKeyRow
	form     mongoIndexFields
	read     string // the form the request is of
	request  mongoRequest
	problem  string
	busy     bool
	older    bool // the options for old servers show
	names    []string
}

func (w *workspace) manageMongoIndexes(object objectRequest) {
	m := &w.mongo.indexes
	*m = indexManager{open: true, object: object}
	m.load(w)
}

func (w *workspace) createMongoIndex(object objectRequest) {
	m := &w.mongo.indexes
	*m = indexManager{open: true, alone: true, object: object}
	m.write(w, nil)
}

func (m *indexManager) load(w *workspace) {
	object := m.object
	m.loading, m.failure = true, ""
	w.background.run(func() func() {
		var indexes []mongoIndex
		err := w.core.call("mongo.indexes", object, &indexes)
		return func() {
			if m.object != object {
				return
			}
			if m.loading, m.indexes = false, indexes; err != nil {
				m.failure = err.Error()
			}
			if m.current() == nil && len(indexes) > 0 {
				m.selected = indexes[0].Name
			}
		}
	})
}

func (m *indexManager) current() *mongoIndex {
	if i := slices.IndexFunc(m.indexes, func(index mongoIndex) bool { return index.Name == m.selected }); i >= 0 {
		return &m.indexes[i]
	}
	return nil
}

// write opens the form, for a new index or to rebuild one.
func (m *indexManager) write(w *workspace, original *mongoIndex) {
	m.writing, m.problem, m.read, m.older = true, "", "", false
	m.original, m.form = nil, mongoIndexFields{Fields: []mongoIndexKey{{Type: "1"}}}
	if original != nil {
		kept := *original
		m.original, m.form = &kept, kept.Form
	}
	m.keys = nil
	for _, key := range m.form.Fields {
		m.keys = append(m.keys, newIndexKeyRow(key))
	}
	if m.names != nil {
		return
	}
	object := m.object
	w.background.run(func() func() {
		var columns []treeColumn
		_ = w.core.call("tree.columns", object, &columns) // a field that was not found can be typed
		return func() {
			if m.object == object {
				m.names = []string{}
				for _, column := range columns {
					m.names = append(m.names, column.Name)
				}
			}
		}
	})
}

// follow has the script read the form when it changed.
func (m *indexManager) follow(w *workspace) {
	m.form.Fields = nil
	for _, row := range m.keys {
		m.form.Fields = append(m.form.Fields, mongoIndexKey{row.path.Text(), row.kind})
	}
	form, _ := json.Marshal(m.form)
	if string(form) == m.read {
		return
	}
	m.read, m.request, m.problem = string(form), mongoRequest{}, ""
	request := map[string]any{"database": m.object.Database, "collection": m.object.Name, "form": m.form, "original": nil}
	if m.original != nil {
		request["original"] = m.original.Spec
	}
	if err := w.core.call("mongo.indexRequest", request, &m.request); err != nil {
		m.request.Problem = err.Error()
	}
}

func (m *indexManager) save(w *workspace) {
	if m.busy || m.request.Preview == "" {
		return
	}
	object, original, form := m.object, m.original, m.form
	request := struct {
		objectRequest
		Form     mongoIndexFields `json:"form"`
		Original json.RawMessage  `json:"original"`
	}{object, form, json.RawMessage("null")}
	if original != nil {
		request.Original = original.Spec
	}
	w.guardMongo(object.target, fromSidebar, m.request.Preview, func() {
		m.busy, m.problem = true, ""
		w.background.run(func() func() {
			var name string
			err := w.core.call("mongo.changeIndex", request, &name)
			return func() {
				w.sidebar.indexesChanged(object.target, object.Name) // an index can be gone after an error
				if m.object != object {
					return
				}
				if m.busy = false; err != nil {
					m.problem = err.Error()
					return
				}
				message := trf(`Index "%s" created on "%s"`, name, object.Name)
				if original != nil {
					message = trf(`Index "%s" rebuilt as "%s" on "%s"`, original.Name, name, object.Name)
				}
				w.toast(message)
				if m.writing, m.original, m.selected = false, nil, name; m.alone {
					m.open = false
					return
				}
				m.load(w)
			}
		})
	})
}

func (m *indexManager) declare(w *workspace) {
	if !m.open {
		return
	}
	if m.writing {
		m.follow(w)
	}
	title, footer := trf("Indexes: \"%s\"", m.object.Name), func() { m.declareAnswer(w) }
	if m.alone {
		title = trf("Create Index: \"%s\"", m.object.Name)
	}
	spec := dialog{name: "indexes", title: title, width: 760, stays: m.writing, flush: !m.alone}
	if m.alone {
		spec.width = 560
	} else if !m.writing {
		footer = nil
	}
	dismissed, closed := spec.declare(func() {
		path := func() { ui.Text(m.object.Database + " / " + m.object.Name).FontSize(12).Mono().Color(mutedInk) }
		if m.alone {
			ui.Column().FillWidth().PadBottom(16).Gap(12).Children(func() {
				path()
				m.declareForm()
			})
			return
		}
		ui.Column().FillWidth().Children(func() {
			ui.Row().FillWidth().PadX(20).PadBottom(16).DrawOver(drawLowerEdge).Children(path)
			ui.Column().FillWidth().PadX(20).PadY(8).DrawOver(drawLowerEdge).Children(func() { m.declareCommands(w) })
			m.declareList()
			ui.Column().FillWidth().PadX(20).PadY(16).Gap(12).Radius(9).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
				switch index := m.current(); {
				case m.writing:
					m.declareForm()
				case index == nil:
					hint(tr("Select an index to see its properties."))
				default:
					index.declare()
				}
			})
		})
	}, footer)
	if (dismissed || closed) && !m.busy {
		m.open = false
	}
}

func (m *indexManager) declareCommands(w *workspace) {
	idle, index := !m.loading && !m.writing, m.current()
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		if enabled(textButton("Create Index", outlineButton, &lucide.Plus).Height(28), idle).Clicked() {
			ui.After(func() { m.write(w, nil) })
		}
		if enabled(textButton("Edit Index", outlineButton, &lucide.Pencil).Height(28), idle && index != nil && !index.Protected && index.Complete).Clicked() {
			ui.After(func() { m.write(w, m.current()) })
		}
		drop := ui.ButtonBase(tr("Drop Index")).Height(28).Shrink(0).PadX(10).Gap(10).Items(ui.Center).Radius(6).Border(1, hairline).Background(raised).
			Hover(ui.Look{}.Background(danger.WithAlpha(0.1))).Focus(focusLook()).Children(func() {
			ui.Icon(lucide.Trash2).Size(14, 14).Color(danger)
			ui.Text(tr("Drop Index")).FontSize(14).Weight(gfx.WeightMedium).Color(danger)
		})
		if enabled(drop, idle && index != nil && !index.Protected).Clicked() {
			name := index.Name
			ui.After(func() { w.dropMongoIndex(m.object, name) })
		}
		ui.Spacer()
		if enabled(glyphButton("Refresh", 28, lucide.RefreshCw, 16), idle).Clicked() {
			ui.After(func() { m.load(w) })
		}
	})
}

func (m *indexManager) declareList() {
	ui.Column().FillWidth().DrawOver(drawLowerEdge).Children(func() {
		ui.Row().FillWidth().Height(29).PadX(20).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.4)).DrawOver(drawLowerEdge).Children(func() {
			ui.Text(tr("Index")).FontSize(12).Color(mutedInk).Basis(0).Grow(1)
			ui.Text(tr("Keys")).FontSize(12).Color(mutedInk).Basis(0).Grow(1)
		})
		ui.Scroll().FillWidth().Height(200).Children(func() {
			switch {
			case m.loading && len(m.indexes) == 0:
				ui.Row().FillWidth().Pad(24).Justify(ui.Center).Children(func() { ui.Text(tr("Loading...")).FontSize(14).Color(mutedInk) })
			case m.failure != "":
				ui.Wrap(m.failure).FontSize(14).LineHeight(20).Color(danger).FillWidth().Pad(12)
			case len(m.indexes) == 0:
				ui.Row().FillWidth().Pad(24).Justify(ui.Center).Children(func() {
					ui.Text(tr("This collection has no indexes yet.")).FontSize(14).Color(mutedInk)
				})
			}
			for i := range m.indexes {
				index := &m.indexes[i]
				ui.KeyInt(i)
				row := ui.ButtonBase(index.Name).FillWidth().Height(32).PadX(20).Gap(8).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted)).Disabled(m.writing)
				if index.Name == m.selected {
					row.Background(accent)
				}
				row.Children(func() {
					ui.Text(index.Name).FontSize(13).Mono().Color(ink).Ellipsis().Basis(0).Grow(1)
					ui.Text(index.Keys).FontSize(13).Mono().Color(mutedInk).Ellipsis().Basis(0).Grow(1)
				})
				if row.Clicked() {
					m.selected = index.Name
				}
			}
		})
	})
}

// declare shows the properties of an index, which the server lets nobody change.
func (i *mongoIndex) declare() {
	fact := func(name, value string) {
		ui.Column().FillWidth().Gap(4).Children(func() {
			ui.Text(tr(name)).FontSize(12).Color(mutedInk)
			ui.Wrap(value).FontSize(13).LineHeight(18).Mono().OverflowWrap(ui.OverflowWrapAnywhere).FillWidth()
		})
	}
	flag := func(name string, on bool) {
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			readOnlySwitch(tr(name), on)
			ui.Text(tr(name)).FontSize(14).Color(mutedInk)
		})
	}
	fact("Index", i.Name)
	fact("Keys", i.Keys)
	ui.Row().Gap(24).Children(func() {
		flag("Unique", i.Unique)
		if i.Complete {
			flag("Sparse", i.Sparse)
			flag("Background", i.Background)
		}
		if i.Hidden {
			flag("Hidden", true)
		}
	})
	if i.Complete {
		expiry := tr("Never")
		if i.ExpireAfter != nil {
			expiry = fmt.Sprint(*i.ExpireAfter)
		}
		fact("Expire after (seconds)", expiry)
	}
	if i.BucketSize != nil {
		fact("Bucket size", fmt.Sprint(*i.BucketSize))
	}
	if i.PartialFilter != "" {
		fact("Partial filter", i.PartialFilter)
	}
	if i.ExtraOptions != "" {
		fact("Other options", i.ExtraOptions)
	}
	if !i.Complete {
		hint(tr("The MongoDB Legacy driver cannot report sparse, expiry, background or bucket size. Connect with the native driver to see them."))
	}
	hint(tr("MongoDB cannot alter an existing index. Drop it and create a new one to change its properties."))
}

// readOnlySwitch is a switch at half its strength, as the web client shows one that cannot
// be pressed; opacity does not reach what is drawn by hand.
func readOnlySwitch(label string, on bool) {
	ui.SwitchBase(&on, label).Size(32, 18).Shrink(0).Disabled(true).Draw(func(d *ui.DrawContext) {
		r, track := d.Rect, fieldLine
		x := r.X + 1
		if on {
			track, x = primaryInk, r.X+r.Width-r.Height+1
		}
		d.Canvas.Rounded(r, r.Height/2, track.WithAlpha(track.Alpha*0.5))
		d.Canvas.Rounded(gfx.Rect{X: x, Y: r.Y + 1, Width: r.Height - 2, Height: r.Height - 2}, r.Height/2-1, paper.WithAlpha(0.5).Over(raised))
	})
}

var mongoIndexTypes = []string{"1", "-1", "text", "hashed", "2dsphere", "2d"}

func mongoIndexType(kind string) string {
	switch kind {
	case "1":
		return tr("Ascending (1)")
	case "-1":
		return tr("Descending (-1)")
	}
	return kind
}

func (m *indexManager) declareForm() {
	flag := func(name string, on *bool) {
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			settingSwitch(name, on, 32, 18)
			ui.Text(tr(name)).FontSize(14)
		})
	}
	m.declareProblem()
	filled := !slices.ContainsFunc(m.keys, func(row *indexKeyRow) bool { return strings.TrimSpace(row.path.Text()) == "" })
	ui.Row().FillWidth().Items(ui.Center).Children(func() {
		ui.Text(tr("Index fields")).FontSize(14).Weight(gfx.WeightMedium)
		ui.Spacer()
		if enabled(textButton("Add Field", outlineButton, &lucide.Plus).Height(28), filled).Clicked() {
			m.keys = append(m.keys, newIndexKeyRow(mongoIndexKey{Type: "1"}))
		}
	})
	gone := -1
	for i, row := range m.keys {
		ui.KeyInt(i)
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			row.known.View(&row.path, tr("Field"), tr("Field name"), autocomplete.Spec{Options: m.names, MaxRows: 8}).Basis(0).Grow(1).Height(32)
			ui.Select(&row.kind, mongoIndexTypes, mongoIndexType).Label(tr("Type")).Width(150).Height(32)
			if enabled(glyphButton("Remove", 32, lucide.Trash2, 16), len(m.keys) > 1).Clicked() {
				gone = i
			}
		})
	}
	if gone >= 0 {
		m.keys = slices.Delete(m.keys, gone, gone+1)
	}
	labelled("Index", func() { ui.TextField(&m.form.Name, tr("Index"), tr("Generated automatically")).FillWidth().Height(32) }).FillWidth()
	if m.alone {
		hint(tr("Leave blank to let MongoDB generate the name from the fields and types."))
	}
	ui.Row().Gap(24).Children(func() {
		flag("Unique", &m.form.Unique)
		flag("Sparse", &m.form.Sparse)
		if m.original != nil {
			flag("Hidden", &m.form.Hidden)
		}
	})
	if m.alone {
		return
	}
	labelled("Expire after (seconds)", func() {
		ui.TextField(&m.form.ExpireAfter, tr("Expire after (seconds)"), tr("Never")).Width(260).Height(32)
	})
	hint(tr("Single-field indexes only. MongoDB removes documents once the indexed date passes this age."))
	labelled("Partial filter", func() {
		ui.TextField(&m.form.PartialFilter, tr("Partial filter"), tr(`{ "status": "active" }`)).FillWidth().Height(32).Mono().FontSize(13)
	}).FillWidth()
	ui.Column().FillWidth().Pad(8).Gap(10).Radius(6).Border(1, hairline).Children(func() {
		icon := lucide.ChevronRight
		if m.older {
			icon = lucide.ChevronDown
		}
		more := ui.ButtonBase(tr("Compatibility options")).FillWidth().Gap(6).Items(ui.Center).Justify(ui.Start).Radius(4).Focus(focusLook()).Children(func() {
			ui.Icon(icon).Size(14, 14).Color(mutedInk)
			ui.Text(tr("Compatibility options")).FontSize(14).Weight(gfx.WeightMedium)
		})
		if more.Clicked() {
			m.older = !m.older
		}
		if m.older {
			hint(tr("Only useful on older servers: background is ignored from MongoDB 4.2, and bucket size stopped applying when geoHaystack indexes were removed in 4.4."))
			flag("Background", &m.form.Background)
			labelled("Bucket size", func() { ui.TextField(&m.form.BucketSize, tr("Bucket size"), "").Width(260).Height(32) })
		}
	})
	if m.original != nil {
		if m.original.ExtraOptions != "" {
			hint(tr("Server-reported options (collation, wildcardProjection, weights, …) are preserved on rebuild."))
		}
		hint(tr("Saving rebuilds the index: the old index is dropped and a new one is created."))
	}
}

func (m *indexManager) declareProblem() {
	// A form nobody has filled in is not wrong yet.
	if problem := cmp.Or(m.problem, m.request.Problem); problem != "" && m.keys[0].path.Text() != "" {
		ui.Wrap(scriptText(problem)).FontSize(14).LineHeight(20).Color(danger).OverflowWrap(ui.OverflowWrapAnywhere).FillWidth()
	}
}

func (m *indexManager) declareAnswer(w *workspace) {
	ui.Spacer()
	if enabled(textButton("Cancel", outlineButton, nil), !m.busy).Clicked() {
		m.writing, m.original = false, nil
		m.open = !m.alone
	}
	label := "Create Index"
	if m.original != nil {
		label = "Save"
	}
	if enabled(textButton(label, primaryButton, nil), !m.busy && m.request.Preview != "").Clicked() {
		ui.After(func() { m.save(w) })
	}
}
