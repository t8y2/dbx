package main

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/hovercard"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const tabBarHeight = 36

// The lines around a tab: the foreground mixed into the border, as appTabBar.css does.
var tabLine, tabLineHover, tabLineActive gfx.Color

var _ = themed(func(pick shades) {
	tabLine = pick(gfx.RGB(194, 194, 194), gfx.RGB(72, 72, 75))
	tabLineHover = pick(gfx.RGB(160, 160, 160), gfx.RGB(100, 100, 103))
	tabLineActive = pick(gfx.RGB(127, 127, 127), gfx.RGB(127, 128, 131))
})

var (
	queryIconColor = gfx.RGB(81, 162, 255)
	tableIconColor = gfx.RGB(0, 201, 80)
	busyIconColor  = gfx.RGB(21, 93, 252)
)

// tabStrip is what the tab bar of a group keeps between paints.
type tabStrip struct {
	pinned, regular tabScroller
	reveal          tabPage              // scrolled into view when it is next laid out
	folded          map[string]bool      // the tab groups whose tabs are not shown, by ID
	headings        map[gfx.ID]*tabGroup // the tab groups by what a drag holds them at

	organizing, listing bool
	query               string
}

// tabScroller is a row of tabs that is moved sideways when it is longer than its room.
type tabScroller struct {
	view      gfx.Rect // the part that is seen
	overflows bool
	grab      float32 // where on the scrollbar's thumb a drag holds it
	scrolling bool
}

// tabDrag is the tab on its way to another place, which can be in another group.
type tabDrag struct {
	state ui.DragState
	after bool // it goes behind the tab under the pointer
}

// tabRename is the name being typed over a tab.
type tabRename struct {
	tab   tabPage
	name  ui.Field
	taken bool // the field has had the keyboard
}

// declareTabBar is the rows of tabs above or below the page of a group.
func (w *workspace) declareTabBar(group *editorGroup) {
	strip, rows := &group.strip, w.tabRows(group)
	strip.headings = map[gfx.ID]*tabGroup{}
	ui.Row().FillWidth().Height(tabBarHeight * float32(len(rows))).Shrink(0).Background(bar).EllipsisTooltip(false).Children(func() {
		organize := barButton(lucide.ListFilter, "Position, grouping, sorting").MarginSides(4, 4, 0, 4)
		if organize.Clicked() {
			strip.organizing = !strip.organizing
		}
		ui.Menu(organize, &strip.organizing, w.tabOrderMenu)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
			for i, row := range rows {
				ui.KeyInt(i)
				ui.Row().FillWidth().Height(tabBarHeight).Items(ui.Center).Children(func() {
					ui.Row().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(func() { w.declareTabs(group, row) })
					if i == 0 {
						w.declareTabActions(group)
					}
				})
			}
		})
	})
}

// declareTabActions is the end of the first row: a new query, and the list of the tabs
// that do not fit.
func (w *workspace) declareTabActions(group *editorGroup) {
	strip := &group.strip
	if barButton(lucide.FilePlus2, "New Query").Clicked() {
		w.focusGroup(group)
		w.newQuery()
	}
	// Its place is kept while everything fits, so the strip does not change width with what
	// it is measured by.
	if !strip.pinned.overflows && !strip.regular.overflows {
		ui.Slot().Size(28, 28).Shrink(0)
		return
	}
	list := barButton(lucide.ChevronDown, "Open tabs")
	if list.Clicked() {
		strip.listing, strip.query = !strip.listing, ""
	}
	ui.Popover(list, &strip.listing, ui.PopoverSpec{Align: ui.End, Width: 247, Padding: 4}, func() {
		ui.Column().FillWidth().Children(func() { w.declareTabList(group) })
	})
}

// barButton is an icon button of the tab bar.
func barButton(icon gfx.Icon, label string) ui.Box {
	button := ui.ButtonBase(tr(label)).Size(28, 28).Shrink(0).Radius(6).Border(1, gfx.Color{}).Tooltip(tr(label)).
		Hover(ui.Look{}.Background(muted).Border(hairline))
	tint := mutedInk
	if button.State().Hovered {
		tint = ink
	}
	return button.Children(func() { ui.Icon(icon).Size(16, 16).Color(tint) })
}

