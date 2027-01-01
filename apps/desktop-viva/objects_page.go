package main

import (
	"cmp"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// objectsPage lists the objects of a schema. What it shows and how it behaves follows
// ObjectBrowser.vue.
type objectsPage struct {
	serverPage
	schemas []string // to choose from

	rows, shown []*objectRow
	view        objectView
	arranged    objectView // what shown was made for
	stale       bool
	kindChosen  bool // by the user, so a load leaves it alone
	loading     bool
	loaded      bool
	failure     string
	loads       int // tells the reply of the last load from one it replaced

	search       ui.Field
	searching    bool // the search takes the keyboard in the next paint
	table        browserTable
	cards        cardGrid
	columns      columnChoice
	schemaOpen   bool
	copyOpen     bool
	moreOpen     bool
	sortOpen     bool
	schemaSearch string
	width        float32 // of the tool bar
	columnsOpen  bool
	selected     string          // the row the user is on
	batch        map[string]bool // the rows chosen for something together
	anchor       string          // where a range starts
	menu         string          // the row whose menu is open
	pending      string          // the row clicked, unless a second click follows
	due          time.Duration
	panel        sourcePanel
	event        eventEditor // in place of the list
	area         gfx.Rect
}

// openObjects shows the objects of a schema, or of a database that has none, narrowed to
// kind unless it is "".
func (w *workspace) openObjects(at target, kind objectKind) *objectsPage {
	page := showPage(w, at, func() *objectsPage { return newObjectsPage(w, at) })
	if kind != "" {
		page.view.kind, page.kindChosen, page.stale = kind, true, true
	}
	return page
}

func newObjectsPage(w *workspace, at target) *objectsPage {
	page := &objectsPage{serverPage: w.serverPage(at), batch: map[string]bool{}, view: objectView{sort: objectNameColumn, expanded: map[string]bool{}}}
	page.table.list.Label = func(i int) string { return page.shown[i].label }
	page.table.list.NoTypeahead = true
	page.panel.init(page)
	page.event.page = page
	page.columns = w.columnChoice(page.columnsKey())
	return page
}

func (p *objectsPage) columnsKey() string {
	return strings.Join([]string{p.at.ConnectionID, p.at.Database, p.at.Schema}, ":")
}

func (p *objectsPage) icon() (gfx.Icon, gfx.Color) {
	if p.event.open {
		return lucide.Clock, orange400
	}
	return lucide.Table, amber500
}

// collections reports whether the page is of MongoDB. There is nothing to show beside its
// rows then, and nothing to do with several of them.
func (p *objectsPage) collections() bool { return p.workspace.databaseType(p.at) == "mongodb" }

func (p *objectsPage) refresh() {
	p.load()
	p.panel.reload()
}

// load reads the objects, and after them the sizes of the tables. The rows of before stay
// until the new ones are there.
func (p *objectsPage) load() {
	if !p.asked {
		p.asked = true
		p.loadSchemas()
	}
	p.loads++
	p.loading, p.failure = true, ""
	load, at, w := p.loads, p.at, p.workspace
	w.background.run(func() func() {
		objects, err := w.core.browserObjects(at)
		return func() {
			if p.loads != load {
				return
			}
			p.loading, p.loaded = false, true
			if err != nil {
				p.failure = err.Error()
				return
			}
			p.take(objectRows(objects, cmp.Or(at.Schema, at.Database)))
			w.noteOpenConnections()
			w.background.run(func() func() {
				statistics, err := w.core.browserStatistics(at)
				return func() {
					if p.loads == load && err == nil { // the sizes are an extra
						addStatistics(p.rows, statistics, cmp.Or(at.Schema, at.Database))
						p.stale = true
					}
				}
			})
		}
	})
}

// take shows rows and forgets what was chosen and is gone. A schema opens on its tables
// when it has any.
func (p *objectsPage) take(rows []*objectRow) {
	p.rows, p.stale = rows, true
	batch := map[string]bool{}
	for _, row := range rows {
		if p.batch[row.id] {
			batch[row.id] = true
		}
	}
	p.batch = batch
	for _, kind := range []objectKind{tableKind, collectionKind} {
		if !p.kindChosen && p.count(kind) > 0 {
			p.view.kind = kind
		}
	}
}

func (p *objectsPage) loadSchemas() {
	if p.at.Schema == "" {
		return
	}
	w, at := p.workspace, p.at
	at.Schema = ""
	w.background.run(func() func() {
		var schemas []treeSchema
		err := w.core.call("tree.schemas", at, &schemas)
		return func() {
			if err != nil {
				return // the schema shown is still there
			}
			p.schemas = nil
			for _, schema := range schemas {
				p.schemas = append(p.schemas, schema.Name)
			}
		}
	})
}

// useSchema shows another schema in the same tab.
func (p *objectsPage) useSchema(schema string) {
	p.at.Schema, p.title = schema, ""
	numberTabs(p.workspace.tabs)
	p.rows, p.shown, p.loaded, p.kindChosen = nil, nil, false, false
	p.view.kind, p.view.expanded = "", map[string]bool{}
	p.selected, p.batch = "", map[string]bool{}
	p.columns = p.workspace.columnChoice(p.columnsKey())
	p.panel.close()
	p.load()
}

// count is how many objects of a kind the search finds.
func (p *objectsPage) count(kind objectKind) int {
	matches, count := objectMatcher(p.view.query), 0
	for _, row := range p.rows {
		if row.is(kind) && matches(row) {
			count++
		}
	}
	return count
}

func (p *objectsPage) has(kind objectKind) bool {
	return slices.ContainsFunc(p.rows, func(row *objectRow) bool { return row.is(kind) })
}

// kinds are the kinds to choose from: those of the schema, and the chosen one.
func (p *objectsPage) kinds() []objectKind {
	kinds := []objectKind{""}
	for _, kind := range browserKinds {
		if p.view.kind == kind || p.has(kind) {
			kinds = append(kinds, kind)
		}
	}
	return kinds
}

func (p *objectsPage) kindLabel(kind objectKind) string {
	name := "All"
	if kind != "" {
		name = groupLabels[kind]
	}
	return fmt.Sprintf("%s %d", tr(name), p.count(kind))
}

func (p *objectsPage) useKind(kind objectKind) {
	p.view.kind, p.kindChosen, p.batch = kind, true, map[string]bool{}
}

func (p *objectsPage) useSort(column objectColumn) {
	if p.view.sort == column {
		p.view.descending = !p.view.descending
	} else {
		p.view.sort, p.view.descending = column, column.startsDescending()
	}
}

// follow arranges the rows again when the search, the kind or the order changed.
func (p *objectsPage) follow() {
	p.view.query = p.search.Text()
	now, before := p.view, p.arranged
	changed := now.kind != before.kind || now.query != before.query || now.sort != before.sort || now.descending != before.descending
	if !changed && !p.stale {
		return
	}
	p.shown, p.arranged, p.stale = p.view.arrange(p.rows), now, false
	if changed {
		p.table.list.ScrollTo(0, ui.ListStart)
	}
	p.table.list.Select(p.rowPlace(p.selected))
}

// place is where a row is in the list, or -1.
func (p *objectsPage) rowPlace(id string) int {
	return slices.IndexFunc(p.shown, func(row *objectRow) bool { return row.id == id })
}

func (p *objectsPage) row(id string) *objectRow {
	i := slices.IndexFunc(p.rows, func(row *objectRow) bool { return row.id == id })
	if i < 0 {
		return nil
	}
	return p.rows[i]
}

// chosen are the rows of the batch, in the order of their names, and how many of them the
// list does not show.
func (p *objectsPage) chosen() (rows []*objectRow, hidden int) {
	if len(p.batch) == 0 {
		return nil, 0
	}
	for _, row := range p.rows {
		if p.batch[row.id] {
			rows = append(rows, row)
			if p.rowPlace(row.id) < 0 {
				hidden++
			}
		}
	}
	return rows, hidden
}

func onlyTables(rows []*objectRow) bool {
	return !slices.ContainsFunc(rows, func(row *objectRow) bool { return row.Kind != tableKind })
}

func (p *objectsPage) request(row *objectRow) objectRequest {
	at := p.at
	request := objectRequest{target: at, Name: row.Name, Kind: row.Kind, TableType: row.TableType, Signature: row.Signature}
	if row.Kind == triggerKind {
		request.Table = row.ParentName
	}
	return request
}

func (p *objectsPage) declare() {
	if !p.asked {
		p.load()
	}
	p.follow()
	p.clickLater()
	ui.Key("objects")
	page := ui.Column().Fill().Background(paper)
	if p.event.open {
		page.Children(p.event.declare)
		return
	}
	if ui.Shortcut(0, "f5") {
		p.refresh()
	}
	page.Children(func() {
		p.declareToolbar()
		p.declareBatchBar()
		if p.failure != "" && len(p.rows) > 0 {
			ui.Row().FillWidth().Height(32).Shrink(0).PadX(12).Items(ui.Center).Background(danger.WithAlpha(0.05)).DrawOver(drawLowerEdge).
				Children(func() { ui.Text(p.failure).FontSize(12).Color(danger).Ellipsis() })
		}
		switch {
		case !p.loaded:
			declareNotice(tr("Loading objects..."), mutedInk, true)
		case p.failure != "" && len(p.rows) == 0:
			declareNotice(p.failure, danger, false)
		case len(p.shown) == 0:
			declareNotice(tr("No objects found"), mutedInk, false)
		default:
			room := ui.Row().FillWidth().Basis(0).Grow(1)
			room.Draw(func(d *ui.DrawContext) { p.area = d.Rect })
			room.Children(func() {
				ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(p.declareRows)
				p.panel.declare()
			})
		}
	})
}

// declareNotice is what a page shows in place of its rows.
func declareNotice(text string, color gfx.Color, busy bool) {
	ui.Row().FillWidth().Basis(0).Grow(1).PadX(24).Gap(8).Center().Children(func() {
		if busy {
			ui.Spinner().Size(16, 16)
		}
		ui.Wrap(text).FontSize(14).Color(color)
	})
}

func (p *objectsPage) declareRows() {
	p.table.columns = p.headings()
	p.table.checks = prefs.ObjectChecks || len(p.batch) > 0
	if prefs.ObjectView != listView {
		p.declareCards()
		return
	}
	clicked := p.table.declareHeader(p.view.sort, p.view.descending, func() {
		all := len(p.shown) > 0 && !slices.ContainsFunc(p.shown, func(row *objectRow) bool { return !p.batch[row.id] })
		if checkButton(tr("Select all"), all).Clicked() {
			for _, row := range p.shown {
				p.choose(row.id, !all)
			}
		}
	})
	if clicked != "" {
		ui.After(func() { p.useSort(clicked) })
	}
	list := &p.table.list
	ui.List(list, len(p.shown), p.declareRow).Label(tr("Objects")).FillWidth().Basis(0).Grow(1)
	if list.Changed() {
		p.moved()
	}
}

// moved follows the keyboard to another row, and shows it in an open panel.
func (p *objectsPage) moved() {
	i := p.table.list.Selected()
	if i < 0 || i >= len(p.shown) || p.shown[i].id == p.selected {
		return
	}
	p.selected = p.shown[i].id
	if p.panel.open {
		p.panel.show(p.shown[i])
		ui.Canvas().RequestFrame()
	}
}

func (p *objectsPage) choose(id string, on bool) {
	if on {
		p.batch[id] = true
	} else {
		delete(p.batch, id)
	}
}

func checkButton(label string, on bool) ui.Box {
	icon, tint := lucide.Square, mutedInk
	if on {
		icon, tint = lucide.SquareCheckBig, primaryInk
	}
	return ui.ButtonBase(label).Size(24, 24).Radius(4).Center().Hover(ui.Look{}.Background(accent)).
		Children(func() { ui.Icon(icon).Size(14, 14).Color(tint) })
}

func (p *objectsPage) declareRow(listed ui.ListRow) {
	row := p.shown[listed.Index]
	element := listed.Element.FillWidth().Height(browserRowHeight).PadX(browserPad).Gap(browserPad).Items(ui.Center)
	p.style(element, row, accent.WithAlpha(accent.Alpha*0.4), listed.Focused())
	element.Children(func() {
		if p.table.checks {
			ui.Row().Width(checkboxColumn).Shrink(0).Children(func() {
				if checkButton(trf("Select %s", row.label), p.batch[row.id]).Clicked() {
					p.choose(row.id, !p.batch[row.id])
					p.anchor = row.id
				}
			})
		}
		p.table.declareCells(func() { p.declareName(row) }, row.text)
	})
	p.declareMenu(element, row)
	if element.Clicked() {
		p.clicked(row, element.ClickModifiers(), element.DoubleClicked())
	}
}

// style paints the row as chosen, or as the one the user is on, which has a mark at its
// start.
func (p *objectsPage) style(element ui.Box, row *objectRow, hover gfx.Color, focused bool) {
	current := p.selected == row.id || p.panel.open && p.panel.row == row.id
	if current || p.batch[row.id] || p.menu == row.id {
		element.Background(accent)
	} else {
		element.Hover(ui.Look{}.Background(hover))
	}
	element.DrawOver(func(d *ui.DrawContext) {
		drawLowerEdge(d)
		if current && !p.batch[row.id] {
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 3, Height: d.Rect.Height}, primaryInk)
		}
		if focused {
			d.Canvas.Border(d.Rect, 1, ring, gfx.Color{})
		}
	})
}

