package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const documentsKind tabKind = "mongo"

// documentsView is how a page of documents is shown.
type documentsView uint8

const (
	documentList documentsView = iota // one document beside a list of them
	documentGrid
	documentJSON
)

// tableDocuments is the grid in the settings of the web client.
const tableDocuments = "table"

// documentsPage is a tab on the documents of a collection, as DocumentBrowser.vue. Its grid
// is the result area of a tab of its own, which is not among those of the window.
type documentsPage struct {
	serverPage
	object objectRequest
	rows   *queryTab
	view   documentsView

	find, order documentField
	filters     bool // the filter is in use
	builders    documentBuilders
	query       mongoQuery
	shown       *mongoDocuments
	page        resultPage
	fields      []mongoField // of a sample of the collection
	split       ui.SplitterState
	room        float32

	reader   documentReader
	index    indexSearch
	pageText pageText
	// The menus of what the page opens with and of the ways to add a document.
	defaulting, adding bool
	problem            string // why the last read failed, when the documents before it stay
}

// openDocuments shows the tab of a collection, or opens one. another opens a second.
func (w *workspace) openDocuments(object objectRequest, another bool) {
	if w.databaseType(object.target) == meiliStore {
		w.openMeili(object.target, object.Name)
		return
	}
	for _, tab := range w.tabs {
		if page, ok := tab.(*documentsPage); ok && !another && page.object.target == object.target && page.object.Name == object.Name {
			w.activate(page)
			return
		}
	}
	page := newDocumentsPage(w, object)
	page.useDefaults()
	w.insertTab(len(w.tabs), page)
	page.load()
}

func newDocumentsPage(w *workspace, object objectRequest) *documentsPage {
	p := &documentsPage{serverPage: w.serverPage(object.target), object: object, filters: true}
	if prefs.DocumentView == tableDocuments {
		p.view = documentGrid
	}
	p.rows = newQueryTab(w, p.id, object.Name, object.target)
	p.rows.documents, p.rows.output = p, true
	p.rows.results.init(p.rows)
	p.split.Ratio = 0.65
	p.find.init(p, "find")
	p.order.init(p, "sort")
	p.reader.page, p.builders.page = p, p
	p.reader.split.Ratio = 0.3
	return p
}

func (*documentsPage) kind() tabKind               { return documentsKind }
func (p *documentsPage) baseTitle() string         { return cmp.Or(p.title, p.object.Name) }
func (*documentsPage) icon() (gfx.Icon, gfx.Color) { return lucide.Table, green400 }

func (p *documentsPage) facts() [][2]string {
	return append(p.serverPage.facts()[:2], [2]string{map[string]string{mongoStore: "Collection:", elasticStore: "Index:", dynamoStore: "Table:", couchStore: "Database:", solrStore: "Core:"}[p.store()], p.object.Name})
}

func (p *documentsPage) drafted() bool { return p.rows.draftedRows() > 0 || p.reader.changed() }
func (p *documentsPage) unsaved() bool { return p.drafted() }

func (p *documentsPage) save(done func(bool)) { p.saveDrafts(done) }

func (p *documentsPage) saveDrafts(done func(bool)) {
	p.rows.results.saveAll(func(saved bool) {
		if !saved || !p.reader.changed() {
			done(saved)
			return
		}
		p.view = documentList
		p.reader.save(done)
	})
}

func (p *documentsPage) discardDrafts() {
	p.rows.results.discardAll()
	p.reader.stop()
}

func (p *documentsPage) closed() {
	p.forgetPages()
	p.rows.closed()
}

// load reads the documents the first time the tab is seen.
func (p *documentsPage) load() {
	if !p.asked {
		p.asked = true
		p.read(p.typed(), resultPage{Size: p.rows.results.size}, nil)
		p.sample()
	}
}

