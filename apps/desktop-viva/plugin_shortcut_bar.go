package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The places of the shortcuts of plugins: PluginShortcutBar.vue and PluginShortcutToolbar.vue.

const (
	shortcutRow  = 28  // of the list under the tree
	leastTree    = 120 // what that list leaves of the tree
	aroundShorts = 170 // the height of the window that is neither that list nor the tree
)

// shortcutState is what the places of the shortcuts remember.
type shortcutState struct {
	drag  ui.DragState
	after bool              // the pointer of a drag is in the far half of its target
	hits  map[gfx.ID]string // the shortcuts of this paint, by what can be dragged
	shown []string
	menu  bool
	over  int // icons of the toolbar that are in the menu for want of room

	rail     float32 // how high the rail is
	resizing bool
	from     float32 // where the pointer took the edge of the list
	start    float32
	height   float32
}

var listActive gfx.Color

var _ = themed(func(pick shades) { listActive = pick(gfx.RGB(235, 235, 235), gfx.RGB(36, 36, 36)) })

// declareShortcutRail is the rail of the shortcuts at a side of the window.
func (w *workspace) declareShortcutRail(side string) {
	s := w.pluginShortcutSettings()
	if !s.Enabled || !strings.HasPrefix(s.Position, side+"-") {
		return
	}
	all, shown := w.shortcutsShown(s)
	if len(all) == 0 {
		return
	}
	state := &w.plugins.shortcutBar
	ui.Key("plugin shortcuts " + side)
	rail := ui.Column().Width(40).Shrink(0).FillHeight().Background(muted.WithAlpha(muted.Alpha*0.3)).
		HitWith(ui.ID(), tr("Plugin shortcuts"), gfx.HitOptions{})
	rail.Draw(func(d *ui.DrawContext) {
		r := d.Rect
		if state.rail != r.Height {
			state.rail = r.Height
			d.Canvas.RequestFrame()
		}
		edge := gfx.Rect{X: r.X, Y: r.Y, Width: 1, Height: r.Height}
		if side == "left" {
			edge.X += r.Width - 1
		}
		d.Canvas.Fill(edge, hairline)
	})
	ui.ContextMenu(rail, func(menu *ui.MenuItems) { w.shortcutPlugins(menu, all, s) })
	tip := ui.TooltipLeft
	if side == "left" {
		tip = ui.TooltipRight
	}
	rail.Children(func() {
		ui.Scroll().Fill().Children(func() {
			column := ui.Column().FillWidth().Pad(4).Gap(4).Items(ui.Center)
			if strings.HasSuffix(s.Position, "-bottom") {
				column.MinHeight(state.rail).Justify(ui.End)
			}
			column.Children(func() {
				for _, entry := range shown {
					ui.Key(entry.id)
					active := w.shortcutActive(entry)
					button := w.shortcutButton(entry, 32, active, false).TooltipOn(tip)
					if active {
						button.DrawOver(func(d *ui.DrawContext) {
							d.Canvas.Rounded(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + d.Rect.Height/2 - 6, Width: 2, Height: 12}, 1, primaryInk)
						})
					}
				}
				if !s.SettingsEntry {
					return
				}
				ui.Key("settings")
				entry := ui.Column().Width(32).Shrink(0)
				if len(shown) > 0 {
					entry.PadTop(8).Draw(func(d *ui.DrawContext) {
						d.Canvas.Fill(gfx.Rect{X: d.Rect.X + 8, Y: d.Rect.Y, Width: d.Rect.Width - 16, Height: 1}, hairline.WithAlpha(hairline.Alpha*0.6))
					})
				}
				entry.Children(func() { w.shortcutSettingsButton(32, 16).TooltipOn(tip) })
			})
		})
	})
	w.declareShortcutGhost()
}

