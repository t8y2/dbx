package main

import (
	"encoding/json"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mqLayout is what the pages about message queues keep for the next run, as JSON in the
// layout.
type mqLayout struct {
	Widths map[string]map[string]float32 `json:"widths,omitempty"` // of the columns of each table
	Manual map[string]bool               `json:"manual,omitempty"` // the connections whose topics wait to be asked for
	Mqtt   mqttKept                      `json:"mqtt"`
}

func (w *workspace) mqLayout() (kept mqLayout) {
	_ = json.Unmarshal([]byte(w.panes.layout.Mq), &kept) // empty at first
	return kept
}

func (w *workspace) keepMqLayout(change func(*mqLayout)) {
	kept := w.mqLayout()
	change(&kept)
	text, _ := json.Marshal(kept)
	w.keepLayout(func(l *layout) { l.Mq = string(text) })
}

// mqColumn is a column of a mqTable. What a row has left goes to the columns that grow.
type mqColumn struct {
	name  string
	said  string  // the name in the language of the user, where that is not the usual word for it
	about string  // after the name
	width float32 // the one it starts with, and has at least while it grows
	least float32
	grows float32
	right bool // numbers
	hint  string
	sort  func()
	arrow string // the direction it is sorted in
}

const mqColumnGap = 8

// mqTable is a list with headings, whose columns the user can make wider.
type mqTable struct {
	name    string // the widths are kept under it
	list    ui.ListState
	columns []mqColumn
	widths  map[string]float32
	read    bool

	resizing    string
	from, width float32   // the pointer and the column, when the user took its edge
	laid        []float32 // how wide the headings are
}

func (t *mqTable) wide(i int) float32 {
	return max(t.widths[t.columns[i].name], t.columns[i].least, 40)
}

// cell is the room a row has in column i.
func (t *mqTable) cell(i int) ui.Box {
	column := &t.columns[i]
	cell := ui.Row().FillHeight().Gap(6).Items(ui.Center)
	if column.right {
		cell.Justify(ui.End).PadRight(8)
	}
	if t.widths[column.name] > 0 {
		return cell.Width(t.wide(i)).Shrink(0)
	}
	if column.grows > 0 {
		return cell.Basis(0).Grow(column.grows).MinWidth(column.width)
	}
	return cell.Width(column.width).Shrink(0)
}

// declare shows n rows. row can change the look of one before its cells are declared.
func (t *mqTable) declare(w *workspace, label string, n int, height float32, row func(i int, row ui.ListRow), cell func(i, column int)) ui.Box {
	if !t.read {
		t.read, t.widths = true, w.mqLayout().Widths[t.name]
	}
	t.list.RowWidth = 2*16 + float32(len(t.columns)-1)*mqColumnGap
	for i, column := range t.columns {
		if width := column.width; t.widths[column.name] == 0 {
			t.list.RowWidth += width
		} else {
			t.list.RowWidth += t.wide(i)
		}
	}
	ui.Key(t.name)
	return ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
		ui.Row().Clip().FillWidth().Height(36).Shrink(0).Background(muted.WithAlpha(muted.Alpha * 0.4)).DrawOver(drawLowerEdge).Children(func() {
			ui.Row().Height(35).PadX(16).Gap(mqColumnGap).Items(ui.Center).MinWidth(t.list.RowWidth).WidthPercent(100).ScrollWith(&t.list).Children(func() {
				if len(t.laid) != len(t.columns) {
					t.laid = make([]float32, len(t.columns))
				}
				for i := range t.columns {
					column := &t.columns[i]
					ui.Key(column.name)
					t.cell(i).Draw(func(d *ui.DrawContext) { t.laid[i] = d.Rect.Width }).Children(func() {
						t.declareHeading(column)
						t.declareEdge(w, i)
					})
				}
			})
		})
		ui.List(&t.list, n, func(listed ui.ListRow) {
			listed.Element.FillWidth().Height(height).PadX(16).Gap(mqColumnGap).Items(ui.Center).DrawOver(drawLowerEdge)
			if row != nil {
				row(listed.Index, listed)
			}
			listed.Element.Children(func() {
				for i := range t.columns {
					ui.Key(t.columns[i].name)
					t.cell(i).Children(func() { cell(listed.Index, i) })
				}
			})
		}).Label(label).FillWidth().Basis(0).Grow(1)
	})
}

