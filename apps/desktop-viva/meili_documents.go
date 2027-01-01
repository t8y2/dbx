package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// meiliDocuments finds the documents of an index, as MeilisearchDocumentsPage.vue.
type meiliDocuments struct {
	page *meiliPage

	query    meiliQuery
	sortSeen bool // the field for the order had the keyboard in the last paint
	every    bool // it is read again by itself
	clock    pageClock

	hits     []*meiliHit
	touched  *meiliHit // the one under the pointer or with the keyboard, whose buttons show
	columns  []string
	total    int64
	took     int64
	asked    bool
	loading  bool
	searches int
	failure  string
	view     string
	list     ui.ListState

	known     bool // what follows, from the settings of the index
	embedders []string
	sortable  []string
	most      int64 // what a search finds at most, or 0 when that is not known

	hybridOpen, sortOpen bool
	slider               ui.SliderState
	exportOpen           bool
	transfer             string // "export" or "import" while that runs

	editor meiliEditor
	detail meiliDetail
}

// meiliQuery is what is typed above the documents.
type meiliQuery struct {
	text, filter, sort string
	limit, offset      int
	limitText          string
	offsetText         string
	hybrid             bool
	embedder           string
	semantic           float32
	scores             bool
	least              string
}

// meiliHit is a document that was found. What is shown has the marks of the search.
type meiliHit struct {
	ID       string `json:"idJson"`
	Document string `json:"documentJson"`
	Marked   string `json:"formattedJson"`
	Score    string `json:"rankingScoreJson"`

	tree   jsonTree
	fields []jsonField
}

// jsonField is a field of an object, whose order is kept.
type jsonField struct{ name, value string }

func jsonFields(text string) []jsonField {
	decoder := json.NewDecoder(strings.NewReader(text))
	if open, err := decoder.Token(); err != nil || open != json.Delim('{') {
		return nil
	}
	var fields []jsonField
	for decoder.More() {
		var value json.RawMessage
		name, err := decoder.Token()
		if err != nil || decoder.Decode(&value) != nil {
			break
		}
		fields = append(fields, jsonField{name.(string), cellJSON(value)})
	}
	return fields
}

// cellJSON is a value for a cell: a text without quotes, and nothing for null.
func cellJSON(value json.RawMessage) string {
	var text string
	switch {
	case string(value) == "null":
		return ""
	case json.Unmarshal(value, &text) == nil:
		return text
	}
	var small bytes.Buffer
	_ = json.Compact(&small, value) // it has been read already
	return small.String()
}

func (h *meiliHit) read() {
	shown := firstText(h.Marked, h.Document)
	h.tree.marks, h.tree.mono = h.Marked != "", true
	h.tree.show(shown, 2)
	h.fields = jsonFields(shown)
}

func (h *meiliHit) field(name string) (string, bool) {
	for _, field := range h.fields {
		if field.name == name {
			return field.value, true
		}
	}
	return "", false
}

// key is what requests call the document. The server takes a text and a number for the same,
// so the core has to be told which one it is.
func (h *meiliHit) key() string {
	if strings.HasPrefix(h.ID, `"`) {
		return "__dbx_meilisearch_string_id__" + h.ID
	}
	return h.ID
}

func (d *meiliDocuments) init(p *meiliPage) {
	d.page, d.view, d.list.Passive = p, "json", true
	d.query = meiliQuery{limit: 20, limitText: "20", offsetText: "0", semantic: 0.5, least: "0"}
}

func (d *meiliDocuments) ask(with map[string]any) map[string]any {
	with["index"] = d.page.index
	return with
}

// request is the search for the documents from offset on.
func (q *meiliQuery) request(index string, limit, offset int) map[string]any {
	with := map[string]any{"index": index, "limit": limit, "offset": offset, "scores": q.scores}
	for name, text := range map[string]string{"text": q.text, "filter": q.filter, "sort": q.sort} {
		if text = strings.TrimSpace(text); text != "" {
			with[name] = text
		}
	}
	if embedder := strings.TrimSpace(q.embedder); q.hybrid {
		with["semanticRatio"] = q.semantic
		if embedder != "" {
			with["embedder"] = embedder
		}
	}
	if least := q.leastScore(); least > 0 {
		with["leastScore"] = least
	}
	return with
}

func (q *meiliQuery) leastScore() float64 {
	least, _ := strconv.ParseFloat(strings.TrimSpace(q.least), 64) // what is no number is no limit
	return min(max(least, 0), 1)
}