// shortcutButton is a shortcut, or the button of their settings, as an icon. It is dragged
// along the row or the column it is in.
func (w *workspace) shortcutButton(entry pluginShortcut, size float32, active, inRow bool) ui.Box {
	state := &w.plugins.shortcutBar
	button := ui.ButtonBase(entry.label).Size(size, size).Shrink(0).Center().Radius(6).Focus(focusLook())
	if !state.drag.Dragging() {
		button.Tooltip(entry.label) // a tip would cover where it goes
	}
	w.dragShortcut(button, entry.id, inRow)
	button.Draw(func(d *ui.DrawContext) {
		switch {
		case active:
			d.Canvas.RoundedBorder(d.Rect, 6, 1, primaryInk.WithAlpha(0.35), accent)
		case d.State.Hovered && !entry.disabled:
			d.Canvas.RoundedBorder(d.Rect, 6, 1, primaryInk.WithAlpha(0.4), paper.Mix(primaryInk, 0.14))
		}
	})
	if state.drag.Dragging() && state.drag.Source() == button.N().ID {
		button.Opacity(0.4)
	}
	button.Children(func() { w.pluginMark(entry.plugin.Manifest.ID, entry.icon, 16) })
	ui.ContextMenu(button, func(menu *ui.MenuItems) {
		menu.WidthRange(176, 240)
		w.shownSwitch(menu, entry.plugin.Manifest.ID, tr("Show in sidebar"))
	})
	if enabled(button, !entry.disabled).Clicked() {
		ui.After(func() { w.openShortcut(entry) })
	}
	return button
}

// dragShortcut lets a shortcut be moved to another place, and marks where it would go.
func (w *workspace) dragShortcut(box ui.Box, id string, inRow bool) {
	state := &w.plugins.shortcutBar
	hit := box.N().ID
	box.DragSource(&state.drag).DropTarget(&state.drag, nil, w.dropShortcut)
	if state.hits == nil {
		state.hits = map[gfx.ID]string{}
	}
	state.hits[hit] = id
	if !state.drag.Dragging() || state.drag.Target() != hit || state.drag.Source() == hit {
		return
	}
	box.DrawOver(func(d *ui.DrawContext) {
		r, at := d.Rect, state.drag.At()
		line := gfx.Rect{X: r.X, Y: r.Y - 3, Width: r.Width, Height: 2}
		if state.after = at.Y >= r.Y+r.Height/2; state.after {
			line.Y = r.Y + r.Height + 1
		}
		if inRow {
			line = gfx.Rect{X: r.X - 2, Y: r.Y + 2, Width: 2, Height: r.Height - 4}
			if state.after = at.X >= r.X+r.Width/2; state.after {
				line.X = r.X + r.Width
			}
		}
		d.Canvas.Fill(line, primaryInk)
	})
}

func (w *workspace) dropShortcut(source, target gfx.ID) {
	state := &w.plugins.shortcutBar
	from, to, after := state.hits[source], state.hits[target], state.after
	shown := slices.Clone(state.shown)
	w.storePluginShortcuts(func(s *pluginShortcutSettings) { s.Order = moveShortcut(s.Order, shown, from, to, after) }) // a drop comes between paints
}

// declareShortcutGhost is the name that follows the pointer while a shortcut is dragged.
func (w *workspace) declareShortcutGhost() {
	state := &w.plugins.shortcutBar
	if !state.drag.Dragging() {
		return
	}
	id := state.hits[state.drag.Source()]
	for _, entry := range w.plugins.shortcuts() {
		if entry.id == id {
			declareGhost(state.drag.At(), entry.label, 240)
		}
	}
}

func (w *workspace) shortcutSettingsButton(size, glyph float32) ui.Box {
	name := tr("Plugin settings")
	button := ui.ButtonBase(name).Size(size, size).Shrink(0).Center().Radius(6).Focus(focusLook()).Tooltip(name)
	button.Hover(ui.Look{}.Background(paper.Mix(primaryInk, 0.14)))
	button.Children(func() { ui.Icon(lucide.Settings2).Size(glyph, glyph).Color(ink) })
	if button.Clicked() {
		ui.After(w.openShortcutSettings)
	}
	return button
}

