package main

import (
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const driverGap = 37 // between the parts of the page

var (
	installedInk  gfx.Color // of what is there
	outdatedInk   gfx.Color
	otherJavaInk  = gfx.RGB(21, 93, 252)
	installedFill = gfx.RGB(0, 201, 80)
	outdatedFill  = gfx.RGB(254, 154, 0)
)

var _ = themed(func(pick shades) {
	installedInk = pick(gfx.RGB(0, 130, 54), gfx.RGB(5, 223, 114))
	outdatedInk = pick(gfx.RGB(225, 113, 0), gfx.RGB(254, 154, 0))
})

func (w *workspace) declareAgents(narrow bool) {
	s := &w.drivers
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).PadTop(28).Gap(driverGap).Children(func() {
		w.declareJava(narrow)
		s.declareFilter(narrow)
		outdated, rest := s.status.split(s.Drivers)
		if len(outdated) > 0 {
			w.declareOutdated(outdated)
		}
		query := strings.ToLower(strings.TrimSpace(s.search))
		body := ui.Row().FillWidth()
		if narrow {
			body = ui.Column().FillWidth().Gap(12)
		}
		body.Basis(0).Grow(1).MinHeight(120).Children(func() {
			if query == "" {
				s.declareCategories(narrow)
			}
			ui.Key("drivers of " + s.category)
			list := ui.Scroll().Basis(0).Grow(1).MinWidth(0)
			if narrow {
				list.FillWidth()
			} else {
				list.FillHeight()
				if query == "" {
					list.MarginLeft(16)
				}
			}
			if at := slices.IndexFunc(rest, func(d *driver) bool { return d.Key == s.focus }); at >= 0 && s.loaded && !s.reached {
				list.ScrollState().ScrollTo(max(float32(at)*49-100, 0))
			}
			list.Children(func() { w.declareDriverList(outdated, rest, query) })
		})
	})
}

func (w *workspace) declareJava(narrow bool) {
	s := &w.drivers
	ui.Column().FillWidth().Shrink(0).Pad(16).Gap(12).Radius(10).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			settingLabel("Java Runtime")
			mode, box := choose("Java Runtime", firstText(s.draft.Mode, "managed"), words{{"managed", "DBX managed JRE"}, {"system", "System java"}, {"custom", "Custom path"}}.options())
			box.FontSize(12).Shrink(0)
			s.draft.Mode = mode
			submitted := false
			if mode == "custom" {
				submitted = ui.TextField(&s.draft.Path, tr("Custom path"), tr("/path/to/java or /path/to/jdk")).FontSize(12).Height(32).Basis(0).Grow(1).MinWidth(0).Submitted()
				if driverButton("Choose", outlineButton, &lucide.FolderOpen, 32).Clicked() {
					ui.After(w.chooseJava)
				}
			} else {
				about := "Downloaded automatically when installing a driver for the first time"
				if mode == "system" {
					about = "Resolve java from JAVA_HOME first, then PATH."
				}
				ui.Text(tr(about)).FontSize(12).Color(mutedInk).Ellipsis().Basis(0).Grow(1).MinWidth(0)
			}
			label := "Save"
			if s.saving {
				label = "Saving..."
			}
			complete := mode != "custom" || strings.TrimSpace(s.draft.Path) != ""
			if (enabled(driverButton(label, primaryButton, noIcon, 32), !s.saving && complete).Clicked() || submitted && complete) && !s.saving {
				w.useJava()
			}
		})
		keys, present := s.runtimesNeeded()
		if s.draft.Mode != "managed" || len(keys) == 0 {
			return
		}
		ui.Column().FillWidth().Radius(10).Border(1, hairline).Background(paper.WithAlpha(0.5)).Children(func() {
			for i, key := range keys {
				ui.Key(key)
				if i > 0 {
					rule()
				}
				w.declareJavaRuntime(key, present[key])
			}
		})
	})
}

