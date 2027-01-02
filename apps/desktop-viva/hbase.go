package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const (
	hbaseStore         = "hbase"
	hbaseKind  tabKind = "hbase"
)

// hbasePage is a tab on a table of HBase, as HBaseBrowser.vue: the rows whose keys begin
// with a text, or the one with a key. They are the result of a tab of its own, which is not
// among those of the window.
type hbasePage struct {
	serverPage
	table string
	rows  *queryTab

	exact bool
	key   string
	shown *hbaseRows

	schema   *hbaseSchema
	learning bool
	details  bool // the schema is on screen
	row      hbaseRowForm
}

type hbaseRows struct {
	Columns      []string  `json:"columns"`
	Types        []string  `json:"types"`
	Rows         [][]value `json:"rows"`
	Keys         []string  `json:"keys"`
	Truncated    bool      `json:"truncated"`
	Milliseconds int64     `json:"milliseconds"`
}

type hbaseSchema struct {
	Families []struct {
		Name       string            `json:"name"`
		Properties map[string]string `json:"properties"`
	} `json:"columnFamilies"`
}

var hbaseLimits = []int{50, 100, 200, 500}

// hbaseLimit is how many rows are read at most.
func hbaseLimit() int {
	if slices.Contains(hbaseLimits, prefs.HBaseRows) {
		return prefs.HBaseRows
	}
	return 100
}

// openHBase shows a table, in another tab when another is set.
func (w *workspace) openHBase(at target, table string, another bool) {
	for _, tab := range w.tabs {
		if page, ok := tab.(*hbasePage); ok && !another && page.at == at && page.table == table {
			w.activate(page)
			return
		}
	}
	w.insertTab(len(w.tabs), w.newHBasePage(at, table))
}

func (w *workspace) newHBasePage(at target, table string) *hbasePage {
	p := &hbasePage{serverPage: w.serverPage(at), table: table}
	p.rows = newQueryTab(w, p.id, table, at)
	p.rows.asker, p.rows.output = p, true
	p.rows.results.init(p.rows)
	return p
}

func (*hbasePage) kind() tabKind               { return hbaseKind }
func (*hbasePage) icon() (gfx.Icon, gfx.Color) { return lucide.Table, green400 }
func (p *hbasePage) baseTitle() string         { return cmp.Or(p.title, p.table) }
func (p *hbasePage) closed()                   { p.rows.closed() }
func (p *hbasePage) facts() [][2]string {
	return append(p.serverPage.facts()[:2], [2]string{"Table:", p.table})
}

// hbaseName is a table with its namespace, where that is not the usual one.
func hbaseName(at target, table string) string {
	if at.Database == "" || at.Database == "default" {
		return table
	}
	return at.Database + ":" + table
}

type hbaseState struct {
	Table string `json:"table"`
	Mode  string `json:"lookupMode"`
	Key   string `json:"rowKeyInput"`
}

func (p *hbasePage) snapshot() savedTab {
	mode := "prefix"
	if p.exact {
		mode = "exact"
	}
	state, _ := json.Marshal(hbaseState{p.table, mode, p.key})
	return savedTab{State: state, SQL: p.table}
}

func (w *workspace) reopenHBase(saved savedTab) tabPage {
	var state hbaseState
	_ = json.Unmarshal(saved.State, &state) // the first rows are as good
	p := w.newHBasePage(saved.place(), firstText(state.Table, saved.SQL))
	p.title, p.exact, p.key = saved.Title, state.Mode == "exact", state.Key
	return p
}

// hbaseTable names a table in a request.
type hbaseTable struct {
	target
	Name string `json:"name"`
}

func (p *hbasePage) refresh() { p.read(nil) }

// read reads the rows and calls then.
func (p *hbasePage) read(then func()) {
	pane := &p.rows.results
	if pane.loading {
		return
	}
	p.asked = true
	w, request := p.workspace, struct {
		hbaseTable
		Key   string `json:"key"`
		Exact bool   `json:"exact"`
		Limit int    `json:"limit"`
	}{hbaseTable{p.at, p.table}, p.key, p.exact, hbaseLimit()}
	pane.load(func() func() {
		rows := new(hbaseRows)
		err := w.core.call("hbase.rows", request, rows)
		return func() {
			w.noteOpenConnections()
			if then != nil {
				defer then()
			}
			if err != nil {
				pane.report("Query Error", err)
				return
			}
			p.show(rows)
		}
	})
}