// take reads the numbers that were typed.
func (q *meiliQuery) take() {
	read := func(text *string, least, before int) int {
		n, err := strconv.Atoi(strings.TrimSpace(*text))
		if err != nil {
			n = before
		}
		n = max(n, least)
		*text = strconv.Itoa(n)
		return n
	}
	q.limit, q.offset = read(&q.limitText, 1, q.limit), read(&q.offsetText, 0, q.offset)
}

func (d *meiliDocuments) turn(offset int) {
	d.query.offsetText = strconv.Itoa(max(offset, 0))
	d.search(nil)
}

func (d *meiliDocuments) search(then func()) {
	d.query.take()
	d.searches++
	d.asked, d.loading, d.failure = true, true, ""
	search, limit := d.searches, d.query.limit
	type found struct {
		Hits  []*meiliHit `json:"hits"`
		Total int64       `json:"totalHits"`
		Took  int64       `json:"processingTimeMs"`
	}
	w, id, request := d.page.workspace, d.page.at.ConnectionID, d.query.request(d.page.index, limit, d.query.offset)
	w.background.run(func() func() {
		found, err := callMeili[found](w.core, id, "search", request)
		var columns []string
		seen := map[string]bool{}
		for _, hit := range found.Hits {
			hit.read()
			for _, field := range hit.fields {
				if !seen[field.name] {
					seen[field.name] = true
					columns = append(columns, field.name)
				}
			}
		}
		return func() {
			if d.searches != search {
				return
			}
			d.loading = false
			d.hits, d.columns, d.total, d.took = found.Hits, columns, found.Total, found.Took
			if d.list = (ui.ListState{Passive: true}); err != nil {
				d.failure = err.Error()
			} else if then != nil {
				then()
			}
		}
	})
}

// learn has what the settings of the index say about searches.
func (d *meiliDocuments) learn(then func()) {
	type settings struct {
		Embedders  map[string]json.RawMessage `json:"embedders"`
		Sortable   []string                   `json:"sortableAttributes"`
		Pagination struct {
			Most int64 `json:"maxTotalHits"`
		} `json:"pagination"`
	}
	askMeili(d.page.workspace, d.page.at.ConnectionID, "settings", d.ask(map[string]any{}), func(s settings, err error) {
		d.known = true
		if err == nil { // what is typed is right without them
			d.sortable, d.most, d.embedders = s.Sortable, s.Pagination.Most, nil
			for name := range s.Embedders {
				d.embedders = append(d.embedders, name)
			}
			if slices.Sort(d.embedders); d.query.embedder == "" && len(d.embedders) > 0 {
				d.query.embedder = d.embedders[0]
			}
		}
		if then != nil {
			then()
		}
	})
}

// changed shows the documents again after one was changed.
func (d *meiliDocuments) changed() {
	d.page.learn(false)
	d.search(func() {
		if len(d.hits) == 0 && d.query.offset > 0 { // the last one of the page is gone
			d.turn(d.query.offset - d.query.limit)
		}
	})
}

func (d *meiliDocuments) remove(hit *meiliHit) {
	w, id := d.page.workspace, d.page.at.ConnectionID
	w.mongo.question.ask(mongoQuestion{title: "Dangerous Operation", message: "Delete this document? This action cannot be undone.", action: "Delete document", agreed: func() {
		changeMeili(w, id, "delete", d.ask(map[string]any{"id": hit.key()}), func(_ any, err error) {
			if err != nil {
				w.reportOperation(err)
				return
			}
			w.toast("Document deleted")
			d.changed()
		})
	}})
}

// Export and import.

const meiliBatch = 1000

// export writes the documents the search finds, or all of them, to a file.
func (d *meiliDocuments) export(all bool) {
	w, q, index, id := d.page.workspace, d.query, d.page.index, d.page.at.ConnectionID
	// A search finds no more than it is set up for, and so many documents only.
	searches := !all && (strings.TrimSpace(q.text) != "" || q.hybrid || q.leastScore() > 0)
	failed := func(err error) { w.toaster.Show(trf("Export failed: %s", err.Error()), "", ui.ToastError) }
	if searches && !d.known {
		d.learn(func() { d.export(all) })
		return
	}
	if searches && d.most == 0 {
		failed(errors.New(tr("Full export is unavailable for text, hybrid, or score-threshold searches because Meilisearch caps search pagination. Clear those options to export every filtered document.")))
		return
	}
	path, ok := w.askForFile(app.SaveFileOptions{
		SuggestedName: safeFileName(index) + "-" + time.Now().Format("20060102-150405") + ".json", DefaultExtension: "json", Filters: []app.FileFilter{{Name: "JSON", Pattern: "*.json"}},
	})
	if !ok {
		return
	}
	d.transfer = "export"
	most := d.most
	w.background.run(func() func() {
		err := exportMeili(w.core, id, index, q, all, searches, most, path)
		return func() {
			if d.transfer = ""; err != nil {
				failed(err)
				return
			}
			w.toast("Export successful")
		}
	})
}

