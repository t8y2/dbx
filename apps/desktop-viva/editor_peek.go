package main

import (
	"math"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The structure panels of the editor (TableStructurePeekDialog.vue): windows that float
// over it, so that a table's columns, or the DDL the hover card showed, stay in sight while
// the SQL is written.

const (
	peekMargin            = 8
	peekMinWidth          = 360
	peekMinHeight         = 240
	peekCascade           = 24
	maxPeeks              = 7 // each is painted on a band of its own, below the menus
	peekHeading           = 44
	peekGrip      float32 = 14
)

type peekPanel struct {
	tablePeek
	ddl     string // a pinned preview, in place of the columns
	view    ddlView
	small   bool     // the preview is down to its heading
	area    gfx.Rect // in the window
	grab    gfx.Point
	move    ui.Handlers
	resize  ui.Handlers
	surface ui.Handlers
}

// same reports that a panel shows what another would.
func (p *peekPanel) same(other *peekPanel) bool {
	return p.table.at == other.table.at && p.table.object.Name == other.table.object.Name && p.table.of == other.table.of && (p.ddl == "") == (other.ddl == "")
}

// placePeek puts the n'th new panel in the middle of the window, each a step from the one
// before.
func placePeek(window gfx.Rect, n int) gfx.Rect {
	size := func(room, most, least float32) float32 {
		return min(most, float32(math.Floor(float64(room*0.62))), max(least, room-peekMargin*2))
	}
	area := gfx.Rect{Width: size(window.Width, 720, peekMinWidth), Height: size(window.Height, 520, peekMinHeight)}
	step := float32(n * peekCascade)
	area.X, area.Y = (window.Width-area.Width)/2+step, (window.Height-area.Height)/2+step
	return keptInside(area, window)
}

// keptInside is a panel that is no smaller than it may be and stays in the window.
func keptInside(area, window gfx.Rect) gfx.Rect {
	area.Width = min(max(area.Width, peekMinWidth), max(window.Width-peekMargin*2, peekMinWidth))
	area.Height = min(max(area.Height, peekMinHeight), max(window.Height-peekMargin*2, peekMinHeight))
	area.X = min(max(area.X, peekMargin), max(window.Width-area.Width-peekMargin, peekMargin))
	area.Y = min(max(area.Y, peekMargin), max(window.Height-area.Height-peekMargin, peekMargin))
	return area
}

// openPeek shows the columns of a table, or with ddl the text of its preview. One that is
// there already comes to the front.
func (e *sqlEditor) openPeek(object databaseObject, ddl string) {
	w, at := e.tab.workspace, e.tab.at
	at.Schema = object.Schema
	of := object.treeKind()
	n := &treeNode{kind: objectNode, of: of, label: object.Name, at: at, comment: object.Comment, object: treeObject{Name: object.Name, Kind: of, Schema: object.Schema}}
	panel := &peekPanel{tablePeek: tablePeek{table: n, loading: ddl == ""}, ddl: ddl}
	if i := slices.IndexFunc(e.peeks, panel.same); i >= 0 {
		e.raisePeek(e.peeks[i])
		return
	}
	panel.area = placePeek(e.window, len(e.peeks))
	e.peeks = append(slices.Clone(e.peeks), panel)
	if len(e.peeks) > maxPeeks {
		e.peeks = e.peeks[1:]
	}
	if ddl != "" {
		panel.view.show(e.dialect, ddl)
		return
	}
	w.background.run(func() func() {
		var columns []treeColumn
		err := w.core.call("tree.columns", n.request(), &columns)
		return func() {
			panel.columns, panel.loading = columns, false
			if err != nil {
				panel.failure = said(err.Error())
			}
		}
	})
}

// raisePeek and closePeek make a new list: the one there is may be in the middle of being
// shown.
func (e *sqlEditor) raisePeek(panel *peekPanel) {
	if len(e.peeks) > 0 && e.peeks[len(e.peeks)-1] != panel {
		e.closePeek(panel)
		e.peeks = append(e.peeks, panel)
	}
}

func (e *sqlEditor) closePeek(panel *peekPanel) {
	e.peeks = slices.DeleteFunc(slices.Clone(e.peeks), func(other *peekPanel) bool { return other == panel })
}

// insertName writes the name of a column, or another cell, where the caret is.
func (e *sqlEditor) insertPeeked(panel *peekPanel, cell string) {
	if slices.ContainsFunc(panel.columns, func(c treeColumn) bool { return c.Name == cell }) {
		object := databaseObject{Name: panel.table.object.Name, Schema: panel.table.object.Schema}
		for _, column := range e.tab.workspace.metadata.tableColumns(e.tab.workspace, panel.table.at, &object).Columns {
			if column.Name == cell && column.Apply != "" {
				cell = column.Apply // with the quotes it needs
			}
		}
	}
	e.insert(cell)
	e.focus = true
}

// follow moves or resizes a panel with the pointer.
func (p *peekPanel) follow(e *sqlEditor, event gfx.PointerEvent, resizing bool) gfx.EventResult {
	switch {
	case event.Kind == gfx.PointerDown && event.Button == gfx.PointerButtonPrimary:
		p.grab = gfx.Point{X: event.X - p.area.X, Y: event.Y - p.area.Y}
		if resizing {
			p.grab = gfx.Point{X: p.area.Width - event.X, Y: p.area.Height - event.Y}
		}
		e.raisePeek(p) // no paint is under way
	case event.Kind == gfx.PointerMove && event.Captured:
		area := p.area
		if resizing {
			area.Width, area.Height = p.grab.X+event.X, p.grab.Y+event.Y
		} else {
			area.X, area.Y = event.X-p.grab.X, event.Y-p.grab.Y
		}
		p.area = keptInside(area, e.window)
	}
	return gfx.EventResult{Handled: true, Repaint: true}
}

func (e *sqlEditor) declarePeeks() {
	e.window = ui.PageBounds()
	for i, panel := range e.peeks {
		ui.Key(panel.table.object.Schema + "." + panel.table.object.Name + map[bool]string{true: " ddl"}[panel.ddl != ""])
		e.declarePeek(panel, ui.LayerPaneChrome+ui.Band(i))
	}
}

func (e *sqlEditor) declarePeek(p *peekPanel, band ui.Band) {
	if p.move.Pointer == nil {
		p.move = ui.Handlers{Cursor: gfx.PointerCursorGrab, Pointer: func(event gfx.PointerEvent) gfx.EventResult { return p.follow(e, event, false) }}
		p.resize = ui.Handlers{Cursor: gfx.PointerCursorResizeNWSE, Pointer: func(event gfx.PointerEvent) gfx.EventResult { return p.follow(e, event, true) }}
		p.surface = ui.Handlers{
			Pointer: func(event gfx.PointerEvent) gfx.EventResult {
				if event.Kind == gfx.PointerDown {
					e.raisePeek(p)
				}
				return gfx.EventResult{Handled: true, Repaint: true}
			},
			Scroll: func(gfx.ScrollEvent) gfx.EventResult { return gfx.EventResult{Handled: true} }, // not what is under it
		}
	}
	p.area = keptInside(p.area, e.window)
	area := p.area
	if p.small {
		area.Height = peekHeading + 2
	}
	name := p.table.object.Name
	if schema := p.table.at.Schema; schema != "" {
		name = schema + "." + name
	}
	title := trf("Structure: %s", name)
	ui.Overlay(ui.OverlaySpec{Band: band, Bounds: area}).Children(func() {
		ui.Stack().Fill().Children(func() {
			ui.Control(title, &p.surface).Fill()
			ui.Column().Fill().Background(raised).Radius(8).Border(1, hairline).Shadow(gfx.ShadowLG).Clip().Children(func() {
				e.declarePeekHeading(p, title)
				if p.small {
					return
				}
				switch {
				case p.ddl != "":
					p.view.declare("")
				case p.loading:
					ui.Column().Fill().Center().Children(func() { ui.Spinner().Size(16, 16).Color(mutedInk) })
				case p.failure != "":
					ui.Wrap(p.failure).FontSize(12).Color(danger).Pad(12).FillWidth()
				default:
					ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Children(func() {
						search := tr("Search columns...")
						ui.TextField(&p.find, search, search).Icon(lucide.Search).FillWidth().Height(32).FontSize(12)
					})
					p.declareColumns(0, true, func(box ui.Box, cell string) {
						if !box.DoubleClicked() {
							return
						}
						if box.ClickModifiers()&ui.Primary != 0 {
							ui.After(func() { e.insertPeeked(p, cell) })
						} else {
							ui.After(func() { e.tab.workspace.copyText(cell) })
						}
					})
				}
			})
			if !p.small {
				ui.Control(title, &p.resize).Absolute().Bottom(0).Right(0).Size(peekGrip, peekGrip)
			}
		})
	})
}

func (e *sqlEditor) declarePeekHeading(p *peekPanel, title string) {
	ui.Stack().FillWidth().Height(peekHeading).Shrink(0).Children(func() {
		ui.Control(tr("Drag to move"), &p.move).Fill()
		ui.Row().Fill().PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
			ui.Icon(lucide.GripVertical).Size(16, 16).Color(mutedInk)
			ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
				ui.Text(strings.TrimSpace(title + " " + strings.Join(strings.Fields(p.table.comment), " "))).FontSize(13).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
				if p.ddl == "" {
					ui.Text(tr("⌘/Ctrl + double-click to insert")).FontSize(11).Color(mutedInk).Ellipsis()
				}
			})
			button := func(label string, icon gfx.Icon, act func()) {
				ui.Key(label)
				b := ui.ButtonBase(tr(label)).Size(28, 28).Shrink(0).Center().Radius(6).Tooltip(tr(label)).Hover(ui.Look{}.Background(muted))
				b.Children(func() { ui.Icon(icon).Size(16, 16).Color(ink) })
				if b.Clicked() {
					ui.After(act)
				}
			}
			if p.ddl != "" {
				if p.small {
					button("Restore table preview", lucide.Maximize2, func() { p.small = false })
				} else {
					button("Minimize table preview", lucide.Minus, func() { p.small = true })
				}
			}
			button("Close", lucide.X, func() { e.closePeek(p); e.focus = true })
		})
	})
}
