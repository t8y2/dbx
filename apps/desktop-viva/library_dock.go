package main

import (
	"cmp"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// dockPanel names a panel beside the page. One is open at a time, the default of the web
// client's exclusiveRightSidebarPanels.
type dockPanel string

const (
	noDock      dockPanel = ""
	historyDock dockPanel = "history"
	libraryDock dockPanel = "sqlLibrary"
	aiDock      dockPanel = "ai"
)

// The widths of the panels: usePanelResize.ts.
const (
	dockMin      = 240
	libraryWidth = 288 // at first
	aiWidth      = 360 // at first
	historyShare = 0.6 // of the window, at each start
)

// dock is the room for the panels on the right.
type dock struct {
	open      dockPanel
	maximized bool    // the history takes the room of the page
	room      float32 // for the page and the panel, as last painted
	width     float32 // of the open panel
	split     ui.SplitterState
	history   historyPanel
	bookmarks bookmarkPanel
}

// toggleDock opens a panel in place of another, or closes it.
func (w *workspace) toggleDock(panel dockPanel) {
	if w.dock.open == panel {
		panel = noDock
	}
	w.openDock(panel)
}

func (w *workspace) openDock(panel dockPanel) {
	d := &w.dock
	d.open, d.maximized, d.split = panel, false, ui.SplitterState{}
	if panel == historyDock {
		window := d.room
		if !w.panes.layout.SidebarHidden {
			window += w.panes.sidebar.Pos
		}
		d.width = window * historyShare
		d.history.start(w)
	} else if panel == libraryDock {
		d.width = cmp.Or(w.panes.layout.LibraryWidth, libraryWidth)
		w.loadLibrary() // another client may have changed it
	} else if panel == bookmarksDock {
		d.width = libraryWidth
	} else if panel == aiDock {
		d.width = cmp.Or(w.panes.layout.AIWidth, aiWidth)
		w.ai.panel.focus = true
		w.loadLibrary() // whose queries a question can name
		w.loadAI()      // another client may have changed them
	}
	if open := panel == libraryDock; open != w.panes.layout.LibraryOpen {
		w.keepLayout(func(l *layout) { l.LibraryOpen = open })
	}
}

// declareDock shows the page, and the open panel beside it.
func (w *workspace) declareDock(page func()) {
	d := &w.dock
	row := ui.Row().Basis(0).Grow(1).MinWidth(0).FillHeight()
	row.Draw(func(c *ui.DrawContext) { d.room = c.Rect.Width })
	row.Children(func() {
		if d.open == noDock {
			ui.Column().Basis(0).Grow(1).FillHeight().Children(page)
			return
		}
		if d.maximized {
			ui.Column().Basis(0).Grow(1).FillHeight().Background(paper).PadLeft(1).Draw(drawDockEdge).Children(func() { d.declarePanel(w) })
			return
		}
		width := d.resize()
		if d.open == libraryDock && !d.split.Dragging() && d.width != cmp.Or(w.panes.layout.LibraryWidth, libraryWidth) {
			w.keepLayout(func(l *layout) { l.LibraryWidth = d.width })
		}
		if d.open == aiDock && !d.split.Dragging() && d.width != cmp.Or(w.panes.layout.AIWidth, aiWidth) {
			w.keepLayout(func(l *layout) { l.AIWidth = d.width })
		}
		ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(page)
		handle := ui.SplitterBase(&d.split).Mins(dockMin, dockMin).Label(tr("Resize panel")).
			SplitterThickness(splitterThickness).MarginRight(-splitterThickness)
		state := handle.State()
		panel := ui.Column().Width(width).Shrink(0).FillHeight().Background(paper).PadLeft(1)
		// The panel covers the splitter, which has its first three pixels.
		panel.DrawOver(func(c *ui.DrawContext) { drawDockHandle(c, state) })
		panel.Children(func() { d.declarePanel(w) })
	})
}

// dockToggle is the button of a panel in the toolbar, with a dot under it while the panel
// is open.
func (w *workspace) dockToggle(label string, icon gfx.Icon, labeled bool, panel dockPanel) {
	button := toolbarIcon(label, icon, labeled).Tooltip(tr(label))
	if w.dock.open == panel {
		markOpen(button)
	}
	if button.Clicked() {
		ui.After(func() { w.toggleDock(panel) })
	}
}

// markOpen puts a dot under a button of the toolbar whose panel or page is open.
func markOpen(button ui.Box) {
	button.Background(accent).DrawOver(func(d *ui.DrawContext) {
		r := d.Rect
		d.Canvas.Rounded(gfx.Rect{X: r.X + r.Width/2 - 1.5, Y: r.Y + r.Height - 6, Width: 3, Height: 3}, 1.5, primaryInk)
	})
}

func (d *dock) declarePanel(w *workspace) {
	switch d.open {
	case historyDock:
		d.history.declare(w)
	case libraryDock:
		w.library.panel.declare(w)
	case aiDock:
		w.ai.panel.declare(w)
	case bookmarksDock:
		d.bookmarks.declare(w)
	}
}

// resize is the width of the panel. The splitter keeps the width of the page, which is
// the one to change when the window does.
func (d *dock) resize() float32 {
	moved := d.split.Dragging() || d.split.ID != (gfx.ID{}) && ui.Canvas().Focused() == d.split.ID
	if moved {
		d.width = d.split.Span - d.split.Pos
	}
	width := max(min(d.width, d.room-dockMin), dockMin)
	if !d.split.Dragging() {
		d.split.Pos = d.room - width
	}
	return width
}

func drawDockEdge(c *ui.DrawContext) {
	c.Canvas.Fill(gfx.Rect{X: c.Rect.X, Y: c.Rect.Y, Width: 1, Height: c.Rect.Height}, hairline)
}

func drawDockHandle(c *ui.DrawContext, state gfx.State) {
	r, dots := c.Rect, mutedInk.WithAlpha(0.75)
	if state.Hovered || state.Pressed {
		c.Canvas.Fill(gfx.Rect{X: r.X, Y: r.Y, Width: splitterThickness, Height: r.Height}, ring)
		dots = ring
	}
	if state.Pressed {
		dots = primaryInk
	}
	drawDockEdge(c)
	for i := range 3 {
		c.Canvas.Rounded(gfx.Rect{X: r.X, Y: r.Y + r.Height/2 - 1.5 + float32(i)*5, Width: 3, Height: 3}, 1.5, dots)
	}
}