func exportMeili(core *coreSession, id, index string, q meiliQuery, all, searches bool, most int64, path string) error {
	var documents []string
	var total int64
	for {
		var batch []string
		if searches {
			found, err := callMeili[struct {
				Hits  []meiliHit `json:"hits"`
				Total int64      `json:"totalHits"`
			}](core, id, "search", q.request(index, meiliBatch, len(documents)))
			if err != nil {
				return err
			}
			for _, hit := range found.Hits {
				batch = append(batch, hit.Document)
			}
			total = found.Total
		} else {
			request := map[string]any{"index": index, "limit": meiliBatch, "offset": len(documents)}
			for name, text := range map[string]string{"filter": q.filter, "sort": q.sort} {
				if text = strings.TrimSpace(text); text != "" && !all {
					request[name] = text
				}
			}
			found, err := callMeili[struct {
				Documents []string `json:"documentsJson"`
				Total     int64    `json:"total"`
			}](core, id, "documents", request)
			if err != nil {
				return err
			}
			batch, total = found.Documents, found.Total
		}
		if documents = append(documents, batch...); len(batch) < meiliBatch || int64(len(documents)) >= total {
			break
		}
	}
	switch n := int64(len(documents)); {
	case searches && (n < total || total >= most && n >= most):
		return errors.New(trf("Only %d of %d results are available; the Meilisearch limit prevents a complete export.", n, total))
	case n == 0:
		return errors.New(tr("No documents found"))
	}
	var file bytes.Buffer
	if err := json.Indent(&file, []byte("["+strings.Join(documents, ",")+"]"), "", "  "); err != nil {
		return err
	}
	return os.WriteFile(path, file.Bytes(), 0o644)
}

// readDocuments are the documents of a file: one, or a list of them.
func readDocuments(data []byte) ([]string, error) {
	var list []json.RawMessage
	if err := json.Unmarshal(data, &list); err != nil {
		if list = []json.RawMessage{data}; !json.Valid(data) {
			return nil, err
		}
	}
	documents := make([]string, len(list))
	for i, document := range list {
		if documents[i] = strings.TrimSpace(string(document)); !strings.HasPrefix(documents[i], "{") {
			return nil, errors.New(tr("JSON must contain an object or an array of objects"))
		}
	}
	if len(documents) == 0 {
		return nil, errors.New(tr("JSON must contain an object or an array of objects"))
	}
	return documents, nil
}

func (d *meiliDocuments) importFile() {
	w, id, index := d.page.workspace, d.page.at.ConnectionID, d.page.index
	paths, err := app.OpenFiles(app.OpenFileOptions{Title: tr("Import JSON"), Filters: []app.FileFilter{{Name: "JSON", Pattern: "*.json"}}})
	failed := func(err error) { w.toaster.Show(trf("Import failed: %s", err.Error()), "", ui.ToastError) }
	if err != nil || len(paths) == 0 {
		if err != nil && !errors.Is(err, app.ErrCanceled) {
			failed(err)
		}
		return
	}
	w.guardMongo(d.page.at, "Meilisearch", fmt.Sprintf("POST /indexes/%s/documents", index), func() {
		d.transfer = "import"
		w.background.run(func() func() {
			data, err := os.ReadFile(paths[0])
			var documents []string
			if err == nil {
				documents, err = readDocuments(data)
			}
			for batch := range slices.Chunk(documents, 100) {
				if err == nil {
					_, err = callMeili[any](w.core, id, "insert", map[string]any{"index": index, "documents": batch})
				}
			}
			return func() {
				if d.transfer = ""; err != nil {
					failed(err)
					return
				}
				w.toast(trf("Imported %d document(s)", len(documents)))
				d.page.learn(false)
				d.search(nil)
			}
		})
	})
}

// The view.

func (d *meiliDocuments) declare() {
	if !d.asked {
		d.search(nil)
		d.learn(nil)
	}
	if d.every && d.clock.due(7*time.Second) && !d.loading {
		d.search(nil)
	}
	d.declareQuery()
	d.declareToolbar()
	ui.Column().FillWidth().Basis(0).Grow(1).PadX(12).PadTop(8).Children(func() {
		switch {
		case d.failure != "":
			meiliFailure(d.failure)
		case d.loading && len(d.hits) == 0:
			ui.Column().Fill().Center().Children(func() { ui.Spinner().Size(20, 20) })
		case len(d.hits) == 0:
			ui.Row().FillWidth().PadY(16).Center().Radius(6).Border(1, hairline).Children(func() {
				ui.Text(tr("No documents found")).FontSize(12).Color(mutedInk)
			})
		case d.view == "json":
			d.declareCards(1, func(hit *meiliHit) { hit.tree.declareWhole() })
		case d.view == "grid":
			across := 2
			if ui.PageBounds().Width >= 1024 {
				across = 3
			}
			d.declareCards(across, d.declareFields)
		default:
			d.declareTable()
		}
	})
	d.declarePages()
	d.editor.declare(d)
	d.detail.declare(d.page.workspace)
}

