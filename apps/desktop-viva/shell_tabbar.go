package main

import (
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
)

// tabStrip is what the tab bar keeps between paints.
type tabStrip struct {
	view      gfx.Rect  // the part of the strip that is seen
	reveal    *queryTab // scrolled into view when it is next laid out
	overflows bool
	grab      float32 // where on the scrollbar's thumb a drag holds it
	scrolling bool

	drag      ui.DragState
	dropAfter bool

	organizing, listing bool
	query               string

	renaming  *queryTab
	name      ui.Field
	nameTaken bool // the name field has had the keyboard
}

func (tab *queryTab) icon() (gfx.Icon, gfx.Color) {
	switch {
	case tab.table == nil:
		return lucide.FileCode, queryIconColor
	case tab.table.structure != nil:
		return lucide.PencilRuler, queryIconColor
	}
	return lucide.Table, tableIconColor
}

// declareTabBar is the row of open tabs above the active one.
func (w *workspace) declareTabBar() {
	strip := &w.tabStrip
	ui.Row().FillWidth().Height(tabBarHeight).Shrink(0).Items(ui.Center).Background(bar).Children(func() {
		organize := barButton(lucide.ListFilter, "Position, grouping, sorting").MarginX(4)
		if organize.Clicked() {
			strip.organizing = !strip.organizing
		}
		ui.Menu(organize, &strip.organizing, w.tabOrderMenu)
		ui.Row().Basis(0).Grow(1).FillHeight().Children(w.declareTabs)
		if barButton(lucide.FilePlus2, "New Query").Clicked() {
			w.newQuery()
		}
		// Its place is kept while everything fits, so the strip does not change width
		// with what it is measured by.
		if !strip.overflows {
			ui.Slot().Size(28, 28)
			return
		}
		list := barButton(lucide.ChevronDown, "Open tabs")
		if list.Clicked() {
			strip.listing, strip.query = !strip.listing, ""
		}
		ui.Popover(list, &strip.listing, ui.PopoverSpec{Align: ui.End, Width: 247, Padding: 4}, func() {
			ui.Column().FillWidth().Children(w.declareTabList)
		})
	})
}

// barButton is an icon button of the tab bar.
func barButton(icon gfx.Icon, label string) ui.Box {
	button := ui.ButtonBase(label).Size(28, 28).Shrink(0).Radius(6).Border(1, gfx.Color{}).Tooltip(label).
		Hover(ui.Look{}.Background(muted).Border(hairline))
	tint := mutedInk
	if button.State().Hovered {
		tint = ink
	}
	return button.Children(func() { ui.Icon(icon).Size(16, 16).Color(tint) })
}

func (w *workspace) declareTabs() {
	strip := &w.tabStrip
	var act func()
	area := ui.Scroll().Basis(0).Grow(1).FillHeight().WheelSideways()
	area.Draw(func(d *ui.DrawContext) { strip.view = d.Rect }).Children(func() {
		ui.Row().Height(tabBarHeight).Children(func() {
			for _, tab := range w.shownTabs() {
				ui.KeyInt(tab.id)
				if do := w.declareTab(tab, area.ScrollState()); do != nil {
					act = do
				}
			}
			if w.settings.open {
				w.declareSettingsTab()
			}
		})
	})
	w.declareTabScrollbar(area.ScrollState())
	w.declareTabGhost()
	if act != nil {
		act()
	}
}