func (p *documentsPage) typed() mongoQuery {
	query := mongoQuery{Filter: p.find.text(), Sort: p.order.text(), Filters: p.filters}
	if p.elastic() {
		query.Text, query.Rules = p.index.text, p.index.rules.applied
	}
	query.Index = p.index.chosen
	return query
}

// sample learns the fields of more documents than those on screen, for completion.
func (p *documentsPage) sample() {
	if !p.mongo() { // Elasticsearch tells of all its fields, and nothing completes those of the others
		return
	}
	w, object := p.workspace, p.object
	w.background.run(func() func() {
		var columns []treeColumn
		err := w.core.call("tree.columns", object, &columns)
		return func() {
			if err != nil {
				return // the documents on screen have fields too
			}
			p.fields = nil
			for _, column := range columns {
				p.fields = append(p.fields, mongoField{column.Name, column.DataType})
			}
		}
	})
}

// known are the fields to complete: those on screen, and those of the sample.
func (p *documentsPage) known() []mongoField {
	var fields []mongoField
	if p.shown != nil {
		fields = slices.Clone(p.shown.Fields)
	}
	for _, field := range p.fields {
		if !slices.ContainsFunc(fields, func(other mongoField) bool { return other.Name == field.Name }) {
			fields = append(fields, field)
		}
	}
	slices.SortFunc(fields, func(a, b mongoField) int { return strings.Compare(a.Name, b.Name) })
	return fields
}

// read reads a page of the documents a query finds, and calls then.
func (p *documentsPage) read(query mongoQuery, page resultPage, then func()) {
	pane := &p.rows.results
	core, object, first := p.workspace.core, p.object, p.shown == nil
	fetch := func() (*mongoDocuments, resultPage, error) {
		documents, err := core.mongoPage(object, query, page)
		return documents, page, err
	}
	if !p.mongo() {
		fetch = p.fetchIndex(query, page)
	}
	p.problem = ""
	pane.load(func() func() {
		documents, page, err := fetch()
		var indexes []treeIndex
		if err == nil && (first || page.Offset == 0) && object.TableType == "TABLE" {
			_ = core.call("tree.indexes", object, &indexes) // the documents are what counts
		}
		return func() {
			if then != nil {
				defer then()
			}
			if err != nil {
				p.fail(query, err)
				return
			}
			p.show(query, page, documents, indexes)
		}
	})
}

func (p *documentsPage) fail(query mongoQuery, err error) {
	pane := &p.rows.results
	if pane.current() != nil { // which stay, as they are what the next page is of
		p.problem = err.Error()
		return
	}
	pane.fail(err)
	p.query, p.shown = query, nil
	p.reader.follow()
}

// show shows a page. What the user has done with the columns stays as long as they are the
// same.
func (p *documentsPage) show(query mongoQuery, page resultPage, documents *mongoDocuments, indexes []treeIndex) {
	pane := &p.rows.results
	if !p.mongo() {
		p.takeIndex(documents)
	}
	result, set := pane.current(), documents.result()
	set.ExecutionMS = -1 // the web client does not tell
	same := query == p.query
	if indexes != nil {
		p.reader.indexes = indexes
	}
	p.query, p.shown, p.page = query, documents, page
	if len(documents.Rows) == 0 && result != nil {
		set.Columns, set.ColumnTypes = result.result.Columns, result.result.ColumnTypes // of what was there
	}
	run := statementRun{SQL: documents.Preview, ExecutedSQL: documents.Preview, CountSQL: documents.Preview, result: set, ran: true}
	if result == nil || !slices.Equal(result.result.Columns, set.Columns) {
		pane.show(p.at, documents.Preview, queryPageReply{statementRun: run, Statements: []statementRun{run}})
		result = pane.current()
		result.page.Size = page.Size
	} else {
		pane.settle()
		moved := page.Offset != result.page.Offset || page.Size != result.page.Size || !same
		result.statementRun = run
		result.grid.unsaved = false
		result.grid.replace(set)
		if moved {
			result.grid.grid.Selection.Clear()
			result.grid.grid.Scroll.ScrollTo(0)
		}
	}
	result.page, result.grid.offset, result.loaded = page, page.Offset, false
	result.counted, result.total, result.estimate = documents.Exact, documents.Total, 0
	switch rows := len(documents.Rows); {
	case !documents.Exact && (rows > 0 || page.Offset == 0) && rows < page.Size:
		result.counted, result.total = true, page.Offset+rows
	case !documents.Exact:
		result.estimate = documents.Total
	}
	pane.describe(p.source(), nil)
	if !p.mongo() {
		delete(result.grid.set.indexes, "_id") // it is no key of the mapping
	}
	result.grid.set.view.sort = nil
	if by := documents.SortedBy; by != nil {
		if column := slices.Index(set.Columns, by.Column); column >= 0 {
			result.grid.set.view.sort = &columnSort{column: column, descending: by.Descending}
		}
	}
	result.grid.set.arrange()
	pane.refreshPreview()
	p.reader.follow()
	p.countIndex()
}