func (d *meiliDocuments) declareQuery() {
	q := &d.query
	search := false
	input := func(value *string, label, example string) ui.Box {
		field := ui.TextField(value, tr(label), tr(example)).FillWidth().Height(32).FontSize(14)
		search = field.Submitted() || search
		return field
	}
	labelled := func(label string, field func()) {
		ui.Key(label)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
			ui.Text(label).FontSize(12).LineHeight(16).Color(mutedInk)
			field()
		})
	}
	ui.Column().FillWidth().Shrink(0).Pad(12).DrawOver(drawLowerEdge).Children(func() {
		ui.Column().FillWidth().Pad(12).Gap(12).Radius(8).Border(1, hairline).Background(raised).Children(func() {
			input(&q.text, "Search documents...", "Search documents...").Icon(lucide.Search)
			ui.Row().FillWidth().Gap(8).Children(func() {
				labelled(trIn("meilisearch.filter", "Filter"), func() { input(&q.filter, "Filter", `status = "published"`) })
				labelled(tr("Sort"), func() { d.declareSort(input(&q.sort, "Sort", "field:asc")) })
				labelled(tr("Limit"), func() { input(&q.limitText, "Limit", "") })
				labelled(tr("Offset"), func() { input(&q.offsetText, "Offset", "") })
			})
			ui.Flow().FillWidth().Gap(12).LineGap(8).Items(ui.Center).Justify(ui.End).Children(func() {
				flip := func(label string, on *bool) {
					ui.Key(label)
					ui.Row().Gap(6).Items(ui.Center).Children(func() {
						ui.Text(tr(label)).FontSize(12).Color(mutedInk)
						settingSwitch(label, on, 32, 18)
					})
				}
				flip("Ranking score", &q.scores)
				ui.Row().Gap(6).Items(ui.Center).Children(func() {
					ui.Text(tr("Score threshold")).FontSize(12).Color(mutedInk)
					input(&q.least, "Score threshold", "0").Width(64)
				})
				flip("Auto refresh", &d.every)
				d.declareHybrid()
				search = enabled(workButton("Search", primaryButton, &lucide.Search), !d.loading).Clicked() || search
			})
		})
	})
	if search {
		ui.After(func() { d.search(nil) })
	}
}