// declareTab shows one tab and returns what the user asked of it.
func (w *workspace) declareTab(tab *queryTab, scroll *ui.ScrollState) (act func()) {
	strip := &w.tabStrip
	shown, color := tab == w.tab() && !w.settings.front, tabColor(w.connection(tab.at.ConnectionID), tab.at.ConnectionID)
	chosen := w.connection(tab.at.ConnectionID) != nil && w.connection(tab.at.ConnectionID).Color != ""
	tab.hit = ui.ID()
	pill := ui.Row().Height(tabBarHeight).Shrink(0).PadX(8.5).Gap(4).Items(ui.Center).
		HitWith(tab.hit, tab.fullTitle(), gfx.HitOptions{Role: gfx.RoleTab, Selected: shown})
	if limit := w.panes.layout.TabMaxWidth; limit > 0 {
		pill.MaxWidth(limit)
	}
	if w.panes.layout.TabSort == manualOrder {
		pill.DragSource(&strip.drag).DropTarget(&strip.drag, nil, w.dropTab)
	}
	dragged, over := strip.drag.Source() == tab.hit && strip.drag.Dragging(), strip.drag.Target() == tab.hit
	if dragged {
		pill.Opacity(0.4)
	}
	pill.Draw(func(d *ui.DrawContext) {
		if strip.reveal == tab {
			strip.reveal = nil
			revealAcross(d.Canvas, scroll, strip.view, d.Rect)
		}
		drawTab(d, shown, chosen, color)
		if over && !dragged {
			strip.dropAfter = strip.drag.At().X >= d.Rect.X+d.Rect.Width/2
			edge := gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 3, Height: d.Rect.Height}
			if strip.dropAfter {
				edge.X += d.Rect.Width - 3
			}
			d.Canvas.Fill(edge, ring)
		}
	})
	pill.Children(func() {
		icon, tint := tab.icon()
		ui.Icon(icon).Size(14, 14).Color(tint)
		if strip.renaming == tab {
			w.declareTabName()
		} else {
			declareTabTitle(tab, 12)
		}
		if !shown {
			ui.Slot().Size(16, 16).Shrink(0)
		} else if closeButton("Close Tab", ink).Clicked() {
			act = func() { w.closeTabs([]*queryTab{tab}) }
		}
	})
	if strip.renaming != tab && !strip.drag.Dragging() {
		w.describeTab(tab, pill)
	}
	ui.ContextMenu(pill, func(menu *ui.MenuItems) { w.tabMenu(menu, tab) })
	if event, ok := ui.Canvas().PointerOn(tab.hit); ok && event.Kind == gfx.PointerDown && event.Button == gfx.PointerButtonMiddle {
		return func() { w.closeTabs([]*queryTab{tab}) }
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

func drawTab(d *ui.DrawContext, shown, chosen bool, color gfx.Color) {
	r, c := d.Rect, d.Canvas
	hovered := d.State.Hovered
	bottom := gfx.Rect{X: r.X, Y: r.Y + r.Height - 1, Width: r.Width, Height: 1}
	switch {
	case shown:
		c.Fill(r, d.Fade(color.WithAlpha(0.24)))
		c.Fill(gfx.Rect{X: r.X + 1, Y: bottom.Y - 2, Width: r.Width - 2, Height: 2}, d.Fade(ink.WithAlpha(0.72)))
		c.Fill(bottom, d.Fade(tabLineActive))
		return
	case chosen && hovered:
		c.Fill(r, d.Fade(color.WithAlpha(0.14)))
	case chosen:
		c.Fill(r, d.Fade(color.WithAlpha(0.07)))
	case hovered:
		c.Fill(r, d.Fade(ink.WithAlpha(0.08)))
	}
	line := tabLine
	if hovered {
		line = tabLineHover
	}
	line = d.Fade(line)
	c.Fill(bottom, line)
	c.Fill(gfx.Rect{X: r.X, Y: r.Y, Width: 1, Height: r.Height}, line)
	c.Fill(gfx.Rect{X: r.X + r.Width - 1, Y: r.Y, Width: 1, Height: r.Height}, line)
}

// declareTabTitle is a tab's name with its number and, for SQL that was changed, the
// star and the slant. So does a table whose changes were not applied.
func declareTabTitle(tab *queryTab, size float32) {
	changed := tab.sqlChanged() || tab.table != nil && tab.table.structure != nil && tab.table.structure.changed()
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
	if suffix := tab.suffix(); suffix != "" {
		text(suffix).Shrink(0).MarginLeft(1)
	}
}

func closeButton(label string, tint gfx.Color) ui.Box {
	return ui.ButtonBase(label).Size(16, 16).Shrink(0).Radius(6).Hover(ui.Look{}.Background(mutedInk.WithAlpha(0.2))).
		Children(func() { ui.Icon(lucide.X).Size(12, 12).Color(tint) })
}

// describeTab is the card under a tab the pointer rests on.
func (w *workspace) describeTab(tab *queryTab, pill ui.Box) {
	name := tab.at.ConnectionID
	if connection := w.connection(name); connection != nil {
		name = connection.Name
	}
	var lines [][2]string
	line := func(label, value string) {
		if value != "" {
			lines = append(lines, [2]string{label, value})
		}
	}
	if tab.table == nil {
		line("Title:", tab.title)
	}
	line("Connection:", name)
	line("Database:", tab.at.Database)
	if tab.at.Schema != tab.at.Database {
		line("Schema:", tab.at.Schema)
	}
	if tab.table != nil {
		line("Table:", tab.table.object.Name)
	}
	card := &hovercard.Card{
		Anchor: pill, Offset: 10,
		Body: func() {
			ui.Column().Margin(-8).Gap(4).Children(func() {
				for _, line := range lines {
					ui.Row().Gap(8).Children(func() {
						ui.Text(line[0]).FontSize(12).LineHeight(20).Color(mutedInk).Width(66).Shrink(0)
						ui.Text(line[1]).FontSize(12).LineHeight(20).Color(ink).Mono().Ellipsis()
					})
				}
			})
		},
	}
	hovercard.View(tab.fullTitle(), card.Width(204).Delays(300*time.Millisecond, 0))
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

// declareTabScrollbar is the thin bar over a strip that is longer than its room, while
// the pointer is on the strip.
func (w *workspace) declareTabScrollbar(scroll *ui.ScrollState) {
	strip := &w.tabStrip
	if overflows := scroll.MaxX() > 0.5; overflows != strip.overflows {
		strip.overflows = overflows
		ui.Canvas().RequestFrame()
	}
	if !strip.overflows || !strip.scrolling && !ui.CurrentPage().PointerOver(strip.view) {
		return
	}
	id := ui.ID()
	bar := ui.Row().Absolute().Left(0).Top(0).Right(0).Height(6).Hit(id, "Scroll tabs")
	bar.Draw(func(d *ui.DrawContext) {
		r := d.Rect
		thumb := gfx.Rect{Y: r.Y, Width: max(r.Width*scroll.ViewportWidth/scroll.ContentWidth, 20), Height: 2}
		room := r.Width - thumb.Width
		thumb.X = r.X + room*scroll.OffsetX/scroll.MaxX()
		if event, ok := d.Canvas.PointerOn(id); ok {
			switch event.Kind {
			case gfx.PointerDown:
				strip.scrolling, strip.grab = true, thumb.Width/2
				if event.X >= thumb.X && event.X < thumb.X+thumb.Width {
					strip.grab = event.X - thumb.X
				}
			case gfx.PointerUp:
				strip.scrolling = false
			}
			if event.Captured || event.Kind == gfx.PointerDown {
				scroll.ScrollToX((event.X - strip.grab - r.X) / room * scroll.MaxX())
			}
			d.Canvas.Consume()
		}
		shade := ink.WithAlpha(0.3)
		if d.State.Hovered || strip.scrolling {
			thumb.Height, shade = 5, ink.WithAlpha(0.52)
		}
		d.Canvas.Rounded(gfx.Rect{X: r.X, Y: r.Y, Width: r.Width, Height: 2}, 1, ink.WithAlpha(0.08))
		d.Canvas.Rounded(thumb, thumb.Height/2, shade)
	})
}

// declareTabGhost is the name that follows the pointer while a tab is dragged.
func (w *workspace) declareTabGhost() {
	drag := &w.tabStrip.drag
	if !drag.Dragging() {
		return
	}
	for _, tab := range w.tabs {
		if tab.hit != drag.Source() {
			continue
		}
		style := gfx.TextStyle{Size: 12}
		width := min(ui.Canvas().TextWidthStyle(tab.fullTitle(), style)+26, 200)
		at := gfx.Rect{X: drag.At().X + 8, Y: drag.At().Y - 14, Width: width, Height: 28}
		ui.Overlay(ui.OverlaySpec{Band: ui.LayerDrag, Bounds: at}).Children(func() {
			ui.Row().Fill().PadX(12).Items(ui.Center).Radius(10).Background(paper).Border(1, hairline).Shadow(ui.ShadowMD).Opacity(0.9).
				Children(func() { ui.Text(tab.fullTitle()).FontSize(12).Color(ink).Ellipsis() })
		})
	}
}

func (w *workspace) dropTab(source, target gfx.ID) {
	var tab, beside *queryTab
	for _, other := range w.tabs {
		switch other.hit {
		case source:
			tab = other
		case target:
			beside = other
		}
	}
	if tab != nil && beside != nil {
		w.moveTab(tab, beside, w.tabStrip.dropAfter)
	}
}

func (w *workspace) startRename(tab *queryTab) {
	if tab.table != nil {
		return // it is named after its table
	}
	strip := &w.tabStrip
	strip.renaming, strip.nameTaken = tab, false
	strip.name = ui.Field{}
	name := tab.title
	if name == "" {
		name = tab.baseTitle()
	}
	strip.name.SetText(name)
}

// declareTabName is the field a tab is renamed in: Enter and leaving it keep the name,
// Escape does not.
func (w *workspace) declareTabName() {
	strip := &w.tabStrip
	style := gfx.TextStyle{Size: 12}
	width := ui.Canvas().TextWidthStyle(strip.name.Text(), style)
	field := ui.TextFieldBase(&strip.name, "Rename Tab", "", ui.SelectAllOnFocus()).
		Size(max(width+20, 80), 20).PadX(6).FontSize(12).Radius(6).Background(paper).Border(1, ring).AutoFocus()
	focused := field.State().Focused
	left := strip.nameTaken && !focused
	strip.nameTaken = strip.nameTaken || focused
	if field.Shortcut(0, "escape") {
		strip.renaming = nil
		return
	}
	if field.Submitted() || left {
		if name := strings.TrimSpace(strip.name.Text()); name != "" {
			strip.renaming.title = name
			numberTabs(w.tabs)
		}
		strip.renaming = nil
		ui.Canvas().RequestFrame()
	}
}

// tabMenu is the context menu of a tab.
func (w *workspace) tabMenu(menu *ui.MenuItems, tab *queryTab) {
	menu.RowHeight(24)
	menu.FontSize(13)
	menu.WidthRange(300, 0)
	if tab.table == nil && menu.Item("Rename Tab").Icon(lucide.Pencil).Clicked() {
		w.startRename(tab)
	}
	if menu.Item("Duplicate Tab").Icon(lucide.Copy).Clicked() {
		w.duplicateTab(tab)
	}
	if menu.Item("Copy Tab Name").Icon(lucide.Copy).Clicked() {
		if err := ui.SetClipboardText(tab.fullTitle()); err != nil {
			w.toaster.Show("Copy failed: "+err.Error(), "", ui.ToastError)
		} else {
			w.toaster.Show("Copied", "", ui.ToastDefault)
		}
	}
	menu.Separator()
	if menu.Item("Reopen Closed Tab").Icon(lucide.RotateCcw).Keys(ui.Primary|gfx.ModifierShift, "t").Disabled(len(w.closed) == 0).Clicked() {
		w.reopenClosedTab()
	}
	if menu.Item("Close Tab").Icon(lucide.X).Clicked() {
		w.closeTabs([]*queryTab{tab})
	}
	menu.Sub("Close multiple tabs", func(menu *ui.MenuItems) {
		shown := w.shownTabs()
		index := 0
		for shown[index] != tab {
			index++
		}
		if menu.Item("Close Other Tabs").Icon(lucide.X).Clicked() {
			w.closeOtherTabs(tab)
		}
		if menu.Item("Close Tabs to the Left").Icon(lucide.X).Disabled(index == 0).Clicked() {
			w.closeTabs(shown[:index])
		}
		if menu.Item("Close Tabs to the Right").Icon(lucide.X).Disabled(index == len(shown)-1).Clicked() {
			w.closeTabs(shown[index+1:])
		}
		if menu.Item("Close All Tabs").Icon(lucide.X).Clicked() {
			w.closeTabs(shown)
		}
	}).Icon(lucide.X)
	menu.Separator()
	full := w.panes.layout.FullTabTitles
	label, icon := "Show Full Tab Titles", lucide.Maximize2
	if full {
		label, icon = "Shorten Tab Titles", lucide.Minimize2
	}
	if menu.Item(label).Icon(icon).Clicked() {
		w.keepLayout(func(l *layout) { l.FullTabTitles = !full })
		numberTabs(w.tabs)
	}
}

// tabOrderMenu is the part of the web client's tab organization menu that this client
// has: the order of the tabs and how wide they get.
func (w *workspace) tabOrderMenu(menu *ui.MenuItems) {
	menu.RowHeight(28)
	menu.Label("Sort by")
	for _, order := range []struct {
		sort  tabSort
		label string
		icon  gfx.Icon
	}{
		{manualOrder, "Manual order", lucide.ListOrdered}, {sortByCreation, "Creation time", lucide.Clock3},
		{sortByUse, "Recently used", lucide.Clock3}, {sortByTitle, "Tab name", lucide.ArrowDownAZ},
	} {
		if menu.Item(order.label).Icon(order.icon).Chosen(w.panes.layout.TabSort == order.sort).Toggled() {
			w.keepLayout(func(l *layout) { l.TabSort = order.sort })
		}
	}
	menu.Separator()
	menu.Label("Maximum tab width")
	for _, limit := range []struct {
		width float32
		label string
	}{{0, "Unlimited (adaptive)"}, {160, "Compact (160px)"}, {200, "Medium (200px)"}, {240, "Standard (240px)"}, {320, "Wide (320px)"}} {
		icon := lucide.FoldHorizontal
		if limit.width == 0 {
			icon = lucide.Maximize2
		}
		if menu.Item(limit.label).Icon(icon).Chosen(w.panes.layout.TabMaxWidth == limit.width).Toggled() {
			w.keepLayout(func(l *layout) { l.TabMaxWidth = limit.width })
		}
	}
}

// declareTabList is the list of all tabs behind a strip that does not show them all.
func (w *workspace) declareTabList() {
	strip := &w.tabStrip
	ui.TextField(&strip.query, "Search open tabs...", "Search open tabs...").Icon(lucide.Search).MarginX(4).AutoFocus()
	ui.Slot().FillWidth().Height(1).MarginY(4).Background(hairline)
	var found []*queryTab
	for _, tab := range w.tabs {
		if strings.Contains(strings.ToLower(tab.fullTitle()), strings.ToLower(strings.TrimSpace(strip.query))) {
			found = append(found, tab)
		}
	}
	if len(found) == 0 {
		ui.Text("No matching tabs").FontSize(14).Color(mutedInk).FillWidth().TextCenter().PadY(16)
		return
	}
	var act func()
	ui.Scroll().MaxHeight(448).FillWidth().Children(func() {
		for _, tab := range found {
			ui.KeyInt(tab.id)
			row := ui.Row().FillWidth().Height(34).Shrink(0).PadX(6).Gap(8).Items(ui.Center).Radius(6).
				Hit(ui.ID(), tab.fullTitle()).Hover(ui.Look{}.Background(accent))
			if tab == w.tab() {
				row.Background(accent.WithAlpha(0.7))
			}
			row.Children(func() {
				icon, tint := tab.icon()
				ui.Icon(icon).Size(14, 14).Color(tint)
				ui.Row().Basis(0).Grow(1).Gap(4).Items(ui.Center).Children(func() { declareTabTitle(tab, 14) })
				if closeButton("Close Tab", mutedInk).Clicked() {
					act = func() { w.closeTabs([]*queryTab{tab}) }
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