func (p *documentsPage) source() resultSource {
	var indexes []tableIndex
	for _, index := range p.reader.indexes {
		indexes = append(indexes, index.tableIndex)
	}
	source := documentSource(p.object, &p.rows.results.current().result, indexes)
	source.Editability.Editable = p.writable()
	for i := range source.Table.Columns {
		column := &source.Table.Columns[i]
		column.fixed = p.elastic() && column.Name == "_routing"
	}
	return source
}

// apply reads the documents the conditions find, from the first on.
func (p *documentsPage) apply() {
	query := p.typed()
	p.read(query, resultPage{Size: p.rows.results.size}, func() {
		if p.query == query && p.shown != nil && p.shown.Filter != nil {
			p.workspace.keepCondition(func(h *conditionHistory) { h.remember(p.find.scope(), *p.shown.Filter) })
		}
	})
}

func (p *documentsPage) readPage(page resultPage, then func()) { p.read(p.query, page, then) }

func (p *documentsPage) refresh() {
	if pane := &p.rows.results; pane.loading || pane.saving {
		return
	}
	query, page := p.typed(), resultPage{Size: p.rows.results.size}
	if query == p.query {
		page.Offset = p.page.Offset
	}
	p.forgetPages() // which are of the documents as they were
	p.read(query, page, nil)
	p.sample()
}

// sorts has the server order the documents, which is written into sort, and reports whether
// it is not the grid that sorts.
func (p *documentsPage) sorts(by *columnSort) bool {
	set := &p.rows.results.current().grid.set
	if by == nil && set.view.sort != nil && set.view.sort.local || by != nil && by.local {
		return false
	}
	order := ""
	if by != nil {
		if problem := p.sortable(set.result.Columns[by.column]); problem != "" {
			p.problem = problem
			return true
		}
		direction := 1
		if by.descending {
			direction = -1
		}
		order = fmt.Sprintf("{%s:%d}", quoted(set.result.Columns[by.column]), direction)
	}
	p.order.set(cmp.Or(order, "{}"))
	query := p.query
	query.Sort = p.order.text()
	p.read(query, resultPage{Size: p.rows.results.size}, nil)
	return true
}

func (p *documentsPage) count(done func(total int, err error)) {
	core, object, filter, method := p.workspace.core, p.object, p.shown.Filter, p.method("count")
	p.workspace.background.run(func() func() {
		total, err := core.countDocuments(method, object, filter)
		return func() { done(total, err) }
	})
}

// changes are the drafts of the grid as the core takes them.
func (p *documentsPage) changes(result *statementResult) mongoSave {
	return mongoSave{target: p.at, Name: p.object.Name, Kind: "grid", Changes: mongoDrafts(&result.grid.set, p.object.Name, p.shown.Source)}
}