func (w *workspace) declareJavaRuntime(key string, present bool) {
	s := &w.drivers
	ui.Row().FillWidth().Height(52).PadX(12).Gap(12).Items(ui.Center).Children(func() {
		ui.Text(trf("JRE %s Runtime", key)).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
		ui.Spacer()
		if size := s.usage.java(key); size > 0 {
			driverBadge(storedSize(size), muted, mutedInk)
		}
		label, icon, kind := "Install", &lucide.Download, primaryButton
		if present {
			ui.Icon(lucide.Check).Size(16, 16).Color(installedInk)
			label, icon, kind = "Reinstall", &lucide.RotateCcw, outlineButton
		} else {
			ui.Text(tr("Not installed")).FontSize(12).Color(mutedInk)
		}
		free := s.work == noDriverWork
		if s.work == installingJava && s.of == key {
			doing := "Installing"
			if present {
				doing = "Reinstalling"
			}
			progressRing(s.progress[""], doing)
		} else if enabled(driverButton(label, kind, icon, 32).Gap(8), free).Clicked() {
			w.installJava(key)
		}
		if present && enabled(driverButton("Uninstall", dangerButton, noIcon, 32), free).Clicked() {
			w.doWork(removingDriver, "", "drivers.uninstallJava", map[string]string{"driver": key}, new(any), func(err error) {
				if err != nil {
					w.warn(err.Error())
					return
				}
				w.say(trf("JRE %s uninstalled", key))
			})
		}
	})
}

func (w *workspace) installJava(key string) {
	w.workOn(installingJava, key, "drivers.installJava", map[string]string{"driver": key}, func(failure string, _ bool) {
		if failure != "" {
			w.warn(trf("Failed to reinstall JRE %s: %s", key, failure))
			return
		}
		w.say(trf("JRE %s reinstalled", key))
	})
}

func (w *workspace) chooseJava() {
	paths, err := app.OpenFiles(app.OpenFileOptions{Title: "Choose Java executable"})
	if path, ok := w.picked(paths, err); ok {
		w.drivers.draft.Path = path
	}
}

func (w *workspace) useJava() {
	s := &w.drivers
	s.saving = true
	config := javaRuntime{Mode: s.draft.Mode}
	if config.Mode == "custom" {
		config.Path = strings.TrimSpace(s.draft.Path)
	}
	w.background.run(func() func() {
		var used javaRuntime
		err := w.core.call("drivers.useJava", config, &used)
		return func() {
			if s.saving = false; err != nil {
				w.warn(trf("Failed to save Java runtime settings: %s", err.Error()))
				return
			}
			s.Java, s.draft = used, used
			w.say(tr("Java runtime settings saved"))
			w.readDrivers(false)
		}
	})
}

func (s *driverStore) declareFilter(narrow bool) {
	row := ui.Row().FillWidth().Shrink(0).Gap(8).Items(ui.Center)
	if narrow {
		row = ui.Column().FillWidth().Shrink(0).Gap(8)
	}
	row.Children(func() {
		field := ui.TextField(&s.search, tr("Search driver name, type, version..."), tr("Search driver name, type, version...")).Icon(lucide.Search).Height(32)
		if narrow {
			field.FillWidth()
		} else {
			field.Basis(0).Grow(1).MinWidth(0)
		}
		installed := 0
		for i := range s.Drivers {
			if s.Drivers[i].Installed {
				installed++
			}
		}
		ui.Row().Height(34).Pad(2).Shrink(0).Items(ui.Center).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
			for i, label := range []string{trf("All %s", strconv.Itoa(len(s.Drivers))), trf("Installed %s", strconv.Itoa(installed)), trf("Available %s", strconv.Itoa(len(s.Drivers)-installed))} {
				status := driverStatus(i)
				ui.KeyInt(i)
				tint, weight := mutedInk, gfx.WeightRegular
				button := ui.ButtonBase(label).Height(28).PadX(8).Items(ui.Center).Radius(4).Focus(focusLook())
				if s.status == status {
					tint, weight = ink, gfx.WeightMedium
					button.Background(paper).Shadow(gfx.ShadowSM)
				} else if button.State().Hovered {
					tint = ink
				}
				button.Children(func() { ui.Text(label).FontSize(12).Weight(float32(weight)).Color(tint) })
				if button.Clicked() {
					s.status = status
				}
			}
		})
	})
}

