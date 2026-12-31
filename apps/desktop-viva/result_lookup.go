package main

import (
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"
)

// cellLookup finds a value of a table in another table of its database, for the many
// databases whose tables refer to each other without foreign keys.
type cellLookup struct {
	open   bool
	at     target
	name   string // of the column the value is in
	value  value
	search ui.Field

	tables  []string // of the database, or nil while they are read
	more    int      // how many of them are listed
	table   string
	columns []columnDetails
	loaded  bool // the columns are those of the table
	column  string
	asked   int // counts what was asked for, so that an answer that comes late is dropped
	busy    bool
	err     string
	preview *resultPane // the first rows with the value
}

const lookupTables, lookupRows = 40, 10

// looksUp reports whether a cell has a value to look up.
func (view *resultGrid) looksUp(cell datagrid.Cell) bool {
	set, table := &view.set, view.pane.tab.table
	if view.databaseType != "mysql" || table == nil || table.info == nil || view.pane.loading || view.set.source == nil {
		return false
	}
	place := set.column(cell.Column)
	kind := typeKindOf(set.typeOf(place))
	format := view.savedFormat(place)
	return set.added(cell.Row) == nil && !set.deleted(cell.Row) && !set.shortened(cell) && kind != binaryType && kind != spatialType &&
		(format == nil || format.Kind != maskFormat)
}

func (l *cellLookup) begin(view *resultGrid, place int, v value) {
	*l = cellLookup{open: true, at: view.pane.tab.table.at(), name: view.set.result.Columns[place], value: v, more: lookupTables, asked: l.asked}
	if l.at.Database == "" {
		l.at.Database = view.set.source.Database
	}
	w := view.pane.tab.workspace
	at := l.at
	l.ask(w, func() (func(), error) {
		objects, err := w.core.objects(at)
		tables := []string{}
		for _, object := range objects {
			if object.Kind == "table" {
				tables = append(tables, object.Name)
			}
		}
		return func() { l.tables = tables }, err
	})
}

// ask runs work beside the window and takes what it found, unless something else was asked
// for in the meantime.
func (l *cellLookup) ask(w *workspace, work func() (func(), error)) {
	l.asked++
	asked := l.asked
	l.err = ""
	w.background.run(func() func() {
		found, err := work()
		return func() {
			if !l.open || l.asked != asked {
				return
			}
			if l.busy = false; err != nil {
				l.err = err.Error()
				return
			}
			found()
		}
	})
}

func (l *cellLookup) choose(w *workspace, table string) {
	at := l.at
	l.table, l.columns, l.loaded, l.column, l.preview = table, nil, false, "", nil
	l.ask(w, func() (func(), error) {
		read, err := w.core.columns(at, table)
		return func() {
			l.columns = slices.DeleteFunc(read.Columns, func(column columnDetails) bool {
				kind := typeKindOf(column.DataType)
				return kind == binaryType || kind == spatialType
			})
			l.loaded = true
		}, err
	})
}

// matches reports whether the value can be in a column: MySQL takes any other text for the
// number 0.
func (l *cellLookup) matches(column columnDetails) bool {
	return !isNumeric(column.DataType) || l.value.kind != textValue || numberText.MatchString(strings.TrimSpace(l.value.text))
}

// find opens the rows with the value in a tab of their own, or shows the first of them here.
func (l *cellLookup) find(p *resultPane, here bool) {
	w := p.tab.workspace
	at := l.at
	table, name := objectRequest{target: at, Name: l.table, Kind: tableKind}, l.column
	condition := valueCondition{Column: name, Mode: "equals", Value: l.value}
	for _, column := range l.columns {
		if column.Name == name {
			condition.DataType = column.DataType
			if l.value.kind == boolValue && !isNumeric(column.DataType) || l.value.kind == numberValue && !isNumeric(column.DataType) {
				condition.Value.kind = textValue
			}
		}
	}
	if l.value.kind == nullValue {
		condition.Mode = "is-null"
	}
	l.busy, l.preview = true, nil
	l.ask(w, func() (func(), error) {
		var made *string
		err := w.core.call("query.condition", struct {
			target
			valueCondition
		}{at, condition}, &made)
		if err == nil && made == nil {
			err = errors.New("No valid filter condition yet")
		}
		if err != nil {
			return nil, err
		}
		where := *made
		if !here {
			return func() {
				l.open = false
				w.openTable(table, where)
			}, nil
		}
		info, err := w.core.openTable(table, nil) // the preview is not edited
		if err != nil {
			return nil, err
		}
		rows, err := w.core.tableRows(at, info.Table, tableQuery{Where: where}, resultPage{Size: lookupRows})
		return func() {
			// A pane of its own shows them with the formats of their columns.
			shown := &statementResult{statementRun: rows.statementRun, at: at}
			l.preview = &resultPane{tab: p.tab, size: lookupRows, results: []*statementResult{shown}}
			shown.grid.pane, shown.grid.databaseType, shown.grid.plain, shown.grid.at = l.preview, "mysql", true, at
			shown.Writes, shown.CountSQL = true, "" // nothing in it runs a statement
			shown.grid.show(rows.result)
			shown.grid.describe(info.resultSource)
			shown.grid.set.editable = false
		}, err
	})
}

