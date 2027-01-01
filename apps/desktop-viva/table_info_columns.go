package main

import (
	"slices"
	"strconv"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// infoColumn is a column of the drawer's list of columns.
type infoColumn uint8

const (
	placeColumn infoColumn = iota
	nameColumn
	typeColumn
	nullableColumn
	defaultColumn
	infoColumnCount
)

// infoColumnNames are their headings.
func infoColumnNames() [infoColumnCount]string {
	return [infoColumnCount]string{
		"#", trIn("grid.columnName", "Column"), trIn("grid.columnType", "Type"), trIn("grid.tableInfoNullable", "Nullable"),
		trIn("structureEditor.defaultValue", "Default"),
	}
}

// sortOrder is the order of a list by one of its columns.
type sortOrder uint8

const (
	unsorted sortOrder = iota
	ascending
	descending
)

// infoColumnRow is a column of the table as the drawer lists it.
type infoColumnRow struct {
	texts   [infoColumnCount]string
	comment string
	key     bool
	missing bool // it has no default
}

func (d *tableDrawer) columnRows(t *tablePage, finds func(...string) bool) []infoColumnRow {
	var rows []infoColumnRow
	for _, column := range t.info.Table.Columns {
		row := infoColumnRow{comment: column.Comment, key: column.PrimaryKey, missing: column.Default == ""}
		row.texts = [infoColumnCount]string{nameColumn: column.Name, typeColumn: column.typeLabel(t.tab.databaseType()), nullableColumn: "NO", defaultColumn: "—"}
		if column.Nullable {
			row.texts[nullableColumn] = "YES"
		}
		if !row.missing {
			row.texts[defaultColumn] = column.Default
		}
		if finds(column.Name, column.DataType, row.texts[typeColumn], column.Comment, column.Default) {
			rows = append(rows, row)
		}
	}
	if d.columnOrder != unsorted {
		slices.SortStableFunc(rows, func(a, b infoColumnRow) int {
			order := compareNatural(a.texts[d.columnSort], b.texts[d.columnSort])
			if d.columnOrder == descending {
				return -order
			}
			return order
		})
	}
	for i := range rows {
		rows[i].texts[placeColumn] = strconv.Itoa(i + 1)
	}
	return rows
}

func (d *tableDrawer) declareColumns(t *tablePage, finds func(...string) bool) {
	rows := d.columnRows(t, finds)
	if len(rows) == 0 {
		declareNoInfo("a search")
		return
	}
	canvas := ui.Canvas()
	cell, _ := canvas.CellSize(11)
	widths := [infoColumnCount]float32{36.5, 96, 0, 79.5, 0}
	for _, row := range rows {
		for _, i := range []infoColumn{typeColumn, defaultColumn} {
			widths[i] = max(widths[i], float32(textUnits(row.texts[i]))*cell+25)
		}
	}
	widths[typeColumn], widths[defaultColumn] = max(widths[typeColumn], 60), min(max(widths[defaultColumn], 75), 248)
	total := float32(0)
	for _, width := range widths {
		total += width
	}
	if room := d.area.Width - d.split.Pos - 1 - total; room > 0 {
		widths[nameColumn], total = widths[nameColumn]+room, total+room
	}
	across := float32(0)
	if d.columnScroll != nil {
		across = d.columnScroll.OffsetX
	}
	ui.Row().FillWidth().Height(32).Shrink(0).Clip().Background(muted).Children(func() {
		ui.Row().Width(total).Shrink(0).FillHeight().MarginLeft(-across).Children(func() {
			for i, label := range infoColumnNames() {
				d.declareColumnHeading(infoColumn(i), label, widths[i])
			}
		})
	})
	rule()
	area := ui.Scroll().FillWidth().Basis(0).Grow(1).Sideways()
	d.columnScroll = area.ScrollState()
	area.Children(func() {
		for i, row := range rows {
			ui.KeyInt(i)
			line := ui.ButtonBase(row.texts[nameColumn]).Width(total).Items(ui.Stretch).Justify(ui.Start).Hover(ui.Look{}.Background(infoTabHover))
			line.Children(func() { declareColumnRow(row, widths) })
			if line.Clicked() {
				t.tab.results.reveal(row.texts[nameColumn])
			}
			ui.Row().Width(total).Height(1).Shrink(0).Background(hairline)
		}
	})
}

func (d *tableDrawer) declareColumnHeading(column infoColumn, label string, width float32) {
	mark := "↕"
	if d.columnSort == column {
		mark = [...]string{unsorted: "↕", ascending: "▲", descending: "▼"}[d.columnOrder]
	}
	heading := ui.ButtonBase(trf("Sort by %s", label)).Width(width).Shrink(0).PadX(12).Gap(4).Items(ui.Center).Justify(ui.Start).Disabled(column == placeColumn)
	heading.Children(func() {
		ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
		if column != placeColumn {
			ui.Text(tr(mark)).FontSize(10).Weight(gfx.WeightMedium).Color(mutedInk)
		}
	})
	if heading.Clicked() {
		if d.columnSort != column {
			d.columnSort, d.columnOrder = column, unsorted
		}
		d.columnOrder = (d.columnOrder + 1) % (descending + 1)
	}
}

func declareColumnRow(row infoColumnRow, widths [infoColumnCount]float32) {
	cell := func(column infoColumn) ui.Box {
		return ui.Row().Width(widths[column]).Shrink(0).PadX(12).PadY(8).Items(ui.Center)
	}
	cell(placeColumn).Children(func() { ui.Text(row.texts[placeColumn]).FontSize(12).LineHeight(16).Color(mutedInk) })
	cell(nameColumn).Children(func() {
		ui.Column().Basis(0).Grow(1).Children(func() {
			ui.Row().FillWidth().Gap(6).Children(func() {
				if row.key {
					ui.Icon(KeyRound).Size(12, 12).MarginTop(2).Color(warning)
				}
				ui.Wrap(row.texts[nameColumn]).Basis(0).Grow(1).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium)
			})
			if row.comment != "" {
				ui.Text(row.comment).FontSize(11).Color(mutedInk).Ellipsis().MarginTop(2)
			}
		})
	})
	cell(typeColumn).Children(func() { ui.Text(row.texts[typeColumn]).FontSize(11).LineHeight(16).Mono().Color(mutedInk) })
	cell(nullableColumn).Children(func() { ui.Text(row.texts[nullableColumn]).FontSize(12).LineHeight(16) })
	color := ink
	if row.missing {
		color = mutedInk.WithAlpha(0.7)
	}
	cell(defaultColumn).Children(func() { ui.Text(row.texts[defaultColumn]).FontSize(11).LineHeight(16).Mono().Color(color).Ellipsis() })
}

// reveal selects a column of the rows and brings it into view, also one that was hidden.
func (p *resultPane) reveal(name string) {
	current := p.current()
	if current == nil {
		return
	}
	view := &current.grid
	place := slices.Index(current.result.Columns, name)
	if place < 0 {
		return
	}
	if !slices.Contains(view.shownColumns(), place) {
		view.reveal(place)
	}
	column := slices.Index(view.shownColumns(), place)
	view.grid.Selection.SelectColumn(column, false, false)
	view.grid.RevealColumn(column)
}