func (w *workspace) declareTabs(group *editorGroup, row tabRow) {
	scroller := &group.strip.regular
	if row.pinned {
		scroller = &group.strip.pinned
	}
	var act func()
	area := ui.Scroll().Basis(0).Grow(1).FillHeight().WheelSideways()
	area.Draw(func(d *ui.DrawContext) { scroller.view = d.Rect }).Children(func() {
		ui.Row().Height(tabBarHeight).DrawOver(func(d *ui.DrawContext) { w.drawGroupDrop(d, group, row.pinned) }).Children(func() {
			for _, entry := range row.entries {
				switch {
				case group.strip.hidden(entry):
				case entry.tab == nil:
					ui.Key(entry.group.id)
					w.declareTabGroup(group, entry.group)
				default:
					ui.KeyInt(entry.tab.head().id)
					if do := w.declareTab(group, entry, scroller, area.ScrollState()); do != nil {
						act = do
					}
				}
			}
			if !row.pinned && group == w.group() {
				w.declareAsideTabs()
			}
		})
	})
	scroller.declareBar(area.ScrollState())
	if act != nil {
		act()
	}
}

// declareTab shows one tab and returns what the user asked of it.
func (w *workspace) declareTab(group *editorGroup, entry tabEntry, scroller *tabScroller, scroll *ui.ScrollState) (act func()) {
	tab, drag := entry.tab, &w.tabDrag
	connection, hit := w.connection(tab.place().ConnectionID), ui.ID()
	shown := tab == group.active && !w.aside()
	look := tabLook{shown: shown, bottom: w.panes.layout.TabsAtBottom, color: tabColor(connection, tab.place().ConnectionID)}
	look.chosen = connection != nil && connection.Color != ""
	if entry.group != nil {
		look.grouped, look.color = true, entry.group.color
	}
	tab.head().hit = hit
	pill := ui.Row().Height(tabBarHeight).Shrink(0).PadX(8.5).Gap(4).Items(ui.Center).
		HitWith(hit, fullTitle(tab), gfx.HitOptions{Role: gfx.RoleTab, Selected: shown})
	if limit := w.panes.layout.TabMaxWidth; limit > 0 {
		pill.MaxWidth(limit)
	}
	if w.panes.layout.TabSort == manualOrder {
		pill.DragSource(&drag.state).DropTarget(&drag.state, nil, w.dropTab)
		if entry.group != nil {
			pill.DropTarget(&w.groupDrag.state, nil, w.dropTabGroup)
		}
	}
	dragged, over := drag.state.Source() == hit && drag.state.Dragging(), drag.state.Target() == hit
	if dragged {
		pill.Opacity(0.4)
	}
	pill.Draw(func(d *ui.DrawContext) {
		if group.strip.reveal == tab {
			group.strip.reveal = nil
			revealAcross(d.Canvas, scroll, scroller.view, d.Rect)
		}
		look.draw(d)
		if over && !dragged {
			drag.after = drag.state.At().X >= d.Rect.X+d.Rect.Width/2
			edge := gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 3, Height: d.Rect.Height}
			if drag.after {
				edge.X += d.Rect.Width - 3
			}
			d.Canvas.Fill(edge, ring)
		}
	})
	pill.Children(func() {
		w.declareTabIcon(tab)
		if w.renaming.tab == tab {
			w.declareTabName()
		} else {
			declareTabTitle(tab, 12)
			if connection != nil {
				if on, _ := connection.production(tab.place().Database); on {
					productionMark()
				}
			}
		}
		if tab.head().pinned {
			unpin := tabButton("Unpin Tab").Tooltip(tr("Unpin Tab"))
			unpin.Children(func() { declarePin(12, primaryInk) })
			if unpin.Clicked() {
				act = func() { w.pinTab(tab, false) }
			}
		}
		if !shown {
			ui.Slot().Size(16, 16).Shrink(0)
		} else if closeButton("Close Tab", ink).Clicked() {
			act = func() { w.closeTabs([]tabPage{tab}) }
		}
	})
	if w.renaming.tab != tab && !drag.state.Dragging() {
		w.describeTab(tab, pill)
	}
	ui.ContextMenu(pill, func(menu *ui.MenuItems) { w.tabMenu(menu, tab) })
	if event, ok := ui.Canvas().PointerOn(hit); ok && event.Kind == gfx.PointerDown && event.Button == gfx.PointerButtonMiddle {
		return func() { w.closeTabs([]tabPage{tab}) }
	}
	if act == nil && pill.Clicked() {
		rename := pill.DoubleClicked()
		return func() {
			w.activate(tab)
			if rename {
				w.startRename(tab)
			}
		}
	}
	return act
}

