package main

import (
	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// declareToolbar is the bar across the top of the window.
func (w *workspace) declareToolbar() {
	left, right := titlebarSpace()
	top := ui.Row().FillWidth().Height(barHeight).Shrink(0).PadLeft(left).PadRight(right).Gap(4).Items(ui.Center).PadBottom(1).Background(bar).
		Draw(func(d *ui.DrawContext) {
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + d.Rect.Height - 1, Width: d.Rect.Width, Height: 1}, hairline)
		})
	if ownTitlebar {
		top.MovesWindow()
	}
	// A narrow window has no room for all names.
	room := left + right + 800 + wider("New Connection", "New Query", "Data Transfer", "Driver Manager")
	if w.panes.layout.ToolbarLabels {
		room += 260 + wider("SQL Library", "History", "Theme")
	}
	named := ui.PageBounds().Width >= room
	top.Children(func() {
		brand := toolbarButton("DBX").Border(0, gfx.Color{}).PadX(8).Gap(6).MarginRight(2).Tooltip(tr("DBX"))
		brand.Children(func() {
			ui.Image(brandBitmap("dbx")).Size(20, 20)
			ui.Text(tr("DBX")).FontSize(12).Bold().Color(ink.WithAlpha(0.9)).MarginTop(1)
		})
		if brand.Clicked() {
			w.openURL("https://dbxio.com")
		}
		if w.panes.layout.SidebarHidden && toolbarIcon("Expand sidebar", lucide.ChevronsRight, false).Tooltip(withKeys("Expand sidebar (%s)", "toggleSidebar", keyHint)).Clicked() {
			w.showSidebar(true)
		}
		if toolbarText("New Connection", lucide.DatabaseZap).Clicked() {
			w.newConnection()
		}
		if len(w.connections) > 0 && toolbarText("New Query", lucide.FilePlus2).Tooltip(withKeys("New Query (%s)", "newQuery", keyHint)).Clicked() {
			w.newQuery()
		}
		if len(w.connections) > 0 && toolbarIcon("Data Transfer", lucide.ArrowRightLeft, named).Tooltip(tr("Data Transfer")).Clicked() {
			w.transferFrom(target{})
		}
		drivers := toolbarButton("Driver Manager").PadX(8).Gap(4).Tooltip(tr("Driver Manager"))
		drivers.Children(func() {
			ui.Icon(lucide.Package).Size(14, 14).Color(ink)
			if named {
				ui.Text(tr("Driver Manager")).FontSize(12).Weight(gfx.WeightMedium).Color(ink).MarginTop(1)
			}
			if prefs.DriverNews && w.drivers.outdated() > 0 {
				ui.Slot().Size(8, 8).Radius(4).Background(newsDot)
			}
		})
		if w.drivers.front {
			drivers.Background(accent)
		}
		if drivers.Clicked() {
			w.openDrivers("", "")
		}
		center := ui.Row().Shrink(0).Items(ui.Center)
		center.Children(func() {
			plugins := toolbarIcon("Plugin Center", lucide.Puzzle, named).Tooltip(tr("Plugin Center"))
			if w.plugins.front {
				plugins.Background(accent)
			}
			if plugins.Clicked() {
				w.openPlugins("")
			}
			w.declareShortcutDropdown(center)
		})
		w.declareMoreTools()
		ui.Spacer().Draw(func(d *ui.DrawContext) { w.fitShortcutTools(d.Rect.Width, d) })
		labels := w.panes.layout.ToolbarLabels
		ui.Row().Gap(2).Children(func() {
			w.declareShortcutTools()
			w.declareTasks(labels)
			w.dockToggle("SQL Library", lucide.BookMarked, labels, libraryDock)
			w.dockToggle("History", lucide.History, labels, historyDock)
			w.dockToggle("AI", lucide.Bot, labels, aiDock)
			icon := map[themeMode]gfx.Icon{lightMode: lucide.Sun, darkMode: lucide.Moon, systemMode: lucide.SunMoon}[w.look.mode]
			if toolbarIcon("Theme", icon, labels).Tooltip(tr("Theme")).Clicked() {
				mode := w.look.mode.next()
				w.setTheme(mode)
				w.toaster.Show(trf("Theme: %s", mode.label()), "", ui.ToastDefault)
			}
			if toolbarIcon("GitHub", lucide.GitHub, labels).Tooltip(tr("GitHub")).Clicked() {
				w.openURL("https://github.com/t8y2/dbx")
			}
		})
		hint, chevrons := "Show right toolbar labels", lucide.ChevronsLeft
		if labels {
			hint, chevrons = "Hide right toolbar labels", lucide.ChevronsRight
		}
		toggle := toolbarButton("Right toolbar labels").Width(20).Tooltip(tr(hint))
		toggle.Children(func() { ui.Icon(chevrons).Size(16, 16).Color(ink) })
		if toggle.Clicked() {
			w.keepLayout(func(l *layout) { l.ToolbarLabels = !labels })
		}
		settings := toolbarIcon("Settings", lucide.Settings, false).Tooltip(withKeys("Settings (%s)", "openSettings", keyHint))
		if w.settings.front {
			markOpen(settings)
		}
		if settings.Clicked() {
			w.openSettings()
		}
	})
}