func (s *driverStore) declareCategories(narrow bool) {
	area := ui.Scroll().Shrink(0)
	if narrow {
		area.FillWidth().Height(44).WheelSideways()
	} else {
		area.Width(158 + min(max(wider("Docs/Cache/Search"), 0), 60)).FillHeight()
	}
	area.Children(func() {
		row := ui.Column().FillWidth().Gap(4).PadSides(2, 14, 2, 2)
		if narrow {
			row = ui.Row().Gap(4).Pad(2)
		}
		row.Children(func() {
			s.declareCategory("", "All Drivers", narrow)
			for _, category := range driverCategories {
				ui.Key(category.key)
				s.declareCategory(category.key, category.title, narrow)
			}
		})
	})
	if narrow {
		rule()
	} else {
		ui.Slot().Width(1).FillHeight().Shrink(0).Background(hairline)
	}
}

func (s *driverStore) declareCategory(key, title string, narrow bool) {
	tint, weight := mutedInk, gfx.WeightRegular
	button := ui.ButtonBase(tr(title)).Height(36).PadLeft(12).PadRight(4).Items(ui.Center).Justify(ui.Start).Radius(4).Shrink(0).Focus(focusLook())
	if !narrow {
		button.FillWidth()
	}
	if s.category == key {
		tint, weight = primaryInk, gfx.WeightMedium
		button.Background(primaryInk.WithAlpha(0.1))
	} else {
		button.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.7)))
	}
	button.Children(func() { ui.Text(tr(title)).FontSize(14).Weight(float32(weight)).Color(tint) })
	if button.Clicked() {
		s.category, s.search = key, ""
	}
}

func (w *workspace) declareOutdated(outdated []*driver) {
	s := &w.drivers
	ui.Scroll().FillWidth().Shrink(1).MaxHeight(260).Radius(10).Border(1, hairline).Children(func() {
		ui.Row().FillWidth().PadX(16).PadY(10).Gap(12).Items(ui.Center).Shrink(0).Background(outdatedFill.WithAlpha(0.1)).Children(func() {
			ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
				ui.Text(trf("Updates Available (%d)", len(outdated))).FontSize(14).LineHeight(20).Weight(gfx.WeightSemibold).Color(ink)
				ui.Wrap(tr("New versions are available for the drivers below. Update to get the latest features and fixes.")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
			})
			upgrading := s.work == upgradingDrivers
			label, icon := "Upgrade all", &lucide.Download
			if upgrading {
				label, icon = trf("Upgrading (%d/%d)", s.done, s.total), nil
			}
			if (upgrading || s.status.upgradesAll(s.Drivers)) && enabled(driverButton(label, primaryButton, icon, 28), s.work == noDriverWork).Clicked() {
				w.upgradeDrivers()
			}
			if upgrading && squareButton(tr("Cancel batch upgrade"), lucide.X).Size(28, 28).Clicked() {
				s.stop()
			}
		})
		for _, d := range outdated {
			ui.Key(d.Key)
			rule()
			w.declareDriver(d, "")
		}
	})
}