func (p *objectsPage) declareName(row *objectRow) {
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		if row.depth > 0 {
			ui.Slot().Size(float32(row.depth)*partitionIndent, 20).Shrink(0)
		}
		if row.partitions > 0 {
			icon := lucide.ChevronRight
			if p.view.expanded[row.id] {
				icon = lucide.ChevronDown
			}
			toggle := ui.ButtonBase(trf("Partitions of %s", row.Name)).Size(20, 20).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(accent))
			toggle.Children(func() { ui.Icon(icon).Size(14, 14).Color(mutedInk) })
			if toggle.Clicked() {
				p.view.expanded[row.id] = !p.view.expanded[row.id]
				p.stale = true
				ui.Canvas().RequestFrame()
			}
		} else if row.parent != nil {
			ui.Slot().Size(20, 20).Shrink(0)
		}
		icon := objectIcon(row)
		ui.Icon(*icon.icon).Size(14, 14).Shrink(0).Color(icon.color)
		ui.Text(row.label).FontSize(13).Weight(gfx.WeightMedium).Color(ink).MarginBottom(1).Ellipsis().EllipsisTooltip(true)
		if row.partitions > 0 {
			ui.Row().Height(16).Shrink(0).PadX(6).Radius(4).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4)).Items(ui.Center).Children(func() {
				ui.Text(trf("%d partitions", row.partitions)).FontSize(10).Weight(gfx.WeightMedium).Color(mutedInk)
			})
		}
	})
}

