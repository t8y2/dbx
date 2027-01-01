package main

import (
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// driverTab is a part of the driver manager.
type driverTab string

const (
	agentTab   driverTab = "Built-in Drivers"
	jdbcTab    driverTab = "JDBC Drivers"
	storageTab driverTab = "Storage"
)

// openDrivers shows the driver manager, on a driver when one is named.
func (w *workspace) openDrivers(tab driverTab, key string) {
	s := &w.drivers
	if !s.open || s.tab == "" {
		s.tab = agentTab
	}
	if tab != "" {
		s.tab = tab
	}
	if key != "" {
		s.search, s.category, s.status = "", "", allDrivers
		s.focus, s.reached = key, false
	}
	opening := !s.open
	s.open = true
	w.showAside(&s.front)
	if opening {
		w.readDrivers(true)
		w.readJDBC(true)
	}
}

func (w *workspace) closeDrivers() {
	s := &w.drivers
	s.open, s.front, s.focus = false, false, ""
}

// aside reports whether a page that is no tab of a group is on screen.
func (w *workspace) aside() bool { return w.settings.front || w.drivers.front || w.plugins.front }

// asideOpen reports whether there is one, on screen or not.
func (w *workspace) asideOpen() bool { return w.settings.open || w.drivers.open || w.plugins.open }

// showAside brings one of them to the front.
func (w *workspace) showAside(front *bool) {
	w.settings.front, w.drivers.front, w.plugins.front = false, false, false
	*front = true
}

// closeAside closes that page.
func (w *workspace) closeAside() {
	switch {
	case w.drivers.front:
		w.closeDrivers()
	case w.plugins.front:
		w.closePlugins()
	default:
		w.closeSettings()
	}
}

func (w *workspace) declareDrivers() {
	s := &w.drivers
	ui.Key("driver manager")
	narrow := ui.PageBounds().Width < 900
	ui.Column().Basis(0).Grow(1).FillWidth().MinHeight(0).PadSides(20, 24, 24, 24).Background(paper).Children(func() {
		head, side := ui.Row().FillWidth().Shrink(0).Gap(8).Items(ui.Center).Justify(ui.Between), ui.End
		if ui.PageBounds().Width < 1160 { // the actions do not fit beside the tabs
			head, side = ui.Column().FillWidth().Shrink(0).Gap(12), ui.Start
		}
		head.Children(func() {
			s.declareTabs(narrow)
			if s.tab != storageTab {
				ui.Flow().Gap(4).Items(ui.Center).Justify(side).Shrink(1).Children(func() { w.declareDriverActions() })
			}
		})
		ui.Key(string(s.tab))
		switch s.tab {
		case jdbcTab:
			w.declareJDBC(narrow)
		case storageTab:
			w.declareDriverStorage(ui.PageBounds().Width < 1024)
		default:
			w.declareAgents(narrow)
		}
	})
	w.declareDriverExport()
}

func (s *driverStore) declareTabs(narrow bool) {
	row := ui.Row().Height(32).Pad(3).Radius(6).Background(muted).Items(ui.Center)
	if narrow {
		row.FillWidth()
	} else {
		row.Width(380 + 3*max(wider(string(agentTab)), 0)).Shrink(0)
	}
	row.Children(func() {
		for _, tab := range []driverTab{agentTab, jdbcTab, storageTab} {
			ui.Key(string(tab))
			tint := ink.WithAlpha(0.6 * ink.Alpha)
			button := ui.TabBase(&s.tab, tab, string(tab)).Basis(0).Grow(1).Height(26).Gap(6).Items(ui.Center).Justify(ui.Center).Radius(4).Focus(focusLook())
			if s.tab == tab {
				tint = ink
				button.Background(paper).Shadow(gfx.ShadowSM)
			} else if button.State().Hovered {
				tint = ink
			}
			news := tab == agentTab && s.outdated() > 0 || tab == jdbcTab && s.jdbc.outdated()
			button.Children(func() {
				ui.Text(tr(string(tab))).FontSize(14).Weight(gfx.WeightMedium).Color(tint).Ellipsis()
				if news {
					ui.Slot().Size(8, 8).Radius(4).Background(newsDot)
				}
			})
		}
	})
}

func (w *workspace) declareDriverActions() {
	s := &w.drivers
	free := s.work == noDriverWork && len(s.queue) == 0
	if s.tab == agentTab {
		ui.Row().Gap(6).Items(ui.Center).Children(func() {
			ui.Text(tr("Update download source")).FontSize(12).Color(mutedInk)
			source, box := choose("Update download source", s.Source, words{{"official", "Official source (recommended)"}, {"cnb", "CNB"}}.options())
			box.Width(130).Height(28).FontSize(12).Disabled(!free || s.refreshing || !s.loaded)
			if box.Changed() {
				w.setDriverSource(source)
			}
		})
		label, icon := "Export offline package", &lucide.FileArchive
		if s.work == exportingDrivers {
			label, icon = "Exporting...", nil
		}
		if enabled(driverButton(label, quietButton, icon, 28), free).Clicked() {
			w.beginDriverExport()
		}
		label, icon = "Import offline package", &lucide.FileUp
		if s.work == importingDrivers || s.work == importingDriver {
			label, icon = "Importing...", nil
		}
		if enabled(driverButton(label, quietButton, icon, 28), free).Clicked() {
			ui.After(w.importDriverPackage)
		}
	}
	icon := &lucide.RefreshCw
	if s.refreshing {
		icon = nil
	}
	if enabled(driverButton("Refresh", quietButton, icon, 28), !s.refreshing).Clicked() {
		w.readDrivers(true)
		w.readJDBC(true)
	}
}

func (w *workspace) setDriverSource(source string) {
	s := &w.drivers
	s.Source = source
	w.background.run(func() func() {
		err := w.core.call("settings.update", map[string]any{"editor": map[string]string{"updateDownloadSource": source}}, new(any))
		return func() {
			w.report(err)
			w.readDrivers(true)
		}
	})
}

var newsDot = gfx.RGB(251, 44, 54)

// noIcon is that of a button with text alone. One with nil shows that something goes on.
var noIcon = new(gfx.Icon)

// quietGlyph is a square button with a faint icon.
func quietGlyph(name string, size float32, icon gfx.Icon, glyph float32) ui.Box {
	button := ui.ButtonBase(tr(name)).Size(size, size).Shrink(0).Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(name))
	return button.Children(func() { ui.Icon(icon).Size(glyph, glyph).Color(mutedInk) })
}