func (p *hbasePage) show(rows *hbaseRows) {
	pane := &p.rows.results
	set := queryResult{Columns: rows.Columns, ColumnTypes: rows.Types, Rows: rows.Rows, ExecutionMS: -1, unsorted: true} // the web client does not tell the time
	pane.problem.message = ""
	p.shown = rows
	if result := pane.current(); result != nil && slices.Equal(result.result.Columns, set.Columns) {
		pane.settle() // what was done with the columns stays
		result.result, result.grid.unsaved = set, false
		result.grid.replace(set)
	} else {
		run := statementRun{result: set, ran: true}
		pane.show(p.at, "", queryPageReply{statementRun: run, Statements: []statementRun{run}})
		pane.view = tableData
	}
	result := pane.current()
	result.counted, result.total, result.estimate = !rows.Truncated, len(rows.Rows), 0
	if rows.Truncated {
		result.estimate = len(rows.Rows) // at least, which nothing counts
	}
	source := documentSource(objectRequest{target: p.at, Name: p.table}, &set, nil)
	source.Addressed = true // the keys of the rows are not only in the cells
	source.Table.Columns[0].fixed = true
	pane.describe(source, nil)
	result.grid.set.full = true // the key of a row cannot be typed in a cell
}

// again and changes let the grid write its drafts; see changingAsker.
func (p *hbasePage) again(then func()) { p.read(then) }

type hbaseRow struct {
	Key   string   `json:"key"`
	Label string   `json:"label"`
	Cells [][2]any `json:"cells,omitempty"`
}

func (p *hbasePage) changes(result *statementResult) mongoSave {
	plain := result.grid.set.changes()
	named := func(row int) hbaseRow { return hbaseRow{Key: p.shown.Keys[row], Label: p.shown.Rows[row][0].text} }
	changes := struct {
		Puts    []hbaseRow `json:"puts"`
		Deletes []hbaseRow `json:"deletes"`
	}{[]hbaseRow{}, []hbaseRow{}}
	for _, row := range plain.Dirty {
		put := named(row.row)
		for _, cell := range row.cells {
			var text any // or none
			if v := cell[1].(value); v.kind != nullValue {
				text = v.text
			}
			put.Cells = append(put.Cells, [2]any{plain.Columns[cell[0].(int)], text})
		}
		changes.Puts = append(changes.Puts, put)
	}
	for _, row := range plain.Deleted {
		changes.Deletes = append(changes.Deletes, named(row))
	}
	return mongoSave{target: p.at, Name: p.table, Changes: changes}
}

func (*hbasePage) method(name string) string { return "hbase." + name }

// learn has the schema of the table, and hands it on.
func (p *hbasePage) learn(then func()) {
	if p.schema != nil {
		then()
		return
	}
	if p.learning {
		return
	}
	p.learning = true
	w, request := p.workspace, hbaseTable{p.at, p.table}
	w.background.run(func() func() {
		schema := new(hbaseSchema)
		err := w.core.call("hbase.schema", request, schema)
		return func() {
			if p.learning = false; err != nil {
				p.rows.results.report("Query Error", err)
				return
			}
			p.schema = schema
			then()
		}
	})
}

func (p *hbasePage) declare() {
	if !p.asked {
		p.read(nil)
	}
	pane := &p.rows.results
	ui.Key("hbase")
	ui.Column().Fill().PadBottom(3).Background(paper).Children(func() {
		p.declareBar()
		ui.Row().FillWidth().Height(28).Shrink(0).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
			count, took := 0, int64(0)
			if p.shown != nil {
				count, took = len(p.shown.Rows), p.shown.Milliseconds
			}
			ui.Text(trf("%d rows loaded", count)).FontSize(11).Color(mutedInk)
			ui.Text(formatDuration(took)).FontSize(11).Color(mutedInk)
			if p.shown != nil && p.shown.Truncated {
				ui.Text(tr("More rows are available")).FontSize(11).Color(amberStrong)
			}
		})
		pane.declareProblem()
		p.declareActions()
		pane.declareAnswer()
	})
	p.declareSchema()
	p.row.declare(p)
}

