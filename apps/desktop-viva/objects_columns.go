package main

import (
	"encoding/json"
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// columnChoice is which columns a browser shows of a schema, and in what order.
type columnChoice struct {
	key    string
	Hidden []objectColumn `json:"hidden,omitempty"`
	Order  []objectColumn `json:"order,omitempty"`

	drag  ui.DragState
	grips map[gfx.ID]objectColumn
	after bool // where a dragged column goes, beside the one it is over
}

// columnChoice is what was chosen for key before.
func (w *workspace) columnChoice(key string) columnChoice {
	choice := w.columnChoices()[key]
	choice.key = key
	return choice
}

func (w *workspace) columnChoices() map[string]columnChoice {
	choices := map[string]columnChoice{}
	_ = json.Unmarshal([]byte(w.panes.layout.ObjectColumns), &choices) // empty at first
	return choices
}

func (c *columnChoice) keep(w *workspace) {
	choices := w.columnChoices()
	choices[c.key] = columnChoice{Hidden: c.Hidden, Order: c.Order}
	if len(c.Hidden)+len(c.Order) == 0 {
		delete(choices, c.key)
	}
	text, _ := json.Marshal(choices)
	w.keepLayout(func(l *layout) { l.ObjectColumns = string(text) })
}

// arrange puts headings in the order the user gave them. New ones come after those.
func (c *columnChoice) arrange(headings []browserHeading) []browserHeading {
	place := func(heading browserHeading) int {
		if i := slices.Index(c.Order, heading.column); i >= 0 {
			return i
		}
		return len(c.Order)
	}
	arranged := slices.Clone(headings)
	slices.SortStableFunc(arranged, func(a, b browserHeading) int { return place(a) - place(b) })
	return arranged
}

func (c *columnChoice) shows(column objectColumn) bool {
	return column == objectNameColumn || !slices.Contains(c.Hidden, column)
}

func (c *columnChoice) toggle(column objectColumn) {
	if c.shows(column) {
		c.Hidden = append(c.Hidden, column)
	} else {
		c.Hidden = slices.DeleteFunc(c.Hidden, func(hidden objectColumn) bool { return hidden == column })
	}
}

// move puts a column before or after another.
func (c *columnChoice) move(headings []browserHeading, column, beside objectColumn, after bool) {
	if column == beside {
		return
	}
	var order []objectColumn
	for _, heading := range headings {
		if heading.column == column {
			continue
		}
		if heading.column == beside && !after {
			order = append(order, column)
		}
		order = append(order, heading.column)
		if heading.column == beside && after {
			order = append(order, column)
		}
	}
	c.Order = order
}

func (p *objectsPage) allHeadings() []browserHeading {
	headings := []browserHeading{{objectNameColumn, "Name", ""}, {objectTypeColumn, "Type", ""}}
	statistics := p.view.kind == "" || p.view.kind == tableKind || p.view.kind == collectionKind
	const estimated = "Estimated from database statistics; no COUNT(*) is executed."
	if statistics {
		headings = append(headings, browserHeading{rowsColumn, "Rows", estimated})
	}
	headings = append(headings, browserHeading{commentColumn, "Comment", ""})
	if statistics {
		headings = append(headings, browserHeading{sizeColumn, "Size", estimated})
	}
	if slices.ContainsFunc(p.rows, func(row *objectRow) bool { return row.UpdatedAt != "" }) {
		headings = append(headings, browserHeading{updatedColumn, "Updated", ""})
	}
	if slices.ContainsFunc(p.rows, func(row *objectRow) bool { return row.CreatedAt != "" }) {
		headings = append(headings, browserHeading{createdColumn, "Created", ""})
	}
	return p.columns.arrange(headings)
}

// headings are the columns that are shown.
func (p *objectsPage) headings() []browserHeading {
	return slices.DeleteFunc(p.allHeadings(), func(heading browserHeading) bool { return !p.columns.shows(heading.column) })
}

func (p *objectsPage) declareColumnsButton(button ui.Box) {
	if button.Clicked() {
		p.columnsOpen = !p.columnsOpen
	}
	p.declareColumns(button)
}

func (p *objectsPage) declareColumns(anchor ui.Box) {
	p.columns.declare(p.workspace, anchor, &p.columnsOpen, p.allHeadings())
}

// declare is the list of the columns with a check box and a grip each.
func (c *columnChoice) declare(w *workspace, anchor ui.Box, open *bool, headings []browserHeading) {
	ui.Popover(anchor, open, ui.PopoverSpec{Align: ui.End, Width: 256, Padding: 4}, func() {
		ui.Column().FillWidth().Children(func() {
			ui.Text(tr("Configure columns")).FontSize(12).Weight(gfx.WeightMedium).Color(ink).PadX(8).Height(28)
			c.grips = map[gfx.ID]objectColumn{}
			for i, heading := range headings {
				ui.Key(string(heading.column))
				ui.Row().FillWidth().Height(28).Shrink(0).Gap(4).Items(ui.Center).Children(func() {
					row := ui.ButtonBase(tr(heading.title)).Basis(0).Grow(1).FillHeight().PadX(8).Gap(8).Radius(4).Items(ui.Center).Justify(ui.Start).
						Hover(ui.Look{}.Background(accent)).Focus(focusLook()).Disabled(heading.column == objectNameColumn)
					row.Children(func() {
						check := ui.Row().Size(16, 16).Shrink(0).Radius(4).Center().Border(1, hairline)
						if c.shows(heading.column) {
							check.Background(primaryInk).Border(1, primaryInk).Children(func() { ui.Icon(lucide.Check).Size(12, 12).Color(onPrimary) })
						}
						ui.Text(tr(heading.title)).FontSize(12).Color(ink).Ellipsis()
					})
					if row.Clicked() {
						c.toggle(heading.column)
						c.keep(w)
					}
					c.declareGrip(w, headings, i)
				})
			}
			ui.Slot().FillWidth().Height(1).MarginTop(4).Background(hairline)
			ui.Row().FillWidth().PadTop(4).Children(func() {
				ui.Spacer()
				reset := ui.ButtonBase(trIn("grid.resetColumnOrder", "Reset order")).Height(28).PadX(8).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
				reset.Children(func() {
					ui.Text(trIn("grid.resetColumnOrder", "Reset order")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
				})
				if enabled(reset, len(c.Order) > 0).Clicked() {
					c.Order = nil
					c.keep(w)
				}
			})
		})
	})
}

// declareGrip moves a column by dragging it, or with the arrow keys.
func (c *columnChoice) declareGrip(w *workspace, headings []browserHeading, i int) {
	column := headings[i].column
	grip := ui.ButtonBase(trf("Reorder %s", tr(headings[i].title))).Size(28, 28).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(accent)).Focus(focusLook()).
		Tooltip(trf("Drag to reorder %s, or use the Up/Down arrow keys", tr(headings[i].title)))
	id := grip.N().ID
	c.grips[id] = column
	grip.DragSource(&c.drag).DropTarget(&c.drag, nil, func(source, target gfx.ID) {
		c.move(headings, c.grips[source], c.grips[target], c.after)
		c.keep(w)
	})
	over := c.drag.Dragging() && c.drag.Target() == id && c.drag.Source() != id
	grip.DrawOver(func(d *ui.DrawContext) {
		if !over {
			return
		}
		c.after = c.drag.At().Y >= d.Rect.Y+d.Rect.Height/2
		y := d.Rect.Y - 1
		if c.after {
			y = d.Rect.Y + d.Rect.Height - 1
		}
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X - 220, Y: y, Width: 248, Height: 2}, primaryInk)
	})
	grip.Children(func() { ui.Icon(lucide.GripVertical).Size(14, 14).Color(mutedInk) })
	switch {
	case grip.Shortcut(0, "up") && i > 0:
		c.move(headings, column, headings[i-1].column, false)
		c.keep(w)
	case grip.Shortcut(0, "down") && i < len(headings)-1:
		c.move(headings, column, headings[i+1].column, true)
		c.keep(w)
	}
}
