package main

import (
	"cmp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// databasesPage lists the databases of a connection. What it shows and how it behaves
// follows DatabaseBrowser.vue.
type databasesPage struct {
	serverPage

	rows, shown []browserDatabase
	stale       bool
	loaded      bool
	loading     bool
	failure     string
	loads       int // tells the reply of the last load from one it replaced

	search     ui.Field
	searching  bool
	query      string // what shown was made for
	sort       objectColumn
	descending bool
	table      browserTable
	cards      cardGrid
	columns    columnChoice

	sortOpen, copyOpen, columnsOpen bool
}

// openDatabases shows the databases of a connection.
func (w *workspace) openDatabases(connectionID string) {
	at := target{ConnectionID: connectionID}
	showPage(w, at, func() *databasesPage { return newDatabasesPage(w, at) })
}

func newDatabasesPage(w *workspace, at target) *databasesPage {
	page := &databasesPage{serverPage: w.serverPage(at), sort: objectNameColumn, columns: w.columnChoice(at.ConnectionID)}
	page.table.list.Label = func(i int) string { return page.shown[i].Name }
	page.table.list.NoTypeahead = true
	return page
}

func (p *databasesPage) icon() (gfx.Icon, gfx.Color) { return lucide.Database, amber500 }

// load lists the names first. Sizes and comments can take the server longer.
func (p *databasesPage) load() {
	p.asked = true
	p.loads++
	p.loading, p.failure = true, ""
	load, w := p.loads, p.workspace
	read := func(details bool, then func()) {
		w.background.run(func() func() {
			databases, err := w.core.browserDatabases(p.at.ConnectionID, details)
			return func() {
				switch {
				case p.loads != load:
				case err == nil:
					p.rows, p.stale = databases, true
					then()
				case !details:
					p.loading, p.loaded, p.failure = false, true, err.Error()
				}
			}
		})
	}
	read(false, func() {
		p.loading, p.loaded = false, true
		w.noteOpenConnections()
		read(true, func() {})
	})
}

func (d *browserDatabase) text(column objectColumn) string {
	switch column {
	case objectNameColumn:
		return d.Name
	case sizeColumn:
		return formatSize(d.Bytes)
	case createdColumn:
		return shortTime(d.CreatedAt)
	case updatedColumn:
		return shortTime(d.UpdatedAt)
	case charsetColumn:
		return d.Charset
	case collationColumn:
		return d.Collation
	}
	return d.Comment
}

func (p *databasesPage) follow() {
	query := p.search.Text()
	if !p.stale && query == p.query {
		return
	}
	p.stale, p.query = false, query
	query = strings.ToLower(strings.TrimSpace(query))
	p.shown = slices.DeleteFunc(slices.Clone(p.rows), func(d browserDatabase) bool {
		return !strings.Contains(strings.ToLower(d.Name), query) && !strings.Contains(strings.ToLower(d.Comment), query)
	})
	size := func(d *browserDatabase) int64 {
		if d.Bytes == nil {
			return -1
		}
		return *d.Bytes
	}
	slices.SortStableFunc(p.shown, func(a, b browserDatabase) int { // the core sorts by name
		order := 0
		switch p.sort {
		case objectNameColumn:
			order = compareNatural(a.Name, b.Name)
		case sizeColumn:
			order = cmp.Compare(size(&a), size(&b))
		default:
			order = compareNatural(a.text(p.sort), b.text(p.sort))
		}
		if p.descending {
			return -order
		}
		return order
	})
}

func (p *databasesPage) useSort(column objectColumn) {
	if p.sort == column {
		p.descending = !p.descending
	} else {
		p.sort, p.descending = column, column.startsDescending()
	}
	p.stale = true
	p.table.list.ScrollTo(0, ui.ListStart)
}

func (p *databasesPage) allHeadings() []browserHeading {
	headings := []browserHeading{{objectNameColumn, "Name", ""}}
	for _, heading := range []browserHeading{
		{sizeColumn, "Size", ""}, {createdColumn, "Created", ""}, {updatedColumn, "Updated", ""},
		{charsetColumn, trIn("databaseBrowser.defaultCharset", "Charset"), ""}, {collationColumn, trIn("databaseBrowser.defaultCollation", "Collation"), ""}, {commentColumn, "Comment", ""},
	} {
		if slices.ContainsFunc(p.rows, func(d browserDatabase) bool { return d.text(heading.column) != "" }) {
			headings = append(headings, heading)
		}
	}
	return p.columns.arrange(headings)
}

func (p *databasesPage) headings() []browserHeading {
	return slices.DeleteFunc(p.allHeadings(), func(heading browserHeading) bool { return !p.columns.shows(heading.column) })
}

func (p *databasesPage) declare() {
	if !p.asked {
		p.load()
	}
	p.follow()
	ui.Key("databases")
	page := ui.Column().Fill().Background(paper)
	if ui.Shortcut(0, "f5") {
		p.load()
	}
	page.Children(func() {
		p.declareToolbar()
		switch {
		case !p.loaded:
			declareNotice(tr("Loading..."), mutedInk, true)
		case p.failure != "":
			declareNotice(trf("Could not load databases: %s", p.failure), danger, false)
		case len(p.shown) == 0:
			declareNotice(tr("No databases found"), mutedInk, false)
		case prefs.ObjectView != listView:
			p.declareCards()
		default:
			p.declareRows()
		}
	})
}

func (p *databasesPage) declareToolbar() {
	w := p.workspace
	name := p.at.ConnectionID
	if connection := w.connection(name); connection != nil {
		name = connection.Name
	}
	browserToolbar(func() {
		browserChip(name, false)
		browserSearch(&p.search, "Search databases...", &p.searching)
		declareSortStrip(p.headings(), &p.sortOpen, p.sort, p.descending, p.useSort)
		declareViewStrip(w)
		copyButtons("Copy names", &p.copyOpen, len(p.shown) > 0, p.copyNames, func(menu *ui.MenuItems) {
			if menu.Item(tr("Copy names")).Icon(lucide.Copy).Clicked() {
				p.copyNames()
			}
			if menu.Item(tr("Copy current list as table")).Icon(lucide.Clipboard).Clicked() {
				p.copyTable()
			}
		})
		refresh := browserButton("Refresh Data", lucide.RefreshCw, ink)
		if p.loading {
			refresh.Opacity(0.5)
		}
		if refresh.Clicked() {
			p.load()
		}
	})
}

func (p *databasesPage) copyNames() {
	names := make([]string, len(p.shown))
	for i, database := range p.shown {
		names[i] = database.Name
	}
	p.workspace.copyAs(strings.Join(names, "\n"), trf("Copied %d names", len(names)))
}

func (p *databasesPage) copyTable() {
	headings := p.headings()
	titles := make([]string, len(headings))
	for i, heading := range headings {
		titles[i] = heading.title
	}
	text := spreadsheetText(titles, len(p.shown), func(row, column int) string { return p.shown[row].text(headings[column].column) })
	p.workspace.copyAs(text, trf("Copied %d rows as a table", len(p.shown)))
}

func (p *databasesPage) declareRows() {
	p.table.columns = p.headings()
	ui.Stack().FillWidth().Shrink(0).Children(func() {
		if clicked := p.table.declareHeader(p.sort, p.descending, nil); clicked != "" {
			ui.After(func() { p.useSort(clicked) })
		}
		button := ui.ButtonBase(tr("Configure columns")).Absolute().Top(2).Right(4).Size(24, 24).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Tooltip(tr("Configure columns"))
		button.Children(func() { ui.Icon(lucide.Settings2).Size(14, 14).Color(mutedInk) })
		if button.Clicked() {
			p.columnsOpen = !p.columnsOpen
		}
		p.columns.declare(p.workspace, button, &p.columnsOpen, p.allHeadings())
	})
	list := &p.table.list
	ui.List(list, len(p.shown), func(listed ui.ListRow) {
		database := &p.shown[listed.Index]
		element := listed.Element.FillWidth().Height(browserRowHeight).PadX(browserPad).Gap(browserPad).Items(ui.Center).
			Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.5))).DrawOver(drawLowerEdge)
		if listed.Focused() {
			element.Background(accent.WithAlpha(accent.Alpha * 0.5))
		}
		element.Children(func() {
			p.table.declareCells(func() {
				ui.Icon(lucide.Database).Size(14, 14).Shrink(0).Color(databaseInk)
				ui.Text(database.Name).FontSize(13).Weight(gfx.WeightMedium).Color(mutedInk).MarginLeft(8).MarginBottom(1).Ellipsis()
			}, func(column objectColumn) string { return cmp.Or(database.text(column), "-") })
		})
		p.declareMenu(element, database.Name)
	}).Label(tr("Databases")).FillWidth().Basis(0).Grow(1)
	if i, ok := list.Submitted(); ok {
		name := p.shown[i].Name
		ui.After(func() { p.open(name) })
	}
}