const partitionIndent = 16

// objectIcon is the icon of the sidebar, but for triggers.
func objectIcon(row *objectRow) nodeIcon {
	if row.Kind == triggerKind {
		return nodeIcon{&lucide.RotateCcw, rose}
	}
	return objectIcons[row.Kind]
}

const clickPause = 250 * time.Millisecond // for a second click

// clicked follows a click on a row: it shows the object beside the list, and a double
// click opens it. With Shift or Control it chooses rows instead.
func (p *objectsPage) clicked(row *objectRow, modifiers gfx.Modifiers, double bool) {
	p.selected = row.id
	if row.Kind == collectionKind {
		ui.After(func() { p.openData(row) })
		return
	}
	switch {
	case modifiers&gfx.ModifierShift != 0:
		from, to := p.rowPlace(p.anchor), p.rowPlace(row.id)
		if from < 0 {
			from, p.anchor = to, row.id
		}
		p.batch = map[string]bool{}
		for _, row := range p.shown[min(from, to) : max(from, to)+1] {
			p.batch[row.id] = true
		}
		return
	case modifiers&ui.Primary != 0:
		p.choose(row.id, !p.batch[row.id])
		p.anchor = row.id
		return
	}
	p.anchor = row.id
	if double {
		p.pending = ""
		ui.After(func() { p.openRow(row) })
	} else if prefs.ObjectDetails || p.panel.open {
		p.pending, p.due = row.id, ui.Canvas().Now()+clickPause
	}
}

// clickLater shows the row that was clicked once, when no second click came.
func (p *objectsPage) clickLater() {
	if p.pending == "" {
		return
	}
	canvas := ui.Canvas()
	if canvas.Now() < p.due {
		canvas.RequestFrameIn(p.due - canvas.Now())
		return
	}
	row := p.row(p.pending)
	p.pending = ""
	if row != nil {
		p.panel.show(row)
	}
	canvas.RequestFrame()
}
