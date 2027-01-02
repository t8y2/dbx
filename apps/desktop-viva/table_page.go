package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// tablePage makes a tab one of the rows of a table: it has conditions in the place of a
// SQL editor, over the result area of a query.
type tablePage struct {
	tab    *queryTab
	object objectRequest
	info   *tableInfo // nil until it was read
	// waiting is set until the user asks for what the tab shows, after a restart.
	waiting bool
	stale   bool // the table was changed since
	where   conditionField
	order   conditionField
	filter  filterBuilder
	sort    sortBuilder
	// query is what the rows on screen were read with.
	query  tableQuery
	shown  *tableInfo // what the result area was told of the table
	split  ui.SplitterState
	room   float32 // the width of the bar with the conditions
	fill   fullValues
	drawer tableDrawer
	key    virtualKey
	// structure is set when the tab changes the table in place of showing its rows.
	structure *tableStructure

	bookmarking bool // the menu of the saved conditions is open
	trying      bool // the table is being opened with them
}

// openTable opens a tab on the rows of a table that where finds, and shows it.
func (w *workspace) openTable(object objectRequest, where string) *queryTab {
	tab := w.newTab(object.Name, object.target, "")
	tab.showTable(object)
	tab.table.where.set(where)
	if where == "" {
		tab.table.useDefaults()
	}
	w.insertTab(len(w.tabs), tab)
	tab.table.open()
	return tab
}

// showTable makes tab one of a table.
func (tab *queryTab) showTable(object objectRequest) {
	page := &tablePage{tab: tab, object: object}
	page.where.init(page, whereCondition)
	page.order.init(page, orderCondition)
	page.filter = filterBuilder{table: page, lists: lists{font: 12}}
	page.sort = sortBuilder{table: page, lists: lists{font: 12}}
	page.split.Ratio, page.room = 0.5, narrowBar
	tab.output, tab.table = true, page
	tab.results.init(tab) // tables have a page size of their own
}

// open reads what the tab shows: the table and its first page, or its structure.
func (t *tablePage) open() {
	t.waiting = false
	if t.structure != nil {
		t.structure.load()
		return
	}
	t.read(tableQuery{t.where.text(), t.order.text()}, t.firstPage(), true, nil)
}

func (t *tablePage) firstPage() resultPage { return resultPage{Size: t.tab.results.size} }

// read reads a page of the rows that query finds. again looks the table up as well,
// which may have changed since. then is called once the rows are here, or are not.
func (t *tablePage) read(query tableQuery, page resultPage, again bool, then func()) {
	pane := &t.tab.results
	core, at, info, identifier := t.tab.workspace.core, t.at(), t.info, t.tab.workspace.rowKeys[rowKeyOf(t.object)]
	again = again || info == nil || t.stale
	pane.load(func() func() {
		var err error
		if again {
			info, err = core.openTable(t.object, identifier)
		}
		var reply queryPageReply
		refused := false
		if err == nil {
			reply, err = core.tableRows(at, info.Table, query, page)
			refused = err != nil
		}
		return func() {
			if then != nil {
				defer then()
			}
			if refused && t.trying {
				t.dropDefaults()
				return
			}
			t.trying = false
			if err != nil {
				t.fail(query, err)
				t.tab.workspace.noteQueryFailed(t.object.ConnectionID)
				return
			}
			t.tab.workspace.noteQueried(t.object.ConnectionID)
			t.show(info, query, page, reply)
		}
	})
}

// at is where the statements of the page run. They name the schema themselves.
func (t *tablePage) at() target {
	return target{ConnectionID: t.object.ConnectionID, Database: t.object.Database}
}

// fail shows why rows could not be read: in place of the ones that were read with other
// conditions, or over them when another page of them was asked for.
func (t *tablePage) fail(query tableQuery, err error) {
	pane := &t.tab.results
	if pane.current() != nil && query == t.query {
		pane.report("Query Error", err)
		return
	}
	pane.fail(err)
	t.query, t.shown = query, nil
}

// show shows a page. The columns the user has sized and the values chosen to be shown
// stay as long as the table has the same columns.
func (t *tablePage) show(info *tableInfo, query tableQuery, page resultPage, reply queryPageReply) {
	pane := &t.tab.results
	result := pane.current()
	same := t.query.Where == query.Where
	t.info, t.query, t.stale = info, query, false
	if result == nil || !slices.Equal(result.result.Columns, reply.result.Columns) {
		pane.show(t.at(), reply.SQL, reply)
		result = pane.current()
	} else {
		pane.settle()
		moved := page.Offset != result.page.Offset || page.Size != result.page.Size || !same
		result.statementRun = reply.statementRun
		result.grid.unsaved = false
		result.grid.replace(reply.result)
		if moved {
			result.grid.grid.Selection.Clear()
			result.grid.grid.Scroll.ScrollTo(0)
		}
		if !same {
			result.counted = false
		}
	}
	result.page, result.grid.offset, result.loaded = page, page.Offset, false
	if t.shown != info {
		t.drawer.forget()
		t.shown = info
		pane.describe(info.resultSource, nil)
	}
	result.grid.set.view.sort = t.sorted()
	result.grid.set.arrange()
	result.learnTotal()
	if page.Offset == 0 && len(reply.result.Rows) == 0 {
		result.total, result.counted = 0, true
	}
	pane.refreshPreview()
	t.fill.dismissed = t.fill.dismissed && same
}