// declareSort lists the fields the documents can be sorted by, while the field is used.
func (d *meiliDocuments) declareSort(field ui.Box) {
	if field.State().Focused && !d.sortOpen && !d.sortSeen {
		d.sortOpen = true
	}
	d.sortSeen = field.State().Focused
	ui.Popover(field, &d.sortOpen, ui.PopoverSpec{MatchAnchorWidth: true, Align: ui.Start, NoPadding: true, Instant: true, KeepOpenOnAnchor: true}, func() {
		ui.Column().FillWidth().Children(func() {
			ui.Wrap(tr("Separate multiple sort expressions with commas (,)")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth().PadX(12).PadY(8)
			rule()
			if len(d.sortable) == 0 {
				ui.Wrap(tr("No sortable attributes configured for this index")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth().PadX(12).PadY(8)
				return
			}
			ui.Scroll().FillWidth().MaxHeight(224).Pad(4).Children(func() {
				ui.Column().FillWidth().Children(func() {
					for _, name := range d.sortable {
						ui.Key(name)
						ui.Row().FillWidth().PadX(8).PadY(4).Gap(4).Items(ui.Center).Children(func() {
							ui.Text(name).FontSize(12).Mono().Color(ink).Ellipsis().EllipsisTooltip(true).Basis(0).Grow(1)
							for _, way := range []struct {
								id, label string
								icon      gfx.Icon
							}{{"asc", "Ascending", lucide.ArrowUp}, {"desc", "Descending", lucide.ArrowDown}} {
								ui.Key(way.id)
								tint := mutedInk.WithAlpha(0.5)
								if sortsBy(d.query.sort, name, way.id) {
									tint = primaryInk
								}
								if meiliIcon(way.label, way.icon, 24, tint).Clicked() {
									ui.After(func() { d.query.sort = flipSort(d.query.sort, name, way.id) })
								}
							}
						})
					}
				})
			})
		})
	})
}

type sortEntry struct{ field, way string }

func sortEntries(text string) []sortEntry {
	var entries []sortEntry
	for part := range strings.SplitSeq(text, ",") {
		field, way := strings.TrimSpace(part), "asc"
		if at := strings.LastIndexByte(field, ':'); at >= 0 {
			if strings.EqualFold(strings.TrimSpace(field[at+1:]), "desc") {
				way = "desc"
			}
			field = strings.TrimSpace(field[:at])
		}
		if field != "" {
			entries = append(entries, sortEntry{field, way})
		}
	}
	return entries
}

func sortsBy(text, field, way string) bool {
	return slices.Contains(sortEntries(text), sortEntry{field, way})
}

// flipSort sorts by a field, or no longer when it does already.
func flipSort(text, field, way string) string {
	entries := sortEntries(text)
	switch i := slices.IndexFunc(entries, func(e sortEntry) bool { return e.field == field }); {
	case i < 0:
		entries = append(entries, sortEntry{field, way})
	case entries[i].way == way:
		entries = slices.Delete(entries, i, i+1)
	default:
		entries[i].way = way
	}
	parts := make([]string, len(entries))
	for i, entry := range entries {
		parts[i] = entry.field + ":" + entry.way
	}
	return strings.Join(parts, ", ")
}

func (d *meiliDocuments) declareHybrid() {
	q := &d.query
	button := ui.ButtonBase(tr("Hybrid search")).Height(28).Shrink(0).PadX(10).Gap(6).Items(ui.Center).Radius(6).Background(raised).Border(1, hairline).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	button.Children(func() {
		ui.Text(tr("Hybrid search")).FontSize(12.8).Weight(gfx.WeightMedium).Color(ink)
		state, back, tint := "OFF", muted, ink
		if q.hybrid {
			state, back, tint = "ON", primaryInk, onPrimary
		}
		ui.Row().Height(16).PadX(4).Radius(8).Background(back).Items(ui.Center).Children(func() { ui.Text(state).FontSize(10).Color(tint) })
	})
	if button.Clicked() {
		d.hybridOpen = !d.hybridOpen
	}
	ui.Popover(button, &d.hybridOpen, ui.PopoverSpec{Width: 256, Align: ui.End, Padding: 12, Instant: true}, func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Row().FillWidth().Items(ui.Center).Children(func() {
				fieldLabel(tr("Hybrid search"))
				ui.Spacer()
				settingSwitch("Hybrid search", &q.hybrid, 32, 18)
			})
			ui.Column().FillWidth().Gap(4).Children(func() {
				ui.Text(tr("Embedder")).FontSize(12).LineHeight(16).Color(mutedInk)
				if len(d.embedders) == 0 {
					ui.TextField(&q.embedder, tr("Embedder"), "default").FillWidth().Height(32).Disabled(!q.hybrid)
					ui.Wrap(tr("No embedders configured in index settings; enter one manually.")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
					return
				}
				ui.Flow().FillWidth().Gap(4).LineGap(4).Children(func() {
					for _, name := range d.embedders {
						ui.Key(name)
						tint, edge := mutedInk, hairline
						if name == q.embedder {
							tint, edge = primaryInk, primaryInk.WithAlpha(0.4)
						}
						choice := ui.ButtonBase(name).Height(22).PadX(8).Radius(6).Border(1, edge).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
						if enabled(choice.Children(func() { ui.Text(name).FontSize(12).Mono().Color(tint) }), q.hybrid).Clicked() {
							q.embedder = name
						}
					}
				})
			})
			ui.Column().FillWidth().Gap(4).Children(func() {
				ui.Row().FillWidth().Children(func() {
					ui.Text(tr("Semantic ratio")).FontSize(12).LineHeight(16).Color(mutedInk)
					ui.Spacer()
					ui.Text(fmt.Sprintf("%.2f", q.semantic)).FontSize(12).LineHeight(16).Color(ink)
				})
				d.slider.Value = q.semantic
				if ui.Slider(&d.slider).SliderStyle(&settingSlider).Label(tr("Semantic ratio")).FillWidth().Range(0, 1).Step(0.05).Disabled(!q.hybrid).Changed() {
					q.semantic = d.slider.Value
				}
			})
		})
	})
}