// declareActions are the commands for the rows.
func (p *hbasePage) declareActions() {
	pane := &p.rows.results
	current := pane.current()
	if !pane.showsGrid(current) || !current.grid.set.editable {
		return
	}
	pane.compact = ui.PageBounds().Width < 1100
	ui.Row().FillWidth().Height(32).Shrink(0).PadX(8).Gap(4).Items(ui.Center).Background(barFill).Children(func() {
		declareRowFilter(&current.grid.set)
		ui.Spacer()
		pane.declareActions(current)
	})
	rule()
}

func (p *hbasePage) declareBar() {
	w, busy := p.workspace, p.rows.results.loading
	writes := !w.readOnlyNow(p.at.ConnectionID)
	read := false
	ui.Flow().FillWidth().Shrink(0).MinHeight(40).PadX(8).PadY(6).Gap(8).LineGap(6).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().Gap(6).Items(ui.Center).PadRight(4).Children(func() {
			ui.Icon(lucide.DatabaseZap).Size(16, 16).Color(primaryInk)
			ui.Text(hbaseName(p.at, p.table)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		})
		strip(func() {
			for _, mode := range []struct {
				exact bool
				label string
				icon  *gfx.Icon
			}{{false, "Prefix", &lucide.ListFilter}, {true, "Exact", &lucide.ScanSearch}} {
				ui.Key(mode.label)
				button := stripButton(mode.label, p.exact == mode.exact, func(tint gfx.Color) {
					ui.Icon(*mode.icon).Size(14, 14).Color(tint)
					ui.Text(tr(mode.label)).FontSize(12).Color(tint)
				})
				if button.PadX(8).Gap(4).Clicked() {
					p.exact = mode.exact
				}
			}
		})
		hint := "Row key prefix"
		if p.exact {
			hint = "Row key"
		}
		read = ui.TextField(&p.key, tr(hint), tr(hint)).Size(320, 28).FontSize(12).Submitted()
		if !p.exact {
			limit := hbaseLimit()
			ui.Select(&limit, hbaseLimits, func(n int) string { return fmt.Sprintf("%d %s", n, tr("rows")) }).Label(tr("rows")).Width(96).Height(28).FontSize(12)
			if limit != hbaseLimit() {
				w.keepPreferences(func(p *preferences) { p.HBaseRows = limit })
			}
		}
		// Those of the web client are narrower than the buttons of other toolbars.
		if enabled(workButton("Refresh", outlineButton, &lucide.RefreshCw), !busy).PadX(8).Gap(6).Clicked() {
			read = true
		}
		if saidButton(trIn("hbase.schema", "Schema"), outlineButton, &lucide.Braces).PadX(8).Gap(6).Clicked() {
			p.details = true
			p.learn(func() {})
		}
		if !writes {
			return
		}
		if enabled(workButton("Write row", outlineButton, &lucide.Plus), !p.learning).PadX(8).Gap(6).Clicked() {
			ui.After(func() { p.learn(func() { p.row.start(p) }) })
		}
		if workButton("Create table", outlineButton, &lucide.TableProperties).PadX(8).Gap(6).Clicked() {
			w.hbase.ask(p.at)
		}
		if pane := &p.rows.results; pane.showsGrid(pane.current()) {
			find := meiliIcon("Go to column", lucide.Columns3, 28, ink)
			if pane.columns.finding {
				find.Background(accent)
			}
			if find.Clicked() {
				pane.columns.finding = !pane.columns.finding
				pane.columns.find.SetText("")
			}
		}
		if meiliIcon("Delete table", lucide.Trash2, 28, danger).Clicked() {
			ui.After(func() { w.dropHBase(p.at, p.table) })
		}
	})
	if read {
		ui.After(func() {
			if p.rows.results.pending() == 0 { // which reading would take away
				p.read(nil)
			}
		})
	}
}