// apply reads the rows the conditions find, from the first page on.
func (t *tablePage) apply() {
	query := tableQuery{t.where.text(), t.order.text()}
	t.where.remember()
	t.order.remember()
	t.read(query, t.firstPage(), false, nil)
}

// refresh reads the page again, with conditions that were typed and not applied yet.
func (t *tablePage) refresh() {
	pane := &t.tab.results
	if pane.loading || pane.saving {
		return
	}
	query, page := tableQuery{t.where.text(), t.order.text()}, t.firstPage()
	if current := pane.current(); current != nil && query == t.query {
		page.Offset = current.page.Offset
	}
	t.read(query, page, true, nil)
}

// sortBy has the database order the rows by a column, or by nothing. As in the web
// client the order is written into ORDER BY.
func (t *tablePage) sortBy(by *columnSort) {
	order := ""
	if by != nil {
		order = t.info.order(by)
	}
	t.order.set(order)
	t.sort.follow(by, order)
	t.read(tableQuery{t.query.Where, order}, t.firstPage(), false, nil)
}

// sorted is the column the rows are ordered by, when it is one.
func (t *tablePage) sorted() *columnSort { return t.info.orderedBy(t.query.OrderBy) }

// order is a column in ORDER BY, and orderedBy the column that is there, if it is one.
func (info *tableInfo) order(by *columnSort) string {
	if by.descending {
		return info.Names[by.column].Quoted + " DESC"
	}
	return info.Names[by.column].Quoted + " ASC"
}

func (info *tableInfo) orderedBy(term string) *columnSort {
	column, direction := strings.TrimSpace(term), ""
	if at := strings.LastIndexByte(column, ' '); at > 0 {
		if word := strings.ToUpper(column[at+1:]); word == "ASC" || word == "DESC" {
			column, direction = strings.TrimSpace(column[:at]), word
		}
	}
	for i, name := range info.Names {
		if column == name.Quoted || strings.EqualFold(column, name.Plain) {
			return &columnSort{column: i, descending: direction == "DESC"}
		}
	}
	return nil
}

// sorts takes over a sort of the result area when it is for the table, and reports
// whether it did.
func (t *tablePage) sorts(by *columnSort) bool {
	set := &t.tab.results.current().grid.set
	if by == nil && set.view.sort != nil && set.view.sort.local {
		return false
	}
	if by == nil || !by.local {
		t.sortBy(by)
		return true
	}
	for cell := range set.result.shortened {
		if cell.Column == by.column {
			t.tab.results.say(tr("This column contains large-value previews and cannot be sorted locally by preview content. Use database sorting instead."))
			return true
		}
	}
	return false
}

func (t *tablePage) declare() {
	switch {
	case t.waiting && t.structure != nil: // it has no rows, which can be many
		t.open()
		t.structure.declare()
	case t.waiting:
		t.declareReload()
	case t.structure != nil:
		t.structure.declare()
	default:
		ui.Column().FillWidth().Basis(0).Grow(1).PadBottom(3).Children(func() {
			t.declareHeading()
			t.tab.results.declare(t.tab)
		})
	}
}

// declareHeading is the first bar: where the table is, and what can be shown of it.
func (t *tablePage) declareHeading() {
	tight := t.room < narrowBar
	t.tab.results.tight, t.tab.results.width = tight, t.room
	button := headingButton
	if tight {
		button = func(label string, icon gfx.Icon) ui.Box { return bareButton(label, icon, ink) }
	}
	ui.Row().FillWidth().Height(35).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(paper).Children(func() {
		ui.Row().Basis(0).Grow(1).MinWidth(0).Gap(4).Items(ui.Center).Children(func() {
			quiet := func(text string) ui.Box { return ui.Text(text).FontSize(12).Color(mutedInk) }
			connection := t.tab.at.ConnectionID
			if c := t.tab.workspace.connection(connection); c != nil {
				connection = c.Name
			}
			ui.Row().Height(20).MaxWidth(208).PadX(4).Gap(4).Items(ui.Center).Children(func() {
				ui.Icon(lucide.Database).Size(12, 12).Color(mutedInk.WithAlpha(0.7))
				if !tight {
					quiet(connection).Ellipsis()
				}
			})
			quiet("/").Color(mutedInk.WithAlpha(0.4))
			scope := t.object.Database
			if t.object.Schema != "" {
				scope = t.object.shownSchema() + "@" + scope
			}
			ui.Row().Height(20).MaxWidth(192).PadX(4).Items(ui.Center).Children(func() { quiet(scope).Ellipsis() })
			ui.Icon(lucide.ChevronRight).Size(12, 12).Color(mutedInk.WithAlpha(0.4))
			ui.Row().Height(20).MinWidth(96).PadX(8).Radius(6).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.6)).Children(func() {
				ui.Text(t.object.Name).FontSize(12).Weight(gfx.WeightMedium).Ellipsis()
			})
			if t.info != nil {
				quiet(trf("%d Columns", len(t.info.Table.Columns)))
			}
		})
		if t.info != nil {
			info := button("Table Info", lucide.TableProperties)
			if t.drawer.open {
				info.Background(accent)
			}
			if info.Clicked() {
				t.drawer.open = !t.drawer.open
			}
			if t.changesStructure() && button("Edit Structure", lucide.PencilRuler).Clicked() {
				t.openStructure()
			}
			if current := t.tab.results.current(); current != nil && current.hasRows() {
				t.tab.results.declareColumnButtons(&current.grid)
			}
		}
	})
	rule()
}