// shownSwitch is a row of a menu that keeps the shortcuts of a plugin in view or out of it.
func (w *workspace) shownSwitch(menu *ui.MenuItems, id, label string) {
	menu.ContentPage(28, func(ui.Rect) {
		on := !slices.Contains(w.pluginShortcutSettings().Hidden, id)
		ui.Row().FillWidth().Height(28).PadX(8).Gap(16).Items(ui.Center).Justify(ui.Between).Children(func() {
			ui.Text(label).FontSize(12).Color(ink).Ellipsis().MinWidth(0)
			if switchFor(label, &on, 28, 16).Changed() {
				w.showPlugin(id, on)
			}
		})
	})
}

// shortcutPlugins is the menu of the rail, which has every plugin with a shortcut.
func (w *workspace) shortcutPlugins(menu *ui.MenuItems, all []pluginShortcut, s pluginShortcutSettings) {
	menu.WidthRange(176, 280)
	var seen []string
	for _, entry := range all {
		if id := entry.plugin.Manifest.ID; !slices.Contains(seen, id) {
			seen = append(seen, id)
			w.shownSwitch(menu, id, entry.plugin.Manifest.Name)
		}
	}
}

// declareShortcutList is the shortcuts under the tree, as high as its edge was dragged.
func (w *workspace) declareShortcutList() {
	s := w.pluginShortcutSettings()
	if !s.Enabled || s.Position != underTree {
		return
	}
	all, shown := w.shortcutsShown(s)
	if len(all) == 0 {
		return
	}
	state := &w.plugins.shortcutBar
	ui.Key("plugin shortcuts")
	list := ui.Column().FillWidth().Shrink(0).HitWith(ui.ID(), tr("Plugin shortcuts"), gfx.HitOptions{})
	ui.ContextMenu(list, func(menu *ui.MenuItems) { w.shortcutPlugins(menu, all, s) })
	list.Children(func() {
		most := max(w.height-aroundShorts-leastTree, shortcutRow+8)
		fitting := func(height float32) float32 { return min(most, max(shortcutRow+8, height)) }
		height := s.ListHeight
		if height == 0 {
			height = float32(min(len(shown), 5)*shortcutRow + 8)
		}
		if state.resizing {
			height = state.height
		}
		height = fitting(height)
		if len(shown) > 0 {
			w.declareListEdge(height, fitting)
		}
		header := ui.Row().FillWidth().Height(32).Shrink(0).PadX(12).PadBottom(1).Gap(8).Items(ui.Center).Justify(ui.Between)
		header.Draw(func(d *ui.DrawContext) {
			r, line := d.Rect, hairline.WithAlpha(hairline.Alpha*0.6)
			d.Canvas.Fill(gfx.Rect{X: r.X, Y: r.Y + r.Height - 1, Width: r.Width, Height: 1}, line)
			if len(shown) == 0 {
				d.Canvas.Fill(gfx.Rect{X: r.X, Y: r.Y, Width: r.Width, Height: 1}, line)
			}
		})
		header.Children(func() {
			ui.Text(trIn("pluginPlatform.shortcutsHeading", "Plugins")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis().MinWidth(0)
			if s.SettingsEntry {
				w.shortcutSettingsButton(24, 14).TooltipOn(ui.TooltipTop)
			}
		})
		if len(shown) == 0 {
			return
		}
		ui.Scroll().FillWidth().Height(height).Shrink(0).Children(func() {
			ui.Column().FillWidth().Pad(4).Children(func() {
				for _, entry := range shown {
					ui.Key(entry.id)
					w.declareListShortcut(entry)
				}
			})
		})
	})
	w.declareShortcutGhost()
}

// declareListEdge is the edge of the list, which is dragged to make it higher or lower. A
// double click gives it the height of its entries again.
func (w *workspace) declareListEdge(height float32, fitting func(float32) float32) {
	state := &w.plugins.shortcutBar
	name := tr("Drag to resize; double-click for automatic height")
	id := ui.ID()
	edge := ui.Row().FillWidth().Height(6).Shrink(0).HitWith(id, name, gfx.HitOptions{Cursor: gfx.PointerCursorResizeVertical}).Tooltip(name)
	lit := edge.State().Hovered || state.resizing
	edge.Draw(func(d *ui.DrawContext) {
		if lit {
			d.Canvas.Fill(d.Rect, primaryInk.WithAlpha(0.3))
		}
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: d.Rect.Width, Height: 1}, hairline)
	})
	event, ok := ui.Canvas().PointerOn(id)
	if !ok {
		return
	}
	switch {
	case event.Kind == gfx.PointerDown && event.DoubleClick():
		state.resizing = false
		w.changePluginShortcuts(func(s *pluginShortcutSettings) { s.ListHeight = 0 })
	case event.Kind == gfx.PointerDown && event.Button == gfx.PointerButtonPrimary:
		state.resizing, state.from, state.start, state.height = true, event.Y, height, height
	case event.Kind == gfx.PointerUp && state.resizing:
		state.resizing = false
		if next := state.height; next != state.start {
			w.changePluginShortcuts(func(s *pluginShortcutSettings) { s.ListHeight = next })
		}
	case state.resizing && event.Captured:
		state.height = fitting(state.start + state.from - event.Y)
		ui.Canvas().RequestFrame()
	}
}