var databaseInk gfx.Color // emerald-600, and 400 in the dark

var _ = themed(func(pick shades) { databaseInk = pick(gfx.RGB(0, 153, 102), gfx.RGB(0, 212, 146)) })

// placeOf is where a name of the list leads: a schema where the server has no databases.
func (p *databasesPage) placeOf(name string) target {
	at := p.at
	at.Database = name
	if p.workspace.sidebar.contents.profiles[at.ConnectionID].RootSchemas {
		at.Schema = name
	}
	return at
}

// open shows the objects of a database and gives their search the keyboard.
func (p *databasesPage) open(name string) {
	p.workspace.openObjects(p.placeOf(name), "").searching = true
}

func (p *databasesPage) declareMenu(element ui.Box, name string) {
	ui.ContextMenu(element, func(menu *ui.MenuItems) {
		menu.RowHeight(24)
		menu.FontSize(13)
		if menu.Item(tr("Browse Objects")).Icon(lucide.TableProperties).Clicked() {
			ui.After(func() { p.open(name) })
		}
		if menu.Item(tr("New Query")).Icon(lucide.FilePlus2).Clicked() {
			ui.After(func() { p.workspace.openQuery("", p.placeOf(name), "") })
		}
		if menu.Item(tr("Refresh")).Icon(lucide.RefreshCw).Keys(0, "f5").Clicked() {
			p.load()
		}
		menu.Separator()
		if menu.Item(tr("Copy Name")).Icon(lucide.Copy).Clicked() {
			p.workspace.copyText(name)
		}
	})
}