// headingButton is a button of the first bar.
func headingButton(label string, icon gfx.Icon) ui.Box {
	return ui.ButtonBase(tr(label)).Height(20).Shrink(0).PadX(7).Gap(4).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Children(func() {
		ui.Icon(icon).Size(14, 14).Color(ink)
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
	})
}

// narrowBar is the width under which the buttons have only their icons.
const narrowBar = 860

// takesConditions reports whether the rows to read can be chosen with a condition.
func (t *tablePage) takesConditions() bool {
	databaseType := t.tab.databaseType()
	return databaseType != "victoriametrics" && databaseType != "nebula"
}

// declareConditions is the second bar: which rows are read, and what can be done with
// them.
func (t *tablePage) declareConditions() {
	pane := &t.tab.results
	current := pane.current()
	commands := func() {
		ui.Row().FillHeight().Shrink(0).PadX(4).Gap(4).Items(ui.Center).Children(func() {
			if current != nil {
				current.grid.declareConditions()
				t.key.declare(t)
				pane.declareActions(current)
			} else if pane.actionButton("Refresh", lucide.RefreshCcw, faint(ink, !pane.loading)).Disabled(pane.loading).Clicked() {
				pane.refresh()
			}
		})
	}
	below := t.room < 500 // beside the conditions the commands would leave them no room
	bar := func() ui.Box {
		return ui.Row().FillWidth().Height(31).Shrink(0).Items(ui.Center).Clip().Background(barFill)
	}
	bar().DrawOver(t.measure).Children(func() {
		if current != nil && current.grid.filtersRows() {
			ui.Row().FillHeight().Shrink(0).PadX(8).Items(ui.Center).Children(func() { declareRowFilter(&current.grid.set) })
			ui.Row().Width(1).Shrink(0).FillHeight().Background(hairline)
		}
		ui.Row().Basis(0).Grow(1).FillHeight().Children(func() {
			if !t.takesConditions() {
				return
			}
			ui.Row().Width(t.split.Pos).Shrink(0).FillHeight().Clip().Children(t.where.declare)
			ui.SplitterBase(&t.split).Mins(90, 90).Label(tr("Resize WHERE and ORDER BY")).SplitterThickness(8).Draw(drawConditionSplitter)
			ui.Row().Basis(0).Grow(1).FillHeight().Clip().Children(t.order.declare)
		})
		if t.takesConditions() {
			ui.Row().Width(1).Shrink(0).FillHeight().Background(hairline)
			t.declareQueryButtons()
		}
		if !below {
			ui.Row().Width(1).Shrink(0).FillHeight().Background(hairline)
			commands()
		}
	})
	if below {
		rule()
		bar().Children(commands)
	}
	rule()
	t.fill.declare(t)
}

// measure keeps how wide the bar is for the next paint.
func (t *tablePage) measure(d *ui.DrawContext) {
	before := t.room
	if t.room = d.Rect.Width; before != t.room {
		ui.Canvas().RequestFrame()
	}
}

func drawConditionSplitter(d *ui.DrawContext) {
	r, line := d.Rect, hairline
	fill := muted.WithAlpha(muted.Alpha * 0.15)
	if d.State.Hovered || d.State.Pressed {
		fill, line = primaryInk.WithAlpha(0.1), primaryInk.WithAlpha(0.6)
	}
	d.Canvas.Fill(r, fill)
	d.Canvas.Fill(gfx.Rect{X: r.X, Y: r.Y, Width: 1, Height: r.Height}, hairline)
	d.Canvas.Fill(gfx.Rect{X: r.X + r.Width - 1, Y: r.Y, Width: 1, Height: r.Height}, hairline)
	d.Canvas.Fill(gfx.Rect{X: r.X + 3.5, Y: r.Y + (r.Height-20)/2, Width: 1, Height: 20}, line)
}