func (w *workspace) declareListShortcut(entry pluginShortcut) {
	active := w.shortcutActive(entry)
	row := ui.ButtonBase(entry.label).FillWidth().Height(shortcutRow).Shrink(0).PadX(8).Gap(8).Items(ui.Center).Focus(focusLook())
	if active {
		row.Background(listActive)
	} else if !entry.disabled {
		row.Hover(ui.Look{}.Background(connectionHover))
	}
	w.dragShortcut(row, entry.id, false)
	row.Children(func() {
		w.pluginMark(entry.plugin.Manifest.ID, entry.icon, 14)
		ui.Text(entry.label).FontSize(treeFontSize).Color(sidebarInk).Ellipsis().Basis(0).Grow(1).MinWidth(0)
		if active {
			ui.Row().Size(6, 6).Shrink(0).Radius(3).Background(connectedInk)
		}
	})
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		menu.WidthRange(176, 240)
		w.shownSwitch(menu, entry.plugin.Manifest.ID, tr("Show in sidebar"))
	})
	if enabled(row, !entry.disabled).Clicked() {
		ui.After(func() { w.openShortcut(entry) })
	}
}

// fitShortcutTools is told how much of the toolbar is unused. With none the icons may not
// fit, so one of them goes into the menu; it comes back when there is more than its room.
func (w *workspace) fitShortcutTools(unused float32, d *ui.DrawContext) {
	state, s := &w.plugins.shortcutBar, w.pluginShortcutSettings()
	shown := min(len(state.shown), s.ToolbarCount)
	over := min(state.over, shown)
	switch {
	case s.Position != beforeTools:
		over = 0
	case unused < 1 && over < shown:
		over++
	case unused > 32 && over > 0:
		over--
	}
	if over != state.over {
		state.over = over
		d.Canvas.RequestFrame()
	}
}

