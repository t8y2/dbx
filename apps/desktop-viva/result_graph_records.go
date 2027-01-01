package main

import (
	"strconv"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// The rows of the result under the graph, whose cells with nodes or edges choose them.
const (
	graphRecordsHeight = 160
	graphNumberWidth   = 40
	graphColumnLeast   = 128
	graphColumnMost    = 256
)

// columnWidths fits the columns to their text, and shares out the room that is left over
// as a table of the web page does.
func (v *graphView) columnWidths(canvas *gfx.Canvas) []float32 {
	style := gfx.TextStyle{Size: 12}
	widths, sum := make([]float32, len(v.of.Columns)), float32(0)
	for i, column := range v.of.Columns {
		width := canvas.TextWidthStyle(column, style)
		for _, row := range v.of.Rows {
			if width >= graphColumnMost-16 {
				break
			}
			width = max(width, canvas.TextWidthStyle(firstLine(row[i].String()), style))
		}
		widths[i] = min(max(width+16, graphColumnLeast), graphColumnMost)
		sum += widths[i]
	}
	if room := v.size.Width - graphNumberWidth; sum > 0 && sum < room {
		for i := range widths {
			widths[i] *= room / sum
		}
	}
	return widths
}

func (v *graphView) declareRecords() {
	if v.widths == nil {
		v.widths = v.columnWidths(ui.Canvas())
	}
	cells := map[[2]int]graphCell{}
	for _, cell := range v.of.Cells {
		cells[[2]int{cell.Row, cell.Column}] = cell
	}
	total := float32(graphNumberWidth)
	for _, width := range v.widths {
		total += width
	}
	head := func(width float32, text string) {
		ui.Row().Width(width).Shrink(0).PadX(8).Items(ui.Center).Children(func() {
			ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis()
		})
	}
	ui.Column().FillWidth().Height(min(float32(25*(len(v.of.Rows)+1)), graphRecordsHeight)).Shrink(0).Children(func() {
		area := ui.Scroll().Sideways().Scrollbars().Fill()
		area.Children(func() {
			ui.Column().Width(total).Shrink(0).Children(func() {
				ui.Row().Height(24).Shrink(0).Background(muted.WithAlpha(0.8)).Children(func() {
					head(graphNumberWidth, "#")
					for i, column := range v.of.Columns {
						ui.KeyInt(i)
						head(v.widths[i], column)
					}
				})
				for row, values := range v.of.Rows {
					ui.KeyInt(row)
					rule()
					ui.Row().Height(24).Shrink(0).Hover(ui.Look{}.Background(muted.WithAlpha(0.3))).Children(func() {
						head(graphNumberWidth, strconv.Itoa(row+1))
						for column, content := range values {
							ui.KeyInt(column)
							text := firstLine(content.String())
							cell, chooses := cells[[2]int{row, column}]
							var box ui.Box
							if chooses {
								box = ui.ButtonBase(text).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(accent)).Tooltip(content.String())
							} else {
								box = ui.Row().Items(ui.Center)
							}
							box.Width(v.widths[column]).Shrink(0).PadX(8).Children(func() { ui.Text(text).FontSize(12).Color(ink).Ellipsis() })
							if chooses && box.Clicked() {
								v.focus(cell.element())
							}
						}
					})
				}
			})
		})
	})
}
