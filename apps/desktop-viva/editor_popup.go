package main

import (
	"unicode/utf8"

	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
)

func (e *sqlEditor) drawCompletion(d *ui.DrawContext) {
	list, canvas, area := &e.completion, d.Canvas, d.Rect
	list.painted = area
	canvas.Elevate(area, 6, gfx.ShadowMD)
	canvas.RoundedBorder(area, 6, 1, popupBorder, raised)
	inner := gfx.Rect{X: area.X + 1, Y: area.Y + 5, Width: area.Width - 2, Height: area.Height - 10}
	barWidth := float32(0)
	if len(list.items) > completionRows {
		barWidth = 10
		share := float32(completionRows) / float32(len(list.items))
		thumb := max(20, inner.Height*share)
		at := float32(list.top) / float32(len(list.items)-completionRows) * (inner.Height - thumb)
		canvas.Rounded(gfx.Rect{X: inner.X + inner.Width - 8, Y: inner.Y + at, Width: 6, Height: thumb}, 3, codeStyle.Thumb)
	}
	canvas.Clip(inner)
	for row := range min(completionRows, len(list.items)-list.top) {
		index := list.top + row
		item := list.items[index]
		line := gfx.Rect{X: inner.X + 4, Y: inner.Y + float32(row*completionRowHeight), Width: inner.Width - 8 - barWidth, Height: completionRowHeight}
		if index == list.selected {
			canvas.RoundedBorder(line, 6, 1, faded(primaryInk, 0.22), popupSelected)
		}
		look := completionIcons[item.kind]
		tint := look.color
		if tint.Alpha == 0 {
			tint = primaryInk
		}
		canvas.DrawIcon(*look.icon, gfx.Rect{X: line.X + 10.5, Y: line.Y + 7, Width: 14, Height: 14}, tint)
		x := line.X + 10 + 15 + 7.6
		e.drawLabel(canvas, item.label, list.prefix, x, line.Y+6)
		x += max(float32(textCells(item.label))*e.popupCell(prefs.popupFont()), completionLabelMin) + 10
		canvas.Clip(gfx.Rect{X: x, Y: line.Y, Width: line.X + line.Width - 10 - x, Height: line.Height})
		drawDetail(canvas, item.detail, x, line.Y+7, e.popupCell(prefs.popupFont()-1))
		canvas.Unclip()
	}
	canvas.Unclip()
}

// drawLabel paints the name of a completion with what matches the typed word in color.
func (e *sqlEditor) drawLabel(canvas *gfx.Canvas, label, typed string, x, y float32) {
	marks := matchedBytes(label, typed)
	size := prefs.popupFont()
	cell := e.popupCell(size)
	for start := 0; start < len(label); {
		end := start
		for end < len(label) && marks[end] == marks[start] {
			end++
		}
		color, weight := ink, float32(0.02)
		if marks[start] {
			color, weight = popupMatch, gfx.WeightBold
		}
		width := float32(textCells(label[start:end])) * cell
		monoText(canvas, label[start:end], gfx.Rect{X: x, Y: y, Width: width, Height: 15}, size, weight, color, cell)
		x += width
		start = end
	}
}

// drawDetail paints what is said about a completion. Characters outside of ASCII, as in
// a comment in Chinese, stand as close as in other text and not on the grid.
func drawDetail(canvas *gfx.Canvas, detail string, x, y, cell float32) {
	for _, part := range detailParts(detail) {
		width := detailWidth(canvas, part, cell)
		bounds := gfx.Rect{X: x, Y: y, Width: width, Height: 15}
		if part[0] < utf8.RuneSelf {
			monoText(canvas, part, bounds, prefs.popupFont()-1, 0.1, popupDetail, cell)
		} else {
			canvas.Label(part, bounds, gfx.TextStyle{Size: 12, Color: popupDetail})
		}
		x += width
	}
}

// detailWidth is the width of a detail as drawDetail paints it.
func detailWidth(canvas *gfx.Canvas, detail string, cell float32) float32 {
	width := float32(0)
	for _, part := range detailParts(detail) {
		if part[0] < utf8.RuneSelf {
			width += float32(len(part)) * cell
		} else {
			width += canvas.TextWidth(part, 12)
		}
	}
	return width
}

// detailParts splits text where it changes between ASCII and the rest.
func detailParts(detail string) []string {
	var parts []string
	start := 0
	for at := 1; at < len(detail); at++ {
		if (detail[at] < utf8.RuneSelf) != (detail[at-1] < utf8.RuneSelf) {
			parts = append(parts, detail[start:at])
			start = at
		}
	}
	if start < len(detail) {
		parts = append(parts, detail[start:])
	}
	return parts
}

// monoText paints text on a grid of cells, cut at the end of bounds.
func monoText(canvas *gfx.Canvas, value string, bounds gfx.Rect, size, weight float32, color ui.Color, cell float32) {
	var runs []gfx.TextRun
	column, end := 0, 0
	for end < len(value) {
		r, length := utf8.DecodeRuneInString(value[end:])
		cells := textedit.CellWidth(r)
		if float32(column+cells)*cell > bounds.Width+0.5 {
			break
		}
		if last := len(runs) - 1; r < utf8.RuneSelf && last >= 0 && runs[last].Bytes == runs[last].Cells {
			runs[last].Bytes++
			runs[last].Cells++
		} else {
			runs = append(runs, gfx.TextRun{Column: int32(column), Bytes: int32(length), Cells: int32(cells), Color: color, Weight: weight})
		}
		column += cells
		end += length
	}
	if len(runs) == 0 {
		return
	}
	bounds.Width = float32(column) * cell
	canvas.LabelRuns(value[:end], bounds, gfx.TextStyle{Size: size, Weight: weight, Color: color, Mono: true}, cell, runs)
}

func textCells(value string) int {
	cells := 0
	for _, r := range value {
		cells += textedit.CellWidth(r)
	}
	return cells
}