func (p *hbasePage) declareSchema() {
	if !p.details {
		return
	}
	dismissed, closed := dialog{title: trf("Schema: %s", hbaseName(p.at, p.table)), width: 672}.declare(func() {
		// With the title it takes at most four fifths of the window, as in the web client.
		scroll := ui.Scroll().FillWidth().MaxHeight(0.8*ui.PageBounds().Height - 57)
		list := func() {
			if p.schema == nil {
				if p.learning {
					meiliLoading()
				}
				return
			}
			for i, family := range p.schema.Families {
				ui.Key(family.Name)
				part := ui.Column().FillWidth().Gap(4)
				if i < len(p.schema.Families)-1 {
					part = part.PadBottom(12).DrawOver(drawLowerEdge)
				}
				part.Children(func() {
					ui.Text(family.Name).FontSize(12).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
					for _, name := range slices.Sorted(maps.Keys(family.Properties)) {
						ui.Key(name)
						ui.Row().FillWidth().Gap(16).Children(func() {
							ui.Text(name).FontSize(11).LineHeight(16).Mono().Color(mutedInk).Width(220).Shrink(0)
							ui.Wrap(family.Properties[name]).FontSize(11).LineHeight(16).Mono().Color(ink).OverflowWrap(ui.OverflowWrapAnywhere).Basis(0).Grow(1)
						})
					}
				})
			}
		}
		scroll.Children(func() { ui.Column().FillWidth().PadBottom(16).Gap(12).Children(list) })
	}, nil)
	if dismissed || closed {
		p.details = false
	}
}

// hbaseRowForm writes a row as JSON.
type hbaseRowForm struct {
	open, busy bool
	text       ui.Field
	failure    string
}

func (f *hbaseRowForm) start(p *hbasePage) {
	if len(p.schema.Families) == 0 {
		p.rows.results.report("Query Error", fmt.Errorf("%s", tr("This HBase table has no column families")))
		return
	}
	*f = hbaseRowForm{open: true}
	f.text.SetText(fmt.Sprintf("{\n  \"rowKey\": \"\",\n  \"cells\": {\n    %s: \"value\"\n  }\n}", quoted(p.schema.Families[0].Name+":qualifier")))
}

func (f *hbaseRowForm) write(p *hbasePage) {
	w, text := p.workspace, f.text.Text()
	f.failure = ""
	w.guardMongo(p.at, "HBase", "PUT "+hbaseName(p.at, p.table)+"\n"+text, func() {
		f.busy = true
		w.background.run(func() func() {
			err := w.core.call("hbase.write", struct {
				hbaseTable
				Text string `json:"text"`
			}{hbaseTable{p.at, p.table}, text}, new(any))
			return func() {
				if f.busy = false; err != nil {
					f.failure = err.Error()
					return
				}
				f.open = false
				w.toast("HBase row saved")
				p.read(nil)
			}
		})
	})
}

func (f *hbaseRowForm) declare(p *hbasePage) {
	if !f.open {
		return
	}
	cancel, save := false, false
	dismissed, closed := dialog{title: tr("Write row"), width: 576, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			if f.failure != "" {
				meiliFailure(f.failure)
			}
			ui.TextArea(&f.text, tr("Write row"), "").FillWidth().Height(256).MinHeight(1).Pad(12).Radius(6).Border(1, hairline).FontSize(12).LineHeight(16).Mono().ReadOnly(f.busy).
				Focused(ui.Look{}.Ring(1, ring)) // however the keyboard got there, as focus: of the web client
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Disabled(f.busy).Clicked()
		save = enabled(textButton("Save", primaryButton, nil), !f.busy).Clicked()
	})
	if save {
		ui.After(func() { f.write(p) })
	}
	if (cancel || dismissed || closed) && !f.busy {
		f.open = false
	}
}

// hbaseTableForm makes a table.
type hbaseTableForm struct {
	open, busy     bool
	at             target
	name, families string
	failure        string
}

func (f *hbaseTableForm) ask(at target) { *f = hbaseTableForm{open: true, at: at} }

// columnFamilies are the names that were typed.
func (f *hbaseTableForm) columnFamilies() []string {
	var families []string
	for name := range strings.SplitSeq(f.families, ",") {
		if name = strings.TrimSpace(name); name != "" {
			families = append(families, name)
		}
	}
	return families
}