// declareTabIcon is the kind of a tab, or that it waits for the database.
func (w *workspace) declareTabIcon(tab tabPage) {
	if query, ok := tab.(*queryTab); ok && query.busy && query.table == nil {
		ui.Spinner().Size(14, 14).Color(busyIconColor)
		return
	}
	icon, tint := tab.icon()
	ui.Icon(icon).Size(14, 14).Color(tint)
}

// pinFace is the inside of the pin, which only filled in stands for a pinned tab.
var pinFace = func() gfx.Icon { icon := lucide.Pin; icon.Stroke = 0; return icon }()

func declarePin(size float32, tint gfx.Color) {
	ui.Stack().Size(size, size).Shrink(0).Children(func() {
		ui.Icon(pinFace).Size(size, size).Color(tint)
		ui.Icon(lucide.Pin).Size(size, size).Color(tint)
	})
}

// tabLook is what the outside of a tab shows.
type tabLook struct {
	shown   bool
	bottom  bool // it hangs under the page
	grouped bool // color is that of its tab group, and else of its connection
	chosen  bool // the user gave the connection its color
	color   gfx.Color
}

func (t tabLook) draw(d *ui.DrawContext) {
	r, c := d.Rect, d.Canvas
	hovered := d.State.Hovered
	switch {
	case t.shown && t.grouped:
		c.Fill(r, d.Fade(paper))
		c.FillGradient(r, 0, 180, []gfx.GradientStop{gfx.Stop(0, d.Fade(t.color.WithAlpha(0))), gfx.Stop(1, d.Fade(t.color.WithAlpha(0.12)))})
	case t.shown:
		c.Fill(r, d.Fade(t.color.WithAlpha(0.24)))
	case t.chosen && !t.grouped && hovered:
		c.Fill(r, d.Fade(t.color.WithAlpha(0.14)))
	case t.chosen && !t.grouped:
		c.Fill(r, d.Fade(t.color.WithAlpha(0.07)))
	case hovered:
		c.Fill(r, d.Fade(ink.WithAlpha(0.08)))
	}
	line := tabLine
	if t.shown {
		line = tabLineActive
	} else if hovered {
		line = tabLineHover
	}
	line = d.Fade(line)
	bottom := gfx.Rect{X: r.X, Y: r.Y + r.Height - 1, Width: r.Width, Height: 1}
	c.Fill(bottom, line)
	if !t.shown || t.grouped || t.bottom {
		c.Fill(gfx.Rect{X: r.X, Y: r.Y, Width: 1, Height: r.Height}, line)
		c.Fill(gfx.Rect{X: r.X + r.Width - 1, Y: r.Y, Width: 1, Height: r.Height}, line)
	}
	if t.bottom {
		c.Fill(gfx.Rect{X: r.X, Y: r.Y, Width: r.Width, Height: 1}, line)
	}
	switch {
	case t.grouped && t.shown:
		c.Rounded(gfx.Rect{X: r.X, Y: r.Y + r.Height - 2.5, Width: r.Width, Height: 2.5}, 1.25, d.Fade(t.color))
	case t.grouped:
		under := gfx.Rect{X: r.X, Y: r.Y + r.Height - 1.5, Width: r.Width, Height: 2}
		if t.bottom {
			under.Y = r.Y - 0.5
		}
		c.Fill(under, d.Fade(t.color.WithAlpha(0.3)))
	case t.shown:
		c.Fill(gfx.Rect{X: r.X + 1, Y: bottom.Y - 2, Width: r.Width - 2, Height: 2}, d.Fade(ink.WithAlpha(0.72)))
	}
}

// declareTabTitle is a tab's name with its number and, for SQL that was changed, the
// star and the slant.
func declareTabTitle(tab tabPage, size float32) {
	changed := tab.changed()
	text := func(value string) ui.Box {
		title := ui.Text(value).FontSize(size).Color(ink).MarginBottom(2)
		if changed {
			return title.Bold().Italic()
		}
		if size < 14 {
			title.Weight(gfx.WeightMedium)
		}
		return title
	}
	if changed {
		ui.Text("*").FontSize(13).Bold().Color(ink).Width(8).TextCenter().Shrink(0).MarginTop(4).MarginRight(-2)
	}
	text(tab.baseTitle()).Ellipsis()
	if suffix := tabSuffix(tab); suffix != "" {
		text(suffix).Shrink(0).MarginLeft(1)
	}
}

func closeButton(label string, tint gfx.Color) ui.Box {
	return tabButton(label).Children(func() { ui.Icon(lucide.X).Size(12, 12).Color(tint) })
}