func (d *meiliDocuments) declareToolbar() {
	ui.Flow().FillWidth().Shrink(0).PadX(12).PadTop(8).Gap(12).LineGap(4).Items(ui.Center).Justify(ui.Between).Children(func() {
		ui.Row().Gap(12).Items(ui.Center).Children(func() {
			ui.Text(trIn("meilisearch.results", "Results")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
			d.declareViews()
		})
		if d.failure != "" {
			return
		}
		ui.Row().Gap(12).Items(ui.Center).Children(d.declareTransfers)
	})
}

// declareViews chooses how the documents are shown.
func (d *meiliDocuments) declareViews() {
	ui.Row().Height(24).Pad(2).Radius(6).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
		for _, view := range []meiliSection{{"json", "JSON", &lucide.Braces}, {"table", "Table", &lucide.Table2}, {"grid", "Grid", &lucide.LayoutGrid}} {
			ui.Key(view.id)
			button := stripButton(view.label, d.view == view.id, func(tint gfx.Color) {
				ui.Icon(*view.icon).Size(12, 12).Color(tint)
				ui.Text(view.name()).FontSize(12).Color(tint)
			})
			if button.Height(20).PadX(6).Gap(4).Clicked() {
				ui.After(func() { d.view, d.list = view.id, ui.ListState{Passive: true} })
			}
		}
	})
}

// declareTransfers are the ways to and from a file, and how much was found.
func (d *meiliDocuments) declareTransfers() {
	export := quietAction("Export results", &lucide.Download, d.transfer == "export", func() { ui.Icon(ChevronDown).Size(12, 12).Color(mutedInk) }).Disabled(d.transfer != "" || d.loading)
	if export.Clicked() {
		d.exportOpen = !d.exportOpen
	}
	ui.Popover(export, &d.exportOpen, ui.PopoverSpec{Width: 220, Align: ui.End, Padding: 4, Instant: true}, func() {
		ui.Column().FillWidth().Children(func() {
			for i, label := range []string{fmt.Sprintf("%s (%d)", tr("Export filtered results"), d.total), tr("Export all documents")} {
				ui.KeyInt(i)
				choice := ui.ButtonBase(label).FillWidth().Height(28).PadX(8).Radius(4).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
				if enabled(choice.Children(func() { ui.Text(label).FontSize(13).Color(ink) }), i == 1 || d.total > 0).Clicked() {
					d.exportOpen = false
					ui.After(func() { d.export(i == 1) })
				}
			}
		})
	})
	if quietAction("Import JSON", &lucide.Upload, d.transfer == "import").Disabled(d.transfer != "" || d.loading).Clicked() {
		ui.After(d.importFile)
	}
	ui.Text(trf("About %d results · %s", d.total, formatDuration(d.took))).FontSize(12).Color(mutedInk)
}

// quietAction is a small button without a frame.
func quietAction(label string, icon *gfx.Icon, busy bool, after ...func()) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(24).Shrink(0).PadX(8).Gap(4).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	return button.Children(func() {
		if busy {
			ui.Spinner().Size(14, 14)
		} else {
			ui.Icon(*icon).Size(14, 14).Color(mutedInk)
		}
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
		for _, more := range after {
			more()
		}
	})
}

// declareCards shows the documents in frames, so many beside each other.
func (d *meiliDocuments) declareCards(across int, body func(hit *meiliHit)) {
	gap := float32(12)
	if across > 1 {
		gap = 16
	}
	ui.List(&d.list, (len(d.hits)+across-1)/across, func(row ui.ListRow) {
		row.Element.PadBottom(gap).Gap(gap).Children(func() {
			for i := range across {
				ui.KeyInt(i)
				at := row.Index*across + i
				if at >= len(d.hits) {
					ui.Column().Basis(0).Grow(1)
					continue
				}
				hit := d.hits[at]
				card := ui.Column().Basis(0).Grow(1).MinWidth(0).Pad(12).Radius(8).Border(1, hairline).Background(raised).HitWith(ui.ID(), "", gfx.HitOptions{Presentational: true})
				if across > 1 {
					card.PadTop(36)
				}
				buttons := card // or what holds them, which lies over it and is not in it
				card.Children(func() {
					body(hit)
					if d.touched == hit {
						buttons = ui.Row().Absolute().Right(8).Top(8).Gap(2).Background(raised)
						buttons.Children(func() { d.declareActions(hit) })
					}
					if hit.Score != "" {
						score, err := strconv.ParseFloat(hit.Score, 64)
						if err == nil {
							ui.Row().Absolute().Right(8).Bottom(8).Height(20).PadX(8).Radius(10).Background(muted).Items(ui.Center).Hit(ui.ID(), tr("Ranking score")).Tooltip(tr("Ranking score")).Children(func() {
								ui.Text(fmt.Sprintf("%.2f", score)).FontSize(12).Color(ink)
							})
						}
					}
				})
				d.touch(hit, card, buttons)
			}
		})
	}).Label(tr("Results")).FillWidth().Basis(0).Grow(1)
}

