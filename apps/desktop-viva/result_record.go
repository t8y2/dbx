package main

import (
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// recordDialog shows all values of a row, or of a column, one under the other.
type recordDialog struct {
	open   bool
	view   *resultGrid
	column int // of the result, or -1 for a row
	row    int
	search ui.Field
	list   ui.ListState
}

func (d *recordDialog) openRow(view *resultGrid, row int) {
	*d = recordDialog{open: true, view: view, row: row, column: -1}
}

func (d *recordDialog) openColumn(view *resultGrid, column int) {
	*d = recordDialog{open: true, view: view, column: column}
}

// recordLine is a value in the dialog: of a field of the row, or of a row of the column.
type recordLine struct {
	number     int
	name, kind string
	tint       gfx.Color
	value      value
	text       string
}

func (d *recordDialog) lines() []recordLine {
	set, view := &d.view.set, d.view
	var lines []recordLine
	search := strings.ToLower(strings.TrimSpace(d.search.Text()))
	add := func(line recordLine) {
		if strings.Contains(strings.ToLower(line.name+"\n"+line.text), search) {
			lines = append(lines, line)
		}
	}
	if d.column >= 0 {
		for row := range set.rows() {
			v := set.valueAt(datagrid.Cell{Row: set.place(row), Column: d.column})
			add(recordLine{number: view.offset + row + 1, value: v, text: v.String()})
		}
		return lines
	}
	for column := range set.width() {
		cell := datagrid.Cell{Row: d.row, Column: column}
		shown := &view.columns[column]
		add(recordLine{column + 1, shown.Title, shown.Subtitle, shown.SubtitleColor, set.at(cell), view.text(cell)})
	}
	return lines
}

func (d *recordDialog) declare(p *resultPane) {
	if !d.open {
		return
	}
	set, view, page := &d.view.set, d.view, ui.CurrentPage()
	lines := d.lines()
	question := dialog{title: trf("Row %d Details", view.offset+d.row+1), width: 680}
	count := trf("%d columns", set.width())
	if d.column >= 0 {
		question.title = trf("%s Column Details", set.result.Columns[d.column])
		count = trf("Rows: %d", set.rows())
	}
	copyAs := func(format string) {
		rows, columns := []int{d.row}, numbersTo(set.width())
		if d.column >= 0 {
			rows, columns = numbersTo(set.rows()), nil
			for column := range set.width() {
				if set.column(column) == d.column {
					columns = []int{column}
				}
			}
		}
		if format == "json" && d.column < 0 {
			text, err := set.recordsJSON(rows)
			view.put(page, text, err)
			return
		}
		output, err := p.tab.workspace.core.extract(view.extraction(rows, columns, copyFormat{id: format}))
		view.put(page, output.Text, err)
	}
	ui.Key("record")
	dismissed, closed := question.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Row().FillWidth().Items(ui.Center).Children(func() {
				ui.Text(count).FontSize(12).Color(mutedInk).Basis(0).Grow(1)
				ui.TextField(&d.search, tr("Search field or value"), tr("Search field or value...")).Icon(lucide.Search).Width(210).Height(30).FontSize(12)
			})
			ui.List(&d.list, len(lines), func(row ui.ListRow) {
				line := &lines[row.Index]
				row.Element.Height(64).PadX(12).Gap(12).Items(ui.Center).Children(func() {
					ui.Text(strconv.Itoa(line.number)).FontSize(12).FontFace(gridFace).Color(mutedInk).Width(44).Shrink(0)
					if d.column < 0 {
						ui.Column().Width(150).Shrink(0).Gap(2).Children(func() {
							ui.Text(line.name).FontSize(12).Weight(gfx.WeightMedium).Ellipsis()
							ui.Text(line.kind).FontSize(11).Color(line.tint).Ellipsis()
						})
					}
					ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
						ui.Text(trf("Length: %s", strconv.Itoa(len(utf16.Encode([]rune(line.value.text)))))).FontSize(11).Color(mutedInk)
						ui.Row().FillWidth().Height(28).PadX(8).Radius(4).Border(1, hairline).Background(barFill).Items(ui.Center).Children(func() {
							text := ui.Text(line.text).FontSize(12).FontFace(gridFace).Ellipsis()
							if line.value.kind == nullValue {
								text.Color(mutedInk)
							}
						})
					})
					if iconButton("Copy value", lucide.Copy).Clicked() {
						view.put(page, line.value.text, nil)
					}
				})
			}).FillWidth().Height(min(max(float32(len(lines))*64, 64), 384)).Radius(6).Border(1, hairline)
		})
	}, func() {
		what := "Row (TSV)"
		label := "Copy Entire Row (JSON Object)"
		if d.column >= 0 {
			what, label = "Column (TSV)", "Copy Column (JSON)"
		}
		if textButton(tr(label), outlineButton, &lucide.Copy).Clicked() {
			copyAs("json")
		}
		if textButton(trf("Copy %s", tr(what)), outlineButton, &lucide.Copy).Clicked() {
			copyAs("tsv")
		}
		ui.Spacer()
		if d.column >= 0 && textButton(tr("Copy Column Name"), quietButton, &lucide.Copy).Clicked() {
			view.put(page, set.result.Columns[d.column], nil)
		}
	})
	if dismissed || closed {
		d.open = false
	}
}