// declareShortcutTools is the shortcuts in the toolbar: a few icons, and a menu of the rest.
func (w *workspace) declareShortcutTools() {
	s := w.pluginShortcutSettings()
	if !s.Enabled || s.Position != beforeTools {
		return
	}
	_, shown := w.shortcutsShown(s)
	if len(shown) == 0 {
		return
	}
	ui.Key("plugin shortcuts")
	box := ui.Row().Height(32).Shrink(0).PadX(3).Gap(2).Items(ui.Center).Radius(6).
		Border(1, hairline.WithAlpha(hairline.Alpha*0.7)).Background(paper.WithAlpha(0.8))
	box.Children(func() {
		count := max(min(len(shown), s.ToolbarCount)-w.plugins.shortcutBar.over, 0)
		for _, entry := range shown[:count] {
			ui.Key(entry.id)
			active := w.shortcutActive(entry)
			button := w.shortcutButton(entry, 28, active, true)
			if active {
				button.DrawOver(func(d *ui.DrawContext) {
					d.Canvas.Rounded(gfx.Rect{X: d.Rect.X + d.Rect.Width/2 - 6, Y: d.Rect.Y + d.Rect.Height - 2, Width: 12, Height: 2}, 1, primaryInk)
				})
			}
		}
		if rest := shown[count:]; len(rest) > 0 {
			ui.Key("more")
			more := w.shortcutMenuButton(trf("More plugin shortcuts (%d)", len(rest)), 28, 28)
			w.declareShortcutMenu(more, rest, s.SettingsEntry)
		} else if s.SettingsEntry {
			ui.Key("settings")
			ui.Row().Width(1).Height(20).Background(hairline.WithAlpha(hairline.Alpha * 0.6))
			w.shortcutSettingsButton(28, 16)
		}
	})
	w.declareShortcutGhost()
}

// declareShortcutDropdown is the menu of all shortcuts beside the button of the Plugin
// Center, which it opens under.
func (w *workspace) declareShortcutDropdown(center ui.Box) {
	s := w.pluginShortcutSettings()
	if !s.Enabled || s.Position != byCenter {
		return
	}
	_, shown := w.shortcutsShown(s)
	if len(shown) == 0 {
		return
	}
	ui.Key("plugin shortcuts")
	w.shortcutMenuButton(tr("Plugin shortcuts"), 28, 32)
	w.declareShortcutMenu(center, shown, s.SettingsEntry)
	w.declareShortcutGhost()
}

// shortcutMenuButton opens and closes the menu of shortcuts.
func (w *workspace) shortcutMenuButton(name string, width, height float32) ui.Box {
	state := &w.plugins.shortcutBar
	button := ui.ButtonBase(name).Size(width, height).Shrink(0).Center().Radius(6).Focus(focusLook()).Hover(ui.Look{}.Background(muted))
	icon := ChevronDown
	if state.menu {
		button.Background(accent)
		icon = lucide.ChevronUp
	}
	button.Children(func() { ui.Icon(icon).Size(14, 14).Color(ink) })
	if button.Clicked() {
		state.menu = !state.menu
	}
	return button
}

func (w *workspace) declareShortcutMenu(anchor ui.Box, entries []pluginShortcut, settings bool) {
	state := &w.plugins.shortcutBar
	ui.Menu(anchor, &state.menu, func(menu *ui.MenuItems) {
		menu.WidthRange(240, 240)
		row := func(label string, icon func(), act func(), disabled, active bool, id string) {
			menu.ContentPage(32, func(ui.Rect) {
				button := ui.ButtonBase(label).FillWidth().Height(32).PadX(8).Gap(8).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
				if active {
					button.Background(accent)
				}
				if id != "" {
					w.dragShortcut(button, id, false)
				}
				button.Children(func() {
					icon()
					ui.Text(label).FontSize(12).Color(ink).Ellipsis().Basis(0).Grow(1).MinWidth(0)
					if active {
						ui.Row().Size(6, 6).Shrink(0).Radius(3).Background(connectedInk)
					}
				})
				if enabled(button, !disabled).Clicked() {
					state.menu = false
					ui.After(act)
				}
			})
		}
		for _, entry := range entries {
			row(entry.label, func() { w.pluginMark(entry.plugin.Manifest.ID, entry.icon, 16) }, func() { w.openShortcut(entry) }, entry.disabled, w.shortcutActive(entry), entry.id)
		}
		if settings {
			menu.Separator()
			row(tr("Plugin settings"), func() { ui.Icon(lucide.Settings2).Size(16, 16).Color(ink) }, w.openShortcutSettings, false, false, "")
		}
	})
}