// touch notes whether the pointer or the keyboard is in what shows a document. That is only
// known once all of it is declared, so its buttons follow in the next paint.
func (d *meiliDocuments) touch(hit *meiliHit, box, buttons ui.Box) {
	before := d.touched
	used := func(state gfx.State) bool { return state.Hovered || state.Pressed || state.Focused }
	if used(box.StateWithin()) || used(buttons.StateWithin()) {
		d.touched = hit
	} else if before == hit {
		d.touched = nil
	}
	if d.touched != before {
		ui.Canvas().RequestFrame()
	}
}

func (d *meiliDocuments) declareActions(hit *meiliHit) {
	w := d.page.workspace
	if meiliIcon("Copy JSON", lucide.Copy, 24, ink).Clicked() {
		w.copyMeili(indentedJSON(hit.Document))
	}
	writes := hit.ID != "" && !w.readOnlyNow(d.page.at.ConnectionID)
	if enabled(meiliIcon("Edit document", lucide.Pencil, 24, ink), writes).Clicked() {
		ui.After(func() { d.editor.start(d, hit) })
	}
	if enabled(meiliIcon("Delete document", lucide.Trash2, 24, danger), writes).Clicked() {
		ui.After(func() { d.remove(hit) })
	}
}

func indentedJSON(text string) string {
	var laid bytes.Buffer
	if json.Indent(&laid, []byte(text), "", "  ") != nil {
		return text
	}
	return laid.String()
}

// declareValue is the value of a field on one line.
func declareValue(value string) {
	if strings.Contains(value, markStart) {
		markedText(value, 12, ink, false).MinWidth(0)
		return
	}
	line, _, _ := strings.Cut(value, "\n")
	ui.Text(line).FontSize(12).LineHeight(16).Mono().Color(ink).Ellipsis()
}

func (d *meiliDocuments) declareFields(hit *meiliHit) {
	for _, field := range hit.fields {
		ui.Key(field.name)
		line := ui.ButtonBase(field.name).FillWidth().MinHeight(29).PadX(6).Gap(12).Radius(4).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4))).Focus(focusLook())
		if line.Children(func() {
			ui.Text(field.name).FontSize(12).Color(mutedInk).Width(112).Shrink(0).TextEnd().Ellipsis()
			ui.Row().Basis(0).Grow(1).MinWidth(0).Children(func() { declareValue(field.value) })
		}).Clicked() {
			ui.After(func() { d.detail.show(field) })
		}
	}
}

func (d *meiliDocuments) declareTable() {
	ui.Column().FillWidth().Basis(0).Grow(1).MarginBottom(12).Radius(8).Border(1, hairline).Pad(1).Clip().Children(func() {
		cells := func(cell func(name string), last func()) {
			for _, name := range d.columns {
				ui.Key(name)
				ui.Row().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(func() { cell(name) })
			}
			ui.Key("actions of the document")
			ui.Row().Width(96).Shrink(0).PadX(8).Justify(ui.End).Items(ui.Center).FillHeight().Children(last)
		}
		ui.Row().FillWidth().Height(33).Shrink(0).Background(muted.WithAlpha(muted.Alpha * 0.4)).DrawOver(drawLowerEdge).Children(func() {
			cells(func(name string) {
				ui.Row().Fill().PadX(12).Items(ui.Center).Children(func() {
					ui.Text(name).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis().EllipsisTooltip(true)
				})
			}, func() {})
		})
		ui.List(&d.list, len(d.hits), func(row ui.ListRow) {
			hit := d.hits[row.Index]
			line := row.Element.Height(33).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.3))).DrawOver(drawLowerEdge)
			line.Children(func() {
				cells(func(name string) {
					value, _ := hit.field(name)
					cell := ui.ButtonBase(name).Fill().PadX(12).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
					if cell.Children(func() { declareValue(value) }).Clicked() {
						ui.After(func() { d.detail.show(jsonField{name, value}) })
					}
				}, func() {
					if d.touched == hit {
						d.declareActions(hit)
					}
				})
			})
			d.touch(hit, line, line)
		}).Label(tr("Results")).FillWidth().Basis(0).Grow(1)
	})
}

func (d *meiliDocuments) declarePages() {
	q := &d.query
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(12).Gap(4).Items(ui.Center).Justify(ui.End).Children(func() {
		if enabled(iconButton("Previous", lucide.ChevronLeft), q.offset > 0 && !d.loading).Clicked() {
			ui.After(func() { d.turn(q.offset - q.limit) })
		}
		pages := max((d.total+int64(q.limit)-1)/int64(q.limit), 1)
		ui.Text(fmt.Sprintf("%d / %d", q.offset/q.limit+1, pages)).FontSize(12).Color(mutedInk)
		if enabled(iconButton("Next", lucide.ChevronRight), int64(q.offset+q.limit) < d.total && !d.loading).Clicked() {
			ui.After(func() { d.turn(q.offset + q.limit) })
		}
	})
}