// documentsState is what the session keeps.
type documentsState struct {
	Object  objectRequest `json:"object"`
	Filter  string        `json:"filterInput,omitempty"`
	Sort    string        `json:"sortInput,omitempty"`
	Filters bool          `json:"filterEnabled"`
	View    documentsView `json:"viewMode"`
	Search  string        `json:"elasticsearchTextSearch,omitempty"`
	Rules   []*indexRule  `json:"documentFilterRules,omitempty"`
	Applied string        `json:"appliedDocumentFilter,omitempty"`
	Index   string        `json:"dynamodbIndex,omitempty"`
}

func (p *documentsPage) snapshot() savedTab {
	state, _ := json.Marshal(documentsState{p.object, p.find.text(), p.order.text(), p.filters, p.view, p.index.text, p.index.rules.rules, p.index.rules.applied, p.index.chosen})
	return savedTab{State: state, SQL: p.object.Name}
}

func (w *workspace) reopenDocuments(saved savedTab) tabPage {
	var state documentsState
	if json.Unmarshal(saved.State, &state) != nil || state.Object.Name == "" {
		state = documentsState{Object: objectRequest{target: saved.place(), Name: saved.SQL, Kind: collectionKind}, Filters: true, View: documentGrid}
	}
	p := newDocumentsPage(w, state.Object)
	p.title, p.filters, p.view = saved.Title, state.Filters, state.View
	p.find.set(cmp.Or(state.Filter, "{}"))
	p.order.set(cmp.Or(state.Sort, "{}"))
	p.index.restore(state)
	return p
}

func (p *documentsPage) declare() {
	p.load()
	ui.Column().FillWidth().Basis(0).Grow(1).PadBottom(3).Children(func() {
		p.declareHeading()
		if p.elastic() {
			p.declareSearch()
		}
		if p.problem != "" && (p.view == documentGrid || p.view == documentJSON) {
			p.declareProblem()
		}
		switch p.view {
		case documentGrid:
			p.rows.results.declare(p.rows)
		case documentJSON:
			p.pageText.declare(p)
		default:
			p.reader.declare()
		}
	})
}

// declareProblem tells why a read failed over the documents that stay.
func (p *documentsPage) declareProblem() {
	rule()
	ui.Row().FillWidth().Shrink(0).PadX(12).PadY(6).Gap(8).Items(ui.Center).Background(danger.WithAlpha(0.1)).Children(func() {
		ui.Wrap(p.problem).FontSize(12).LineHeight(16).Color(danger).Basis(0).Grow(1)
		copying := ui.ButtonBase(tr("Copy")).Size(20, 20).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(accent)).Focus(focusLook())
		if copying.Children(func() { ui.Icon(lucide.Copy).Size(12, 12).Color(danger.WithAlpha(0.7)) }).Clicked() {
			p.workspace.copyText(p.problem)
		}
	})
}

// countLabel tells how many documents the query finds.
func (p *documentsPage) countLabel() string {
	current := p.rows.results.current()
	switch {
	case p.elastic():
		return "Documents"
	case p.store() == dynamoStore && current != nil && !current.counted:
		return trf("≥%d Items", current.estimate)
	case p.store() == dynamoStore && current != nil:
		return trf("%d Items", current.total)
	case (p.store() == couchStore || p.store() == solrStore) && current != nil:
		return trf("%d Documents", max(current.total, current.estimate))
	case p.shown == nil || current == nil:
		return "0 documents"
	case !current.counted:
		return trf("≈%d documents", current.estimate)
	}
	return trf("%d documents", current.total)
}