func (t *mqTable) declareHeading(column *mqColumn) {
	name := firstText(column.said, tr(column.name))
	if column.about != "" {
		name += " " + column.about
	}
	if column.arrow != "" {
		name += " " + column.arrow
	}
	if column.sort == nil {
		text := ui.Text(name).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis()
		if column.hint != "" {
			text.Hit(ui.ID(), name).Tooltip(column.hint)
		}
		return
	}
	button := ui.ButtonBase(name).Radius(2).Focus(focusLook())
	tint := mutedInk
	if button.State().Hovered {
		tint = ink
	}
	button.Children(func() { ui.Text(name).FontSize(12).Weight(gfx.WeightMedium).Color(tint).Ellipsis() })
	if button.Clicked() {
		ui.After(column.sort)
	}
}

// declareEdge is the grip at the end of a heading, which sets the width of the column. A
// double click brings the first one back.
func (t *mqTable) declareEdge(w *workspace, i int) {
	name := t.columns[i].name
	ui.Part("edge")
	id := ui.ID()
	grip := ui.Row().Absolute().Top(0).Bottom(0).Right(-7).Width(7).Justify(ui.Center).
		HitWith(id, tr("Resize column"), gfx.HitOptions{Cursor: gfx.PointerCursorResizeHorizontal})
	hovered := grip.State().Hovered || t.resizing == name
	grip.Draw(func(d *ui.DrawContext) {
		line := hairline
		if hovered {
			line = primaryInk
		}
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X + 3, Y: d.Rect.Y + 8, Width: 1, Height: d.Rect.Height - 16}, line)
	})
	event, ok := ui.Canvas().PointerOn(id)
	if !ok {
		return
	}
	keep := func() {
		w.keepMqLayout(func(l *mqLayout) {
			if l.Widths == nil {
				l.Widths = map[string]map[string]float32{}
			}
			l.Widths[t.name] = t.widths
		})
	}
	switch {
	case event.Kind == gfx.PointerDown && event.DoubleClick():
		delete(t.widths, name)
		keep()
	case event.Kind == gfx.PointerDown && event.Button == gfx.PointerButtonPrimary:
		t.resizing, t.from, t.width = name, event.X, t.laid[i]
	case event.Kind == gfx.PointerUp:
		if t.resizing == name {
			t.resizing = ""
			keep()
		}
	case t.resizing == name && event.Captured:
		if t.widths == nil {
			t.widths = map[string]float32{}
		}
		t.widths[name] = max(t.columns[i].least, 40, t.width+event.X-t.from)
		ui.Canvas().RequestFrame()
	}
}

func mqCellText(text string) ui.Box {
	return ui.Text(text).FontSize(13).Color(ink).Ellipsis().EllipsisTooltip(true)
}

func mqQuietText(text string) ui.Box { return mqCellText(text).Color(mutedInk) }

// mqBadge is a word in a frame of its color.
func mqBadge(text string, tint gfx.Color) ui.Box {
	return ui.Row().Height(20).Shrink(0).PadX(8).Radius(4).Items(ui.Center).Background(tint.WithAlpha(0.12)).Children(func() {
		ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(tint)
	})
}

// mqAction is a small button in a row.
func mqAction(label string, kind buttonKind) ui.Box {
	tint, edge := ink, hairline
	if kind == dangerButton {
		tint, edge = danger, danger.WithAlpha(0.4)
	}
	button := ui.ButtonBase(tr(label)).Height(24).Shrink(0).PadX(8).Radius(4).Border(1, edge).Background(raised).Items(ui.Center).
		Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	return button.Children(func() { ui.Text(tr(label)).FontSize(12).Color(tint) })
}

// mqSearch is the field that narrows a list.
func mqSearch(text *string, placeholder string) ui.Box {
	return ui.TextField(text, tr(placeholder), tr(placeholder)).Icon(lucide.Search).Width(220).Height(30).FontSize(13)
}