// meiliEditor changes a document. It is read again for that, as a search can leave fields out.
type meiliEditor struct {
	open, loading, busy bool
	hit                 *meiliHit
	text                ui.Field
	failure             string
}

func (e *meiliEditor) start(d *meiliDocuments, hit *meiliHit) {
	*e = meiliEditor{open: true, loading: true, hit: hit}
	askMeili(d.page.workspace, d.page.at.ConnectionID, "document", d.ask(map[string]any{"id": hit.key()}), func(text string, err error) {
		if e.hit != hit {
			return
		}
		if e.loading = false; err != nil {
			e.failure = err.Error()
			return
		}
		e.text.SetText(indentedJSON(text))
		e.text.Select(0, 0)
	})
}

func (e *meiliEditor) save(d *meiliDocuments) {
	w, text := d.page.workspace, e.text.Text()
	if trimmed := strings.TrimSpace(text); !strings.HasPrefix(trimmed, "{") || !json.Valid([]byte(trimmed)) {
		e.failure = trIn("meilisearch.invalidJson", "Invalid JSON")
		return
	}
	e.failure = ""
	w.guardMongo(d.page.at, "Meilisearch", fmt.Sprintf("PUT /indexes/%s/documents\n%s", d.page.index, text), func() {
		e.busy = true
		askMeili(w, d.page.at.ConnectionID, "replace", d.ask(map[string]any{"id": e.hit.key(), "text": text}), func(_ any, err error) {
			if e.busy = false; err != nil {
				e.failure = err.Error()
				return
			}
			e.open = false
			w.toast("Document saved")
			d.changed()
		})
	})
}

func (e *meiliEditor) declare(d *meiliDocuments) {
	if !e.open {
		return
	}
	cancel, save := false, false
	height := ui.PageBounds().Height * 0.7
	dismissed, closed := dialog{title: tr("Edit document"), width: 672, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			if e.loading {
				ui.Column().FillWidth().Height(height - 150).Center().Children(func() { ui.Spinner().Size(20, 20) })
			} else {
				ui.TextArea(&e.text, tr("Edit document"), "").FillWidth().Height(height-150).MinHeight(1).Pad(12).Radius(6).Border(1, hairline).FontSize(12).LineHeight(18).Mono().ReadOnly(e.busy)
			}
			if e.failure != "" {
				ui.Wrap(e.failure).FontSize(12).LineHeight(16).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Disabled(e.busy).Clicked()
		save = enabled(textButton("Save", primaryButton, &lucide.Save), !e.busy && !e.loading && e.text.Text() != "").Clicked()
	})
	if save {
		ui.After(func() { e.save(d) })
	}
	if (cancel || dismissed || closed) && !e.busy {
		e.open = false
	}
}

// meiliDetail shows all of a value.
type meiliDetail struct {
	open  bool
	field jsonField
	text  string
	tree  jsonTree
	holds bool // it is an object or a list
}

func (v *meiliDetail) show(field jsonField) {
	*v = meiliDetail{open: true, field: field, text: withoutMarks(field.value)}
	first := strings.TrimSpace(field.value)
	if v.holds = (strings.HasPrefix(first, "{") || strings.HasPrefix(first, "[")) && json.Valid([]byte(first)); v.holds {
		v.tree.marks, v.tree.mono = true, true
		v.tree.show(first, 1000)
		v.text = indentedJSON(v.text)
	}
}

func (v *meiliDetail) declare(w *workspace) {
	if !v.open {
		return
	}
	height := ui.PageBounds().Height*0.7 - 80
	dismissed, closed := dialog{title: v.field.name, width: 672, fills: true}.declare(func() {
		ui.Column().FillWidth().PadBottom(16).Gap(8).Children(func() {
			if v.holds {
				v.tree.declare("JSON").FillWidth().Height(v.tree.height(height))
			} else {
				ui.Scroll().FillWidth().MaxHeight(height).Pad(12).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
					ui.Wrap(v.text).FontSize(12).LineHeight(18).Mono().Color(ink).OverflowWrap(ui.OverflowWrapAnywhere).FillWidth()
				})
			}
			ui.Row().Children(func() {
				if compactButton("Copy", &lucide.Copy).Clicked() {
					w.copyMeili(v.text)
				}
			})
		})
	}, nil)
	if dismissed || closed {
		v.open = false
	}
}