func (p *documentsPage) declareHeading() {
	pane := &p.rows.results
	quiet := func(text string) ui.Box { return ui.Text(text).FontSize(12).Color(mutedInk) }
	ui.Row().FillWidth().Height(35).Shrink(0).PadX(12).Gap(4).Items(ui.Center).Background(paper).Children(func() {
		p.declareViews()
		ui.Row().MinWidth(0).Gap(4).Items(ui.Center).Children(func() {
			ui.Row().Height(20).MaxWidth(208).PadX(4).Gap(4).Items(ui.Center).Children(func() {
				ui.Icon(lucide.Database).Size(12, 12).Color(mutedInk.WithAlpha(0.7))
				quiet(p.workspace.connectionName(p.at.ConnectionID)).Ellipsis()
			})
			quiet("/").Color(mutedInk.WithAlpha(0.4))
			ui.Row().Height(20).MaxWidth(192).PadX(4).Items(ui.Center).Children(func() { quiet(p.at.Database).Ellipsis() })
			ui.Icon(lucide.ChevronRight).Size(12, 12).Color(mutedInk.WithAlpha(0.4))
			ui.Row().Height(20).MinWidth(64).PadX(8).Radius(6).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.6)).Children(func() {
				ui.Text(p.object.Name).FontSize(12).Weight(gfx.WeightMedium).Ellipsis()
			})
		})
		quiet(tr(p.countLabel())).MarginLeft(4).Shrink(0)
		p.declareDefaults()
		p.declareTable()
		if p.view != documentGrid {
			p.declarePaging()
		}
		ui.Spacer()
		current := pane.current()
		switch {
		case p.view == documentGrid && current != nil && current.hasRows():
			pane.declareColumnButtons(&current.grid)
			pane.declareViewOptions()
		case p.view == documentJSON && p.shown != nil:
			if headingButton("Copy JSON · Current page", lucide.Copy).Clicked() {
				p.pageText.copy(p)
			}
		}
	})
	rule()
}

// declareViews chooses how the documents are shown.
func (p *documentsPage) declareViews() {
	busy := p.rows.results.saving || p.rows.draftedRows() > 0 || p.reader.editing
	ui.Row().Height(22).Shrink(0).MarginRight(8).Radius(6).Border(1, hairline).Clip().Items(ui.Center).Children(func() {
		view := func(view documentsView, label string, width float32, content func(tint gfx.Color)) {
			button := ui.ButtonBase(tr(label)).Size(width, 20).Center().Hover(ui.Look{}.Background(accent)).Tooltip(tr(label))
			tint := ink
			if p.view == view {
				button.Background(accent)
			}
			if view == documentJSON && busy {
				button.Disabled(true)
				tint = faint(ink, false)
			}
			button.Children(func() { content(tint) })
			if button.Clicked() {
				p.rows.results.finish()
				p.showView(view)
			}
		}
		view(documentList, "Document View", 20, func(tint gfx.Color) { ui.Icon(lucide.Braces).Size(12, 12).Color(tint) })
		view(documentGrid, "Table View", 20, func(tint gfx.Color) { ui.Icon(lucide.Table2).Size(12, 12).Color(tint) })
		if p.mongo() {
			view(documentJSON, "JSON Preview", 37, func(tint gfx.Color) { ui.Text(tr("JSON")).FontSize(11).Mono().Color(tint) })
		}
	})
}

// showView changes the view. The document of the selected row is the one that is read.
func (p *documentsPage) showView(view documentsView) {
	if current := p.rows.results.current(); view == documentList && p.view == documentGrid && current != nil && !p.reader.editing {
		if rows := current.grid.targetRows(); len(rows) > 0 && current.grid.set.added(rows[0]) == nil {
			p.reader.open(current.grid.set.place(rows[0]))
		}
	}
	p.view = view
	switch view {
	case documentList:
		p.workspace.keepPreferences(func(p *preferences) { p.DocumentView = "document" })
	case documentGrid:
		p.workspace.keepPreferences(func(p *preferences) { p.DocumentView = tableDocuments })
	}
}