// driverButton is a button with small text.
func driverButton(label string, kind buttonKind, icon *gfx.Icon, height float32) ui.Box {
	tint, look := ink, ui.Look{}.Background(muted)
	button := ui.ButtonBase(tr(label)).Height(height).Shrink(0).PadX(10).Gap(4).Items(ui.Center).Radius(6).Focus(focusLook())
	switch kind {
	case primaryButton:
		tint, look = onPrimary, ui.Look{}
		button.Background(primaryInk)
	case outlineButton:
		button.Background(raised).Border(1, hairline)
	case quietButton:
		tint = mutedInk
	case dangerButton: // it is only red under the pointer
		tint = mutedInk
		if button.State().Hovered {
			tint = danger
		}
	}
	return button.Hover(look).Children(func() {
		if icon == nil {
			turning(14, tint)
		} else if icon != noIcon {
			ui.Icon(*icon).Size(14, 14).Color(tint)
		}
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(tint)
	})
}

// declareAsideTabs are the tabs of the pages that are no tab of a group, after the others.
func (w *workspace) declareAsideTabs(area ui.Box) {
	front := ""
	switch {
	case w.drivers.front:
		front = "drivers"
	case w.settings.front:
		front = "settings"
	}
	if front == "" && w.asideFront != "" {
		w.asideFront = ""
		// The tab behind it is in front again: it may be out of sight, and is what is typed into.
		group := w.group()
		group.strip.reveal = group.active
		if tab := w.tab(); tab != nil {
			tab.editor.focus = true
		}
	}
	show := func(tab ui.Box) {
		if front != w.asideFront { // it was not in front before
			reveal(area, tab, func() { w.asideFront = front })
		}
	}
	if s := &w.drivers; s.open {
		ui.Key("drivers")
		chosen, closing := asideTab("Driver Manager", lucide.Package, driverIconColor, s.front, w.panes.layout.TabsAtBottom, show)
		if closing {
			w.closeDrivers()
		} else if chosen {
			w.showAside(&s.front)
		}
	}
	if s := &w.plugins; s.open {
		ui.Key("plugins")
		chosen, closing := asideTab("Plugin Center", lucide.Puzzle, pluginIconColor, s.front, w.panes.layout.TabsAtBottom, show)
		if closing {
			w.closePlugins()
		} else if chosen {
			w.showAside(&s.front)
		}
	}
	if w.settings.open {
		w.declareSettingsTab(show)
	}
}

var driverIconColor = gfx.RGB(225, 113, 0)

// asideTab is such a tab. It reports what the user asked of it.
func asideTab(label string, icon gfx.Icon, tint gfx.Color, front, bottom bool, show func(tab ui.Box)) (chosen, closing bool) {
	id := ui.ID()
	pill := ui.Row().Height(tabBarHeight).Shrink(0).PadX(8.5).Gap(4).Items(ui.Center).
		HitWith(id, label, gfx.HitOptions{Role: gfx.RoleTab, Selected: front})
	pill.Draw(func(d *ui.DrawContext) {
		tabLook{shown: front, bottom: bottom, color: tabLineActive}.draw(d)
	})
	if front {
		show(pill)
	}
	pill.Children(func() {
		ui.Icon(icon).Size(14, 14).Color(tint)
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink).MarginBottom(2)
		if !front {
			ui.Slot().Size(16, 16).Shrink(0)
		} else {
			closing = closeButton("Close Tab", ink).Clicked()
		}
	})
	event, pressed := ui.Canvas().PointerOn(id)
	middle := pressed && event.Kind == gfx.PointerDown && event.Button == gfx.PointerButtonMiddle
	return pill.Clicked(), closing || middle
}