// declareMoreTools is the menu of what has no button of its own.
func (w *workspace) declareMoreTools() {
	more := toolbarButton("More").PadX(8).Gap(4)
	more.Children(func() {
		ui.Text(tr("More")).FontSize(12).Weight(gfx.WeightMedium).Color(ink).MarginTop(1)
		ui.Icon(ChevronDown).Size(12, 12).Color(mutedInk)
	})
	if more.Clicked() {
		w.tools = !w.tools
	}
	ui.Menu(more, &w.tools, func(menu *ui.MenuItems) {
		smallMenu(menu)
		connected := len(w.connections) > 0
		item := func(label string, icon gfx.Icon, on bool, act func()) {
			if menu.Item(tr(label)).Icon(icon).Disabled(!on).Clicked() {
				ui.After(act)
			}
		}
		item("Bookmarks", lucide.Bookmark, true, func() { w.toggleDock(bookmarksDock) })
		if len(w.closed) > 0 {
			item("Recently Closed Tabs", lucide.History, true, func() { w.recents.start(closedTabs) })
		}
		item("Open SQL file", lucide.FolderOpen, true, w.openSQLFile)
		item("Execute SQL File", lucide.FileCode, connected, func() { w.runSQLFile(target{}, "") })
		item("Compare Schemas", lucide.GitCompareArrows, connected, func() { w.compareSchemasFrom(target{}) })
		item("Compare Data", lucide.TableProperties, connected, func() { w.compareDataFrom(target{}, "") })
		item("Database Backups", lucide.CalendarClock, true, w.openBackups)
	})
}

func toolbarButton(label string) ui.Box {
	return ui.ButtonBase(tr(label)).Height(32).Shrink(0).Items(ui.Center).Radius(6).Border(1, gfx.Color{}).
		Hover(ui.Look{}.Background(muted.Over(bar).Mix(ink, 0.04))).Focus(focusLook())
}

// toolbarText is a button with an icon and its name.
func toolbarText(label string, icon gfx.Icon) ui.Box {
	return toolbarButton(label).PadX(8).Gap(4).Children(func() {
		ui.Icon(icon).Size(14, 14).Color(ink)
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink).MarginTop(1)
	})
}

// toolbarIcon is a button of the right side, which shows its name when labeled.
func toolbarIcon(label string, icon gfx.Icon, labeled bool) ui.Box {
	button := toolbarButton(label).MinWidth(32).PadX(6).Gap(4)
	return button.Children(func() {
		ui.Icon(icon).Size(16, 16).Color(ink)
		if labeled {
			ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		}
	})
}

func (w *workspace) openURL(url string) {
	w.report(app.OpenURL(url))
}