func (f *hbaseTableForm) create(w *workspace) {
	at, name, families := f.at, strings.TrimSpace(f.name), f.columnFamilies()
	f.failure = ""
	w.guardMongo(at, "HBase", fmt.Sprintf("CREATE %s (%s)", hbaseName(at, name), strings.Join(families, ", ")), func() {
		f.busy = true
		w.background.run(func() func() {
			err := w.core.call("hbase.create", struct {
				hbaseTable
				Families []string `json:"families"`
			}{hbaseTable{at, name}, families}, new(any))
			return func() {
				if f.busy = false; err != nil {
					f.failure = err.Error()
					return
				}
				f.open = false
				w.toast(trf("HBase table %s created", name))
				w.tablesChanged(at)
				w.openHBase(at, name, false)
			}
		})
	})
}

func (f *hbaseTableForm) declare(w *workspace) {
	if !f.open {
		return
	}
	ready := !f.busy && strings.TrimSpace(f.name) != "" && len(f.columnFamilies()) > 0
	cancel, agreed := false, false
	dismissed, closed := dialog{title: trf("Create table in %s", f.at.Database), width: 448, fills: true}.declare(func() {
		ui.Column().FillWidth().PadY(12).Gap(12).Children(func() {
			if f.failure != "" {
				meiliFailure(f.failure)
			}
			ui.TextField(&f.name, tr("Table name"), tr("Table name")).FillWidth().Disabled(f.busy)
			const families = "Column families, comma-separated"
			agreed = ui.TextField(&f.families, tr(families), tr(families)).FillWidth().Disabled(f.busy).Submitted()
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Disabled(f.busy).Clicked()
		agreed = enabled(textButton("Create", primaryButton, nil), ready).Clicked() || agreed
	})
	if agreed && ready {
		ui.After(func() { f.create(w) })
	}
	if (cancel || dismissed || closed) && !f.busy {
		f.open = false
	}
}

func (w *workspace) dropHBase(at target, table string) {
	name := hbaseName(at, table)
	w.mongo.question.ask(mongoQuestion{title: "Delete table", message: trf("Delete HBase table %s? All rows will be permanently removed.", name), action: "Delete", agreed: func() {
		w.guardMongo(at, "HBase", "DELETE "+name, func() {
			w.background.run(func() func() {
				err := w.core.call("hbase.drop", hbaseTable{at, table}, new(any))
				return func() {
					if err != nil {
						w.reportOperation(err)
						return
					}
					w.toast(trf("HBase table %s deleted", name))
					w.closeTabs(slices.DeleteFunc(slices.Clone(w.tabs), func(tab tabPage) bool {
						page, ok := tab.(*hbasePage)
						return !ok || page.at != at || page.table != table
					}))
					w.tablesChanged(at)
				}
			})
		})
	}})
}

// declareHBaseMenu is the menu of a namespace, of its tables and of one of them, and reports
// whether the node is one.
func (s *sidebar) declareHBaseMenu(row ui.Box, n *treeNode) bool {
	if s.workspace.databaseType(n.at) != hbaseStore || n.kind != databaseNode && n.kind != groupNode && n.kind != objectNode {
		return false
	}
	w := s.workspace
	writes := !w.readOnlyNow(n.at.ConnectionID)
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		if s.selected != n {
			s.selected = n
			ui.Canvas().RequestFrame()
		}
		menu.RowHeight(24)
		menu.FontSize(13)
		item := func(name string, icon gfx.Icon, act func()) ui.MenuItem {
			item := menu.Item(tr(name)).Icon(icon)
			if item.Clicked() {
				ui.After(act)
			}
			return item
		}
		if n.kind == objectNode {
			s.pinItem(menu, n)
			menu.Separator()
		}
		if n.kind != objectNode && writes {
			item("Create table", lucide.Plus, func() { w.hbase.ask(n.at) })
			menu.Separator()
		}
		item("Copy Name", lucide.Copy, func() { _ = app.SetClipboardText(n.copyName()) }).Keys(ui.Primary, "c")
		if n.kind != objectNode {
			item("Refresh", lucide.RefreshCw, func() { s.refresh(n) }).Keys(0, "f5")
			return
		}
		s.moveItem(menu, n)
		item("View Data", lucide.TableProperties, func() { s.openData(n, false) })
		item("View in New Tab", lucide.PanelTop, func() { s.openData(n, true) })
		item("Refresh", lucide.RefreshCw, func() { s.refresh(n) }).Keys(0, "f5")
		if writes {
			item("Delete table", lucide.Trash2, func() { w.dropHBase(n.at, n.object.Name) }).Keys(0, "delete").Destructive()
		}
	})
	return true
}