// tabButton is a button on a tab.
func tabButton(label string) ui.Box {
	return ui.ButtonBase(tr(label)).Size(16, 16).Shrink(0).Items(ui.Center).Justify(ui.Center).Radius(6).
		Hover(ui.Look{}.Background(mutedInk.WithAlpha(0.2)))
}

// describeTab is the card under a tab the pointer rests on.
func (w *workspace) describeTab(tab tabPage, pill ui.Box) {
	lines := slices.DeleteFunc(tab.facts(), func(line [2]string) bool { return line[1] == "" })
	card := &hovercard.Card{
		Anchor: pill, Offset: 10,
		Body: func() {
			ui.Column().Margin(-8).Gap(4).Children(func() {
				for _, line := range lines {
					ui.Row().Gap(8).Children(func() {
						ui.Text(tr(line[0])).FontSize(12).LineHeight(20).Color(mutedInk).Width(66).Shrink(0)
						ui.Text(line[1]).FontSize(12).LineHeight(20).Color(ink).Mono().Ellipsis()
					})
				}
			})
		},
	}
	hovercard.View(fullTitle(tab), card.Width(204).Delays(300*time.Millisecond, 0))
}

// revealAcross scrolls a strip as little as shows all of r.
func revealAcross(canvas *gfx.Canvas, scroll *ui.ScrollState, view, r gfx.Rect) {
	switch {
	case r.X < view.X:
		scroll.ScrollToX(scroll.OffsetX + r.X - view.X)
	case r.X+r.Width > view.X+view.Width:
		scroll.ScrollToX(scroll.OffsetX + r.X + r.Width - view.X - view.Width)
	default:
		return
	}
	canvas.RequestFrame()
}

// declareBar is the thin scrollbar over a strip that is longer than its room, while
// the pointer is on the t.
func (t *tabScroller) declareBar(scroll *ui.ScrollState) {
	if overflows := scroll.MaxX() > 0.5; overflows != t.overflows {
		t.overflows = overflows
		ui.Canvas().RequestFrame()
	}
	if !t.overflows || !t.scrolling && !ui.CurrentPage().PointerOver(t.view) {
		return
	}
	id := ui.ID()
	bar := ui.Row().Absolute().Left(0).Top(0).Right(0).Height(6).Hit(id, tr("Scroll tabs"))
	bar.Draw(func(d *ui.DrawContext) {
		r := d.Rect
		thumb := gfx.Rect{Y: r.Y, Width: max(r.Width*scroll.ViewportWidth/scroll.ContentWidth, 20), Height: 2}
		room := r.Width - thumb.Width
		thumb.X = r.X + room*scroll.OffsetX/scroll.MaxX()
		if event, ok := d.Canvas.PointerOn(id); ok {
			switch event.Kind {
			case gfx.PointerDown:
				t.scrolling, t.grab = true, thumb.Width/2
				if event.X >= thumb.X && event.X < thumb.X+thumb.Width {
					t.grab = event.X - thumb.X
				}
			case gfx.PointerUp:
				t.scrolling = false
			}
			if event.Captured || event.Kind == gfx.PointerDown {
				scroll.ScrollToX((event.X - t.grab - r.X) / room * scroll.MaxX())
			}
			d.Canvas.Consume()
		}
		shade := ink.WithAlpha(0.3)
		if d.State.Hovered || t.scrolling {
			thumb.Height, shade = 5, ink.WithAlpha(0.52)
		}
		d.Canvas.Rounded(gfx.Rect{X: r.X, Y: r.Y, Width: r.Width, Height: 2}, 1, ink.WithAlpha(0.08))
		d.Canvas.Rounded(thumb, thumb.Height/2, shade)
	})
}

// declareTabGhost is the name that follows the pointer while a tab or a group is dragged.
func (w *workspace) declareTabGhost() {
	if drag := &w.tabDrag.state; drag.Dragging() {
		for _, tab := range w.tabs {
			if tab.head().hit == drag.Source() {
				declareGhost(drag.At(), fullTitle(tab), 200)
			}
		}
	}
	if drag := &w.groupDrag.state; drag.Dragging() {
		if _, group := w.dragged(); group != nil {
			declareGhost(drag.At(), fmt.Sprintf("%s (%d)", group.label(), len(group.tabs)), 220)
		}
	}
}