// declarePluginShortcutSettings is the section of the Plugin Center about the shortcuts:
// PluginShortcutSettings.vue.
func (w *workspace) declarePluginShortcutSettings() {
	s := w.pluginShortcutSettings()
	all, _ := w.shortcutsShown(s)
	line := func(label string, control func()) {
		ui.Key(label)
		ui.Row().FillWidth().Gap(16).Items(ui.Center).Justify(ui.Between).Children(func() {
			ui.Wrap(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Basis(0).Grow(1).MinWidth(48)
			control()
		})
	}
	toggle := func(label string, on bool, set func(*pluginShortcutSettings, bool)) {
		line(label, func() {
			if settingSwitch(label, &on, 32, 18).Changed() {
				w.changePluginShortcuts(func(s *pluginShortcutSettings) { set(s, on) })
			}
		})
	}
	toggle("Show plugin shortcuts", s.Enabled, func(s *pluginShortcutSettings, on bool) { s.Enabled = on })
	if s.Enabled {
		toggle("Show plugin settings shortcut", s.SettingsEntry, func(s *pluginShortcutSettings, on bool) { s.SettingsEntry = on })
		line("Position", func() {
			position := s.Position
			places := []string{leftTop, leftBottom, rightTop, rightBottom, underTree, byCenter, beforeTools}
			if ui.Select(&position, places, shortcutTitle).Label(tr("Position")).Width(208).Height(32).MinWidth(0).FontSize(12).Changed() {
				w.changePluginShortcuts(func(s *pluginShortcutSettings) { s.Position = position })
			}
		})
	}
	if s.Enabled && s.Position == beforeTools {
		ui.Key("count")
		ui.Row().FillWidth().Gap(16).Items(ui.Center).Justify(ui.Between).Children(func() {
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
				ui.Text(tr("Visible toolbar icons")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
				ui.Wrap(tr("0 puts all entries in the menu. Limited space moves more entries into the menu.")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
			})
			count := s.ToolbarCount
			if ui.Select(&count, []int{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10}, strconv.Itoa).Label(tr("Visible toolbar icons")).Width(96).Height(32).Shrink(0).FontSize(12).Changed() {
				w.changePluginShortcuts(func(s *pluginShortcutSettings) { s.ToolbarCount = count })
			}
		})
	}
	var plugins []pluginShortcut // the first shortcut of each
	for _, entry := range all {
		if !slices.ContainsFunc(plugins, func(other pluginShortcut) bool { return other.plugin == entry.plugin }) {
			plugins = append(plugins, entry)
		}
	}
	if len(plugins) == 0 {
		return
	}
	ui.Key("visible")
	ui.Column().FillWidth().Gap(8).Children(func() {
		ui.Text(tr("Visible plugins")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		ui.Column().FillWidth().Radius(6).Border(1, hairline).Children(func() {
			for i, entry := range plugins {
				id := entry.plugin.Manifest.ID
				ui.Key(id)
				if i > 0 {
					rule()
				}
				ui.Row().FillWidth().PadX(12).PadY(8).Gap(12).Items(ui.Center).Justify(ui.Between).Children(func() {
					ui.Row().Gap(8).Items(ui.Center).MinWidth(0).Children(func() {
						w.pluginMark(id, entry.icon, 16)
						ui.Text(entry.plugin.Manifest.Name).FontSize(12).Color(ink).Ellipsis().MinWidth(0)
					})
					on := !slices.Contains(s.Hidden, id)
					if switchFor(entry.plugin.Manifest.Name, &on, 32, 18).Changed() {
						w.showPlugin(id, on)
					}
				})
			}
		})
	})
}