func (w *workspace) declareDriverList(outdated, rest []*driver, query string) {
	s := &w.drivers
	list := func(drivers []*driver, category func(*driver) string) {
		ui.Column().FillWidth().Shrink(0).Radius(10).Border(1, hairline).Children(func() {
			for i, d := range drivers {
				ui.Key(d.Key)
				if i > 0 {
					rule()
				}
				w.declareDriver(d, category(d))
			}
		})
	}
	noted := func(d *driver) bool {
		return query == "" && (s.category == "" || driverPlaces[d.Key] == s.category) || query != "" && d.matches(query)
	}
	shown := make([]*driver, 0, len(rest))
	for _, d := range rest {
		if noted(d) {
			shown = append(shown, d)
		}
	}
	above := false // what is looked for is among the updates
	for _, d := range outdated {
		above = above || noted(d)
	}
	switch {
	case !s.loaded:
		nothingHere("Loading...", "", nil)
	case query == "" && s.status == installedDrivers && len(rest)+len(outdated) == 0:
		nothingHere("No built-in drivers installed yet.", "Switch to All to browse and install the drivers you need.", s)
	case query == "" && s.status == availableDrivers && len(rest) == 0:
		nothingHere("Every built-in driver is already installed.", "Switch to All or Installed to manage the drivers on this machine.", s)
	case len(shown) == 0 && !above:
		nothingHere("No matching drivers.", "", nil)
	case len(shown) == 0:
	case query == "":
		list(shown, func(*driver) string { return "" })
	default:
		ui.Column().FillWidth().Gap(16).Children(func() {
			for _, category := range append([]struct{ key, title string }{{"", "All Drivers"}}, driverCategories...) {
				var group []*driver
				for _, d := range shown {
					if driverPlaces[d.Key] == category.key {
						group = append(group, d)
					}
				}
				if len(group) == 0 {
					continue
				}
				ui.Key("found in " + category.key)
				ui.Text(tr(category.title)).FontSize(14).Weight(gfx.WeightMedium).Color(mutedInk).MarginLeft(16)
				list(group, (*driver).category)
			}
		})
	}
}

// nothingHere is a list without a driver to show, with a way back to all of them.
func nothingHere(text, about string, s *driverStore) {
	ui.Column().FillWidth().PadY(48).Gap(12).Items(ui.Center).Children(func() {
		message := ui.Text(tr(text)).FontSize(14).Color(mutedInk)
		if about == "" {
			return
		}
		message.Color(ink).Weight(gfx.WeightMedium)
		smallText(tr(about))
		if driverButton("Show all drivers", outlineButton, noIcon, 28).Clicked() {
			s.status = allDrivers
		}
	})
}

const shineTime = 6 * time.Second // of the driver the page was opened for

func (w *workspace) declareDriver(d *driver, category string) {
	s := &w.drivers
	const tight = 1100 // less leaves no room for the name beside the buttons
	folds := ui.PageBounds().Width < tight
	row := ui.Column().FillWidth().Shrink(0).PadX(16).PadY(7).Gap(8).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.3)))
	if s.focus == d.Key && s.loaded {
		if !s.reached {
			s.reached, s.shines = true, time.Now().Add(shineTime)
		}
		if left := time.Until(s.shines); left > 0 {
			row.Background(primaryInk.WithAlpha(0.08)).Border(1.5, primaryInk.WithAlpha(0.45)).Radius(6)
			ui.Canvas().RequestFrameIn(left)
		} else {
			s.focus = ""
		}
	}
	if d.Installed {
		row.DrawOver(func(draw *ui.DrawContext) {
			draw.Canvas.Fill(gfx.Rect{X: draw.Rect.X, Y: draw.Rect.Y, Width: 2, Height: draw.Rect.Height}, installedInk)
		})
	}
	actions := func() ui.Box {
		return ui.Row().Gap(8).Shrink(0).Items(ui.Center).Children(func() { w.declareDriverActionsOf(d) })
	}
	row.Children(func() {
		ui.Row().FillWidth().Height(34).Gap(12).Items(ui.Center).Children(func() {
			w.declareDriverHead(d, category)
			if !folds {
				actions()
			}
		})
		if folds {
			actions().MarginLeft(44)
		}
	})
}

