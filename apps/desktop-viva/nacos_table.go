package main

import (
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// readColumn is a column of a readTable. One without a width takes its share of the room
// that is left.
type readColumn struct {
	title string
	width float32
	right bool // what is in it stands at its end
}

// readTable is a list with headings, which is only read: its rows have buttons and are no
// choices themselves.
type readTable struct {
	list    ui.ListState
	columns []readColumn
	least   float32 // how wide a row is at least
	height  float32 // of a row, or 0 for that of what is in it
}

func (t *readTable) line(height float32, cell func(column int)) {
	for i, column := range t.columns {
		box := ui.Row().PadX(12).Gap(4).Items(ui.Center).MinWidth(0)
		if height > 0 {
			box.FillHeight()
		} else {
			box.PadY(6)
		}
		if column.width > 0 {
			box.Width(column.width).Shrink(0)
		} else {
			box.Basis(0).Grow(1)
		}
		if column.right {
			box.Justify(ui.End)
		}
		box.Children(func() { cell(i) })
	}
}

// declare shows count rows. Where there are none, empty shows below the headings.
func (t *readTable) declare(label string, count int, cell func(row, column int), empty func()) {
	t.list.Passive, t.list.RowWidth = true, t.least
	ui.Row().Clip().FillWidth().Height(32).Shrink(0).Background(muted.WithAlpha(muted.Alpha * 0.7)).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().FillHeight().MinWidth(t.least).WidthPercent(100).ScrollWith(&t.list).Children(func() {
			t.line(32, func(column int) {
				ui.Text(tr(t.columns[column].title)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis()
			})
		})
	})
	if count == 0 {
		empty()
		return
	}
	ui.List(&t.list, count, func(listed ui.ListRow) {
		row := listed.Element.FillWidth().Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.4))).DrawOver(drawLowerEdge)
		if t.height > 0 {
			row.Height(t.height)
		}
		row.Items(ui.Center).Children(func() {
			t.line(t.height, func(column int) { cell(listed.Index, column) })
		})
	}).Label(tr(label)).FillWidth().Basis(0).Grow(1)
}

// readCell is a text of a readTable.
func readCell(text string) ui.Box {
	return ui.Text(text).FontSize(12).Color(mutedInk).Ellipsis().EllipsisTooltip(true)
}