func declareGhost(pointer gfx.Point, text string, most float32) {
	width := min(ui.Canvas().TextWidthStyle(text, gfx.TextStyle{Size: 12})+26, most)
	at := gfx.Rect{X: pointer.X + 8, Y: pointer.Y - 14, Width: width, Height: 28}
	ui.Overlay(ui.OverlaySpec{Band: ui.LayerDrag, Bounds: at}).Children(func() {
		ui.Row().Fill().PadX(12).Items(ui.Center).Radius(10).Background(paper).Border(1, hairline).Shadow(ui.ShadowMD).Opacity(0.9).
			Children(func() { ui.Text(text).FontSize(12).Color(ink).Ellipsis() })
	})
}

func (w *workspace) dropTab(source, target gfx.ID) {
	var tab, beside tabPage
	for _, other := range w.tabs {
		switch other.head().hit {
		case source:
			tab = other
		case target:
			beside = other
		}
	}
	if tab == nil {
		return
	}
	if beside != nil {
		w.moveTab(tab, beside, w.tabDrag.after)
		return
	}
	for _, group := range w.groups {
		if group.hit == target {
			w.moveToGroup(tab, group)
			return
		}
	}
}

func (w *workspace) startRename(tab tabPage) {
	if tab.kind() != queryKind {
		return // it is named after what it shows
	}
	w.renaming = tabRename{tab: tab}
	name := tab.baseTitle()
	w.renaming.name.SetText(name)
	if dot := strings.LastIndexByte(name, '.'); dot > 0 {
		name = name[:dot] // the ending of a file is seldom what changes
	}
	w.renaming.name.Select(0, len([]rune(name)))
}

// declareTabName is the field a tab is renamed in: Enter and leaving it keep the name,
// Escape does not.
func (w *workspace) declareTabName() {
	r := &w.renaming
	width := ui.Canvas().TextWidthStyle(r.name.Text(), gfx.TextStyle{Size: 12})
	field := ui.TextFieldBase(&r.name, tr("Rename Tab"), "").
		Size(max(width+20, 80), 20).PadX(6).FontSize(12).Radius(6).Background(paper).Border(1, ring).AutoFocus()
	focused := field.State().Focused
	left := r.taken && !focused
	r.taken = r.taken || focused
	if field.Shortcut(0, "escape") {
		r.tab = nil
		return
	}
	if field.Submitted() || left {
		if name := strings.TrimSpace(r.name.Text()); name != "" {
			w.renameTab(r.tab, name)
		}
		r.tab = nil
		ui.Canvas().RequestFrame()
	}
}

// declareTabList is the list of all tabs behind a strip that does not show them all.
func (w *workspace) declareTabList(group *editorGroup) {
	strip := &group.strip
	ui.TextField(&strip.query, tr("Search open tabs..."), tr("Search open tabs...")).Icon(lucide.Search).MarginX(4).AutoFocus()
	ui.Slot().FillWidth().Height(1).MarginY(4).Background(hairline)
	var found []tabPage
	for _, tab := range w.tabsOf(group) {
		if strings.Contains(strings.ToLower(fullTitle(tab)), strings.ToLower(strings.TrimSpace(strip.query))) {
			found = append(found, tab)
		}
	}
	if len(found) == 0 {
		ui.Text(tr("No matching tabs")).FontSize(14).Color(mutedInk).FillWidth().TextCenter().PadY(16)
		return
	}
	var act func()
	ui.Scroll().MaxHeight(448).FillWidth().Children(func() {
		for _, tab := range found {
			ui.KeyInt(tab.head().id)
			row := ui.Row().FillWidth().Height(34).Shrink(0).PadX(6).Gap(8).Items(ui.Center).Radius(6).
				Hit(ui.ID(), fullTitle(tab)).Hover(ui.Look{}.Background(accent))
			if tab == group.active {
				row.Background(accent.WithAlpha(0.7))
			}
			ui.ContextMenu(row, func(menu *ui.MenuItems) { w.tabMenu(menu, tab) })
			row.Children(func() {
				w.declareTabIcon(tab)
				ui.Row().Basis(0).Grow(1).Gap(4).Items(ui.Center).Children(func() { declareTabTitle(tab, 14) })
				if tab.head().pinned {
					declarePin(12, primaryInk)
				}
				if closeButton("Close Tab", mutedInk).Clicked() {
					act = func() { w.closeTabs([]tabPage{tab}) }
				}
			})
			if act == nil && row.Clicked() {
				act = func() { w.activate(tab); strip.listing = false }
			}
		}
	})
	if act != nil {
		act()
	}
}