func (w *workspace) declareDriverHead(d *driver, category string) {
	ui.Stack().Size(32, 32).Shrink(0).Radius(6).Background(muted.WithAlpha(muted.Alpha * 0.6)).Children(func() {
		ui.Row().Size(32, 32).Center().Children(func() { brandImage(d.logoName(), 16) })
		if d.Installed {
			ui.Row().Absolute().Right(-2).Bottom(-2).Size(14, 14).Radius(7).Background(paper).Center().Children(func() {
				ui.Icon(lucide.Check).Size(10, 10).Color(installedInk)
			})
		}
	})
	ui.Row().Basis(0).Grow(1).MinWidth(0).Gap(6).Items(ui.Center).Children(func() {
		ui.Text(d.Label).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
		if d.Installed {
			driverBadge(tr("Installed"), installedFill.WithAlpha(0.15), installedInk)
		}
	})
	ui.Row().Gap(6).Shrink(0).Items(ui.Center).Children(func() {
		if category != "" {
			driverBadge(tr(category), muted, mutedInk)
		}
		switch {
		case d.NeedsJava && d.Java != "" && d.Java != "21":
			driverBadge(trf("JRE %s", d.Java), otherJavaInk.WithAlpha(0.1), otherJavaInk)
		case d.NeedsJava && d.Java != "":
			driverBadge(trf("JRE %s", d.Java), muted, mutedInk)
		}
		switch {
		case d.Installed:
			driverBadge("v"+d.Current, muted, mutedInk)
			if d.Outdated {
				driverBadge("→ v"+d.Version, outdatedFill.WithAlpha(0.15), outdatedInk)
			}
		case d.Version != "":
			driverBadge("v"+d.Version, muted, mutedInk)
		}
		if d.Size > 0 {
			size := trf("%.0f KB", float64(d.Size)/1024)
			if d.Size >= 1024*1024 {
				size = trf("%.1f MB", float64(d.Size)/1024/1024)
			}
			driverBadge(size, muted, mutedInk)
		}
	})
}

// logoName is the database a driver is for, where the driver has another name.
func (d *driver) logoName() string {
	switch d.Key {
	case "sqlserver-legacy":
		return "sqlserver"
	case "sqlite-worker":
		return "sqlite"
	case "oracle-oci":
		return "oracle"
	case "oceanbase-oracle":
		return "oceanbase"
	case "duckdb-2":
		return "duckdb"
	case "etcd2":
		return "etcd"
	case "gbase8a", "gbase8s", "gbase8c":
		return "gbase"
	case "prestosql":
		return "presto"
	case "ignite", "ignite3":
		return "apache_ignite"
	case "kylin":
		return "apache_kylin"
	case "dameng":
		return "dm"
	case "transwarp":
		return "transwarp-inceptor"
	case "argo":
		return "hive"
	}
	return d.Key
}

func (w *workspace) declareDriverActionsOf(d *driver) {
	s := &w.drivers
	wants := !d.Installed || d.Outdated
	idle := s.work == noDriverWork || s.work == installingDriver // others may wait for it
	switch {
	case wants && s.active(d.Key):
		doing := "Installing"
		if d.Installed {
			doing = "Updating"
		}
		progressRing(s.progress[d.Key], doing)
		if !d.JDBC && s.stop != nil && quietGlyph("Cancel install", 28, lucide.X, 14).Clicked() {
			w.cancelDriver(d.Key)
		}
	case wants && s.queued(d.Key):
		button := ui.ButtonBase(tr("Queued")).Height(28).PadX(10).Gap(8).Items(ui.Center).Radius(6).Border(1, installedFill.WithAlpha(0.3)).Background(installedFill.WithAlpha(0.1)).
			Hover(ui.Look{}.Background(installedFill.WithAlpha(0.15))).Focus(focusLook())
		button.Children(func() {
			ui.Icon(lucide.Clock3).Size(14, 14).Color(installedInk)
			ui.Text(tr("Queued")).FontSize(12).Weight(gfx.WeightMedium).Color(installedInk)
		})
		if enabled(button, idle).Clicked() {
			key := d.Key
			ui.After(func() { s.leave(key) })
		}
	case d.Outdated && d.Installed:
		if enabled(driverButton("Update", outlineButton, noIcon, 28), idle).Clicked() {
			w.installDriver(d.Key)
		}
	case !d.Installed:
		if enabled(driverButton("Install", primaryButton, &lucide.Download, 28).Gap(8), idle).Clicked() {
			w.installDriver(d.Key)
		}
		if d.JDBC {
			break
		}
		if s.work == importingDriver && s.of == d.Key {
			ui.Row().Size(28, 28).Center().Children(func() { turning(14, mutedInk) })
		} else if button := quietGlyph("Import local driver file", 28, lucide.FileUp, 14); enabled(button, s.work == noDriverWork).Clicked() {
			key := d.Key
			ui.After(func() { w.importDriver(key) })
		}
	}
	if d.Installed && enabled(driverButton("Uninstall", dangerButton, noIcon, 28), s.work == noDriverWork && !s.queued(d.Key)).Clicked() {
		w.uninstallDriver(d.Key)
	}
}