// declarePaging are the commands of the views without the bars of the grid.
func (p *documentsPage) declarePaging() {
	pane := &p.rows.results
	small := func(label string, icon gfx.Icon, on bool) bool {
		return ui.ButtonBase(tr(label)).Size(20, 20).Shrink(0).Radius(6).Center().Disabled(!on).Hover(ui.Look{}.Background(accent)).Tooltip(tr(label)).
			Children(func() { ui.Icon(icon).Size(12, 12).Color(faint(ink, on)) }).Clicked()
	}
	if p.view == documentList && small("Add Document", lucide.Plus, p.writable() && !p.reader.editing) {
		p.reader.add()
	}
	if small("Refresh", lucide.RefreshCw, !pane.loading) {
		p.refresh()
	}
	current := pane.current()
	if current == nil {
		return
	}
	turn := func(offset int) { p.read(p.query, resultPage{Size: p.page.Size, Offset: offset}, nil) }
	idle := !pane.loading && !p.reader.editing
	ui.Row().MarginLeft(4).Gap(4).Items(ui.Center).Children(func() {
		if small("Previous Page", lucide.ChevronLeft, idle && p.page.Offset > 0) {
			turn(max(p.page.Offset-p.page.Size, 0))
		}
		number := p.page.Offset/p.page.Size + 1
		text := fmt.Sprint(number)
		if last, known := current.lastPage(); known && current.counted && number <= last {
			text = fmt.Sprintf("%d / %d", number, last)
		}
		ui.Text(text).FontSize(12).Color(mutedInk)
		if small("Next Page", lucide.ChevronRight, idle && current.hasNext()) {
			turn(p.page.Offset + p.page.Size)
		}
	})
}

// documentButtons is the room that the buttons only MongoDB has take of the conditions.
const documentButtons = 300

// declareConditions is the bar over the grid: which documents are read, and what can be done
// with them.
func (p *documentsPage) declareConditions() {
	pane := &p.rows.results
	current := pane.current()
	narrow := float32(narrowBar)
	if p.mongo() {
		narrow += documentButtons
	}
	tight := p.room < narrow
	bar := ui.Row().FillWidth().Height(11 + max(p.find.height(), p.order.height())).Shrink(0).Items(ui.Start).Clip().Background(barFill)
	bar.DrawOver(func(d *ui.DrawContext) {
		before := p.room
		if p.room = d.Rect.Width; before < narrow != (p.room < narrow) {
			ui.Canvas().RequestFrame()
		}
	}).Children(func() {
		if current != nil && current.grid.set.editable {
			ui.Row().FillHeight().Shrink(0).PadX(8).Items(ui.Center).Children(func() { declareRowFilter(&current.grid.set) })
			ui.Row().Width(1).Shrink(0).FillHeight().Background(hairline)
		}
		ui.Row().Basis(0).Grow(1).FillHeight().Children(func() {
			ui.Row().Width(p.split.Pos).Shrink(0).FillHeight().Clip().Children(func() {
				p.find.declare(func() {
					p.builders.declareFilter()
					if ui.Checkbox(&p.filters, tr("Apply Filter")).Size(14, 14).Shrink(0).Changed() {
						ui.After(p.apply)
					}
				})
			})
			ui.SplitterBase(&p.split).Mins(90, 90).Label(tr("Resize document filter and sort")).SplitterThickness(8).Draw(drawConditionSplitter)
			ui.Row().Basis(0).Grow(1).FillHeight().Clip().Children(func() { p.order.declare(map[bool]func(){true: p.builders.declareSort}[p.mongo()]) })
		})
		ui.Row().Width(1).Shrink(0).FillHeight().Background(hairline)
		ui.Row().FillHeight().Shrink(0).PadX(4).Gap(4).Items(ui.Center).Children(func() {
			pane.tight = tight
			if current != nil {
				current.grid.declareConditions()
				pane.declareActions(current)
			} else if pane.actionButton("Refresh", lucide.RefreshCcw, faint(ink, !pane.loading)).Disabled(pane.loading).Clicked() {
				pane.refresh()
			}
			pane.tight = p.room < narrowBar // the heading and the status have the whole width
		})
	})
	rule()
}