func (l *cellLookup) declare(p *resultPane) {
	if !l.open {
		return
	}
	w := p.tab.workspace
	width := float32(576)
	if l.preview != nil {
		width = 768
	}
	entry := func(name, note string, chosen, enabled bool) bool {
		ui.Key(name)
		row := ui.ButtonBase(name).FillWidth().Height(28).PadX(8).Gap(8).Radius(4).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Disabled(!enabled || l.busy)
		tint := faint(ink, enabled)
		if chosen {
			tint = primaryInk
			row.Background(primaryInk.WithAlpha(0.1))
		}
		return row.Children(func() {
			ui.Text(name).FontSize(12).Color(tint).Basis(0).Grow(1).Ellipsis()
			if note != "" {
				ui.Text(note).FontSize(12).Color(faint(mutedInk, enabled)).MaxWidth(120).Ellipsis()
			}
		}).Clicked()
	}
	list := func(body func()) {
		ui.Scroll().FillWidth().Height(208).Radius(6).Border(1, hairline).Children(func() { ui.Column().FillWidth().Pad(4).Children(body) })
	}
	hint := func(text string) { ui.Text(tr(text)).FontSize(12).Color(mutedInk).Pad(8) }
	leave, elsewhere, here := false, false, false
	ui.Key("look a value up")
	dismissed, closed := dialog{title: tr("Look up this value in another table"), width: min(width, ui.PageBounds().Width-32)}.declare(func() {
		shown := l.value.String()
		if l.value.kind == textValue {
			shown = strconv.Quote(shown)
		}
		ui.Text(fmt.Sprintf("%s · %s = %s", l.at.Database, l.name, shown)).FontSize(14).FontFace(gridFace).Color(mutedInk).FillWidth().Ellipsis()
		ui.Row().FillWidth().Gap(12).MarginTop(16).Children(func() {
			ui.Column().Basis(0).Grow(1).Gap(8).Children(func() {
				before := l.search.Text()
				ui.TextField(&l.search, tr("Table"), tr("Search tables in this database...")).FillWidth().Height(32).FontSize(12)
				query := strings.ToLower(strings.TrimSpace(l.search.Text()))
				if before != l.search.Text() {
					l.more = lookupTables
				}
				list(func() {
					found := 0
					for _, name := range l.tables {
						if !strings.Contains(strings.ToLower(name), query) {
							continue
						}
						if found++; found > l.more {
							break
						}
						if entry(name, "", name == l.table, true) {
							l.choose(w, name)
						}
					}
					switch {
					case l.tables == nil && l.err == "":
						hint("Loading...")
					case found == 0:
						hint("No results")
					case found > l.more:
						if ui.Button(tr("More")).Ghost().Small().FontSize(12).FillWidth().Clicked() {
							l.more += lookupTables
						}
					}
				})
			})
			ui.Column().Basis(0).Grow(1).Gap(8).Children(func() {
				ui.Row().Height(32).Items(ui.Center).Children(func() { ui.Text(tr("Matching column")).FontSize(12).Weight(gfx.WeightMedium) })
				list(func() {
					for _, column := range l.columns {
						if entry(column.Name, column.DataType, column.Name == l.column, l.matches(column)) {
							l.column, l.preview, l.err = column.Name, nil, ""
						}
					}
					switch {
					case len(l.columns) > 0:
					case l.table == "":
						hint("Select a referenced table")
					case l.loaded || l.err != "":
						hint("No columns found")
					default:
						hint("Loading...")
					}
				})
			})
		})
		if l.err != "" {
			ui.Wrap(l.err).FontSize(12).Color(danger).FillWidth().MarginTop(12)
		}
		if l.preview != nil {
			ui.Column().FillWidth().MarginTop(12).Children(l.declarePreview)
		}
	}, func() {
		ui.Spacer()
		leave = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		ready := l.column != "" && !l.busy
		elsewhere = enabled(textButton(tr("View in New Tab"), outlineButton, nil), ready).Clicked()
		here = enabled(textButton(trf("Preview first %d rows", lookupRows), primaryButton, nil), ready).Clicked()
	})
	if here || elsewhere {
		l.find(p, here)
	}
	if leave || dismissed || closed {
		l.open = false
		l.asked++
	}
}

func (l *cellLookup) declarePreview() {
	found := l.preview.current()
	if len(found.result.Rows) == 0 {
		ui.Text(trf(`No row in "%s" matches this value.`, l.table)).FontSize(12).Color(mutedInk)
		return
	}
	ui.Row().FillWidth().Height(208).Radius(6).Border(1, hairline).Clip().Children(func() { l.preview.declareGrid(found) })
}