// importDriver installs a file the user has: the driver itself, or a package with it.
func (w *workspace) importDriver(key string) {
	paths, err := app.OpenFiles(app.OpenFileOptions{Title: "Choose driver file"})
	path, ok := w.picked(paths, err)
	if !ok {
		return
	}
	label := w.drivers.label(key)
	if lower := strings.ToLower(path); strings.HasSuffix(lower, ".zip") || strings.HasSuffix(lower, ".tar.zst") {
		w.importPackage(path)
		return
	}
	w.doWork(importingDriver, key, "drivers.import", map[string]string{"driver": key, "path": path}, new(any), func(err error) {
		if err != nil {
			w.warn(trf("Failed to import %s driver: %s", label, err))
			return
		}
		w.say(trf("%s driver imported", label))
	})
}

func (w *workspace) importDriverPackage() {
	paths, err := app.OpenFiles(app.OpenFileOptions{Title: "Choose offline driver package", Filters: []app.FileFilter{{Name: "Driver package", Pattern: "*.zip;*.zst"}}})
	if path, ok := w.picked(paths, err); ok {
		w.importPackage(path)
	}
}

func (w *workspace) importPackage(path string) {
	s := &w.drivers
	s.result = driverProgress{}
	w.workOn(importingDrivers, "", "drivers.importPackage", map[string]string{"path": path}, func(failure string, _ bool) {
		result := s.result.Imported
		w.readJDBC(false)
		if failure != "" || result == nil {
			w.warn(trf("Offline import failed: %s", failure))
			return
		}
		switch message := result.message(s.label); {
		case len(result.Failures) > 0:
			w.warn(tr(message))
		default:
			w.say(tr(message))
		}
	})
}

// message tells what was imported.
func (r *driverImport) message(label func(string) string) string {
	switch {
	case len(r.Failures) > 0:
		first := r.Failures[0]
		item := label(first.Key)
		if first.Java {
			item = "JRE " + first.Key
		}
		return trf("Offline import finished with problems: %d item(s) failed, installed %d JRE(s) and %d driver(s). %s: %s", len(r.Failures), r.Runtimes, r.Drivers, item, first.Error)
	case r.Runtimes > 0 && r.Drivers > 0:
		return trf("Offline import complete. Installed %d JRE(s) and %d driver(s).", r.Runtimes, r.Drivers)
	case r.Runtimes > 0:
		return trf("Offline import complete. Installed %d JRE(s).", r.Runtimes)
	}
	return trf("Offline import complete. Installed %d driver(s).", r.Drivers)
}

// driverBadge is a small text on a rounded ground.
func driverBadge(text string, fill, tint gfx.Color) {
	ui.Row().Height(19.7).PadX(8).Shrink(0).Items(ui.Center).Radius(10).Background(fill).Children(func() {
		ui.Text(text).FontSize(11).Color(tint)
	})
}

// progressRing is how far an installation is, in a circle.
func progressRing(progress *driverProgress, doing string) {
	percent := max(progress.percent(), 0)
	title := firstText(progress.text(), tr(doing))
	ui.Row().Hit(ui.ID(), title).Size(32, 32).Shrink(0).Center().Tooltip(title).Draw(func(d *ui.DrawContext) {
		drawArc(d, 1, installedInk.WithAlpha(0.2))
		if percent > 0 {
			drawArc(d, float32(percent)/100, installedInk)
		}
	}).Children(func() {
		ui.Text(strconv.Itoa(percent)).FontSize(10).Mono().Weight(gfx.WeightSemibold).Color(installedInk)
	})
}

// drawArc draws a share of a circle from its top, clockwise.
func drawArc(d *ui.DrawContext, share float32, color gfx.Color) {
	path := d.Canvas.PathBuilder()
	path.Arc(16, 16, 13, -90, share*360)
	d.Canvas.DrawPath(path.Path(32, 32), d.Rect, gfx.PathStyle{Stroke: color, StrokeWidth: 3, Cap: gfx.CapRound})
}
