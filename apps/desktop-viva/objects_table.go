package main

import (
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const (
	browserRowHeight    = 34
	browserHeaderHeight = 28
	browserPad          = 12 // beside the rows, and between their columns
	checkboxColumn      = 34
)

// browserColumns are the widths the columns of a browser start with. A column that has no
// width of its own here takes the one of a time.
var browserColumns = map[objectColumn]float32{
	objectNameColumn: 260, objectTypeColumn: 110, rowsColumn: 110, sizeColumn: 100, createdColumn: 150, updatedColumn: 150,
	charsetColumn: 130, collationColumn: 170, commentColumn: 260,
	nacosGroupColumn: 90, nacosApplicationColumn: 80, nacosFormatColumn: 60,
}

func (c objectColumn) leastWidth() float32 {
	if c == objectNameColumn || c == commentColumn {
		return 120
	}
	return 72
}

type browserHeading struct {
	column objectColumn
	title  string
	hint   string
}

// browserTable is the list of a browser with a line of headings that sort it and set how
// wide its columns are. The last column takes what room is left.
type browserTable struct {
	list    ui.ListState
	widths  map[objectColumn]float32
	columns []browserHeading
	checks  bool // the rows start with a check box

	resizing objectColumn
	from     float32 // where the pointer took the edge
	width    float32 // of the column then
}

func (t *browserTable) columnWidth(column objectColumn) float32 {
	if width := t.widths[column]; width > 0 {
		return width
	}
	return browserColumns[column]
}

// rowWidth is how wide a row has to be for all of its columns.
func (t *browserTable) rowWidth() float32 {
	width := float32(2*browserPad + (len(t.columns)-1)*browserPad)
	for _, heading := range t.columns {
		width += t.columnWidth(heading.column)
	}
	if t.checks {
		width += checkboxColumn + browserPad
	}
	return width
}

// cell is the room of a row in column i.
func (t *browserTable) cell(i int) ui.Box {
	width := t.columnWidth(t.columns[i].column)
	cell := ui.Row().FillHeight().Items(ui.Center)
	if i == len(t.columns)-1 {
		return cell.Basis(width).Grow(1).MinWidth(width)
	}
	return cell.Width(width).Shrink(0)
}

// declareHeader is the line of headings. It returns the column whose heading was clicked.
func (t *browserTable) declareHeader(sorted objectColumn, descending bool, check func()) (clicked objectColumn) {
	t.list.RowWidth = t.rowWidth()
	head := ui.Row().Clip().FillWidth().Height(browserHeaderHeight).Shrink(0).Background(muted.WithAlpha(muted.Alpha * 0.4)).DrawOver(drawLowerEdge)
	head.Children(func() {
		line := ui.Row().Height(browserHeaderHeight - 1).PadX(browserPad).Gap(browserPad).Items(ui.Center).MinWidth(t.list.RowWidth).WidthPercent(100).ScrollWith(&t.list)
		line.Children(func() {
			if t.checks {
				ui.Row().Width(checkboxColumn).Shrink(0).Children(check)
			}
			for i, heading := range t.columns {
				ui.Key(string(heading.column))
				t.cell(i).Children(func() {
					title := ui.ButtonBase(tr(heading.title)).Gap(4).Items(ui.Center).MinWidth(0).Shrink(1).Tooltip(tr(heading.hint))
					title.Children(func() {
						ui.Text(tr(heading.title)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis()
						if heading.column == sorted {
							icon := lucide.ArrowUp
							if descending {
								icon = lucide.ArrowDown
							}
							ui.Icon(icon).Size(12, 12).Shrink(0).Color(mutedInk)
						}
					})
					if title.Clicked() {
						clicked = heading.column
					}
					if i < len(t.columns)-1 {
						t.declareEdge(heading.column)
					}
				})
			}
		})
	})
	return clicked
}

// declareEdge is the grip at the end of a heading. Dragging it sets the width of the
// column, and a double click brings the first one back.
func (t *browserTable) declareEdge(column objectColumn) {
	id := ui.ID()
	grip := ui.Row().Absolute().Top(0).Bottom(0).Right(-8).Width(12).Center().
		HitWith(id, "Resize column", gfx.HitOptions{Cursor: gfx.PointerCursorResizeHorizontal})
	hovered := grip.State().Hovered || t.resizing == column
	tint := mutedInk.WithAlpha(0.7)
	if hovered {
		grip.Background(primaryInk.WithAlpha(0.3))
		tint = primaryInk
	}
	grip.Children(func() { ui.Icon(lucide.GripVertical).Size(12, 12).Color(tint) })
	event, ok := ui.Canvas().PointerOn(id)
	if !ok {
		return
	}
	switch {
	case event.Kind == gfx.PointerDown && event.DoubleClick():
		delete(t.widths, column)
	case event.Kind == gfx.PointerDown && event.Button == gfx.PointerButtonPrimary:
		t.resizing, t.from, t.width = column, event.X, t.columnWidth(column)
	case event.Kind == gfx.PointerUp:
		t.resizing = ""
	case t.resizing == column && event.Captured:
		if t.widths == nil {
			t.widths = map[objectColumn]float32{}
		}
		t.widths[column] = max(column.leastWidth(), t.width+event.X-t.from)
		ui.Canvas().RequestFrame()
	}
}

// declareCells fills a row with its columns. name draws the first of them, which is more
// than text.
func (t *browserTable) declareCells(name func(), text func(objectColumn) string) {
	for i, heading := range t.columns {
		ui.Key(string(heading.column))
		t.cell(i).Children(func() {
			if heading.column == objectNameColumn {
				name()
				return
			}
			ui.Text(text(heading.column)).FontSize(12).Color(mutedInk).MarginBottom(1).Ellipsis().EllipsisTooltip(true)
		})
	}
}

// drawLowerEdge is the hairline a row or a bar ends with.
func drawLowerEdge(d *ui.DrawContext) {
	d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + d.Rect.Height - 1, Width: d.Rect.Width, Height: 1}, hairline)
}
