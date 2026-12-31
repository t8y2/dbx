package main

import (
	"cmp"
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// jdbcPlugin is the plugin that runs JDBC drivers.
type jdbcPlugin struct {
	Installed  bool   `json:"installed"`
	Version    string `json:"version"`
	Compatible bool   `json:"compatible"`
	Latest     string `json:"latest_version"`
	Outdated   bool   `json:"update_available"`
}

type jdbcFile struct {
	Name     string `json:"name"`
	FileName string `json:"file_name"` // of one in a bundle
	Path     string `json:"path"`
	Size     int64  `json:"size"`
	Bundle   string `json:"bundle_id"`
}

// jdbcBundle is a driver with the JARs it needs, from Maven or from the user.
type jdbcBundle struct {
	ID           string     `json:"id"`
	Name         string     `json:"name"`
	Coordinate   string     `json:"coordinate"`
	Repositories []string   `json:"repositories"`
	Files        []jdbcFile `json:"artifacts"`
}

func (b *jdbcBundle) size() (total int64) {
	for _, file := range b.Files {
		total += file.Size
	}
	return total
}

type jdbcStore struct {
	Plugin  *jdbcPlugin  `json:"plugin"`
	Drivers []jdbcFile   `json:"drivers"`
	Maven   []jdbcBundle `json:"maven"`
	Local   []jdbcBundle `json:"local"`

	loaded     bool
	search     string
	path       string
	coordinate string
	repository string
	own        string // the repository of the user
}

func (s *jdbcStore) outdated() bool { return s.Plugin != nil && s.Plugin.Outdated }

// jdbcItem is a line of the list.
type jdbcItem struct {
	kind, id     string // for the core
	title, about string
	source       string
	size         int64
}

func (s *jdbcStore) items() []jdbcItem {
	var items []jdbcItem
	for i := range s.Local {
		b := &s.Local[i]
		names := make([]string, len(b.Files))
		for j, file := range b.Files {
			names[j] = file.FileName
		}
		items = append(items, jdbcItem{"local", b.ID, b.Name, trf("%d JARs - %s", len(names), strings.Join(names, ", ")), "Manual", b.size()})
	}
	for i := range s.Maven {
		b := &s.Maven[i]
		items = append(items, jdbcItem{"maven", b.ID, b.Coordinate, trf("%d JARs - %s", len(b.Files), strings.Join(b.Repositories, ", ")), "Maven", b.size()})
	}
	for _, file := range s.Drivers {
		if file.Bundle == "" {
			items = append(items, jdbcItem{"manual", file.Path, file.Name, file.Path, "Manual", file.Size})
		}
	}
	slices.SortStableFunc(items, func(a, b jdbcItem) int { return cmp.Compare(strings.ToLower(a.title), strings.ToLower(b.title)) })
	return items
}

// readJDBC reads the drivers, and when online whether the plugin has an update.
func (w *workspace) readJDBC(online bool) {
	s := &w.drivers.jdbc
	read := func(online bool) {
		w.background.run(func() func() {
			var read jdbcStore
			err := w.core.call("jdbc.list", map[string]bool{"online": online}, &read)
			return func() {
				s.loaded = true
				if err != nil {
					w.report(err)
					return
				}
				s.Drivers, s.Maven, s.Local = read.Drivers, read.Maven, read.Local
				if read.Plugin != nil {
					s.Plugin = read.Plugin
				}
			}
		})
	}
	if !s.loaded {
		read(false)
	}
	if online {
		read(true)
	} else if s.loaded {
		read(false)
	}
}

func (w *workspace) installJDBCPlugin() {
	w.workOn(installingPlugin, "", "jdbc.installPlugin", struct{}{}, func(failure string, _ bool) {
		if failure != "" {
			w.warn(failure)
		} else {
			w.say(tr("JDBC plugin installed"))
		}
		w.readJDBC(true)
	})
}

// changeJDBC calls a method that changes the drivers and reads them again.
func (w *workspace) changeJDBC(work driverWork, method string, params any, done string, then func()) {
	w.doWork(work, "", method, params, new(any), func(err error) {
		if err != nil {
			w.warn(err.Error())
		} else {
			w.say(tr(done))
			if then != nil {
				then()
			}
		}
		w.readJDBC(true)
	})
}

func (w *workspace) importJARs(paths []string) {
	w.changeJDBC(importingDriver, "jdbc.import", map[string][]string{"paths": paths}, trf("Imported %d driver file(s)", len(paths)), func() { w.drivers.jdbc.path = "" })
}

func (w *workspace) installMaven() {
	s := &w.drivers.jdbc
	params := map[string]any{"coordinate": strings.TrimSpace(s.coordinate), "repositories": []string{s.from()}}
	w.changeJDBC(installingMaven, "jdbc.installMaven", params, "JDBC Maven driver installed", func() { s.coordinate = "" })
}

var mavenRepositories = words{
	{"https://repo.maven.apache.org/maven2/", "Maven Central"},
	{"https://maven.aliyun.com/repository/public", "Aliyun"},
	{"https://repo.huaweicloud.com/repository/maven", "Huawei Cloud"},
	{"https://mirrors.cloud.tencent.com/nexus/repository/maven-public", "Tencent Cloud"},
	{"custom", "Custom"},
}

// from is the repository to install from.
func (s *jdbcStore) from() string {
	if s.repository == "custom" {
		return strings.TrimSpace(s.own)
	}
	return s.repository
}

func (w *workspace) declareJDBC(narrow bool) {
	s := &w.drivers.jdbc
	free := w.drivers.work == noDriverWork
	if s.repository == "" {
		s.repository = mavenRepositories[0].value
	}
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).PadTop(28).Gap(driverGap).Children(func() {
		w.declareJDBCPlugin(narrow)
		ui.Column().FillWidth().Shrink(0).Gap(12).Children(func() {
			settingLabel("JDBC driver JARs")
			ui.TextField(&s.search, tr("Search JDBC driver name or path..."), tr("Search JDBC driver name or path...")).Icon(lucide.Search).FillWidth().Height(32)
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				field := ui.TextField(&s.path, tr("Driver path"), "/path/to/driver.jar").Basis(0).Grow(1).MinWidth(0)
				given := strings.TrimSpace(s.path) != "" && free
				if (enabled(textButton("Import Path", outlineButton, nil), given).Clicked() || field.Submitted()) && given {
					w.importJARs([]string{strings.TrimSpace(s.path)})
				}
				if enabled(textButton("Import JAR", primaryButton, &lucide.FolderOpen), free).Clicked() {
					ui.After(w.chooseJARs)
				}
			})
			maven := ui.Row().FillWidth().Gap(8).Items(ui.Center)
			if narrow {
				maven = ui.Column().FillWidth().Gap(8)
			}
			ready := strings.TrimSpace(s.coordinate) != "" && s.from() != "" && free
			install := false
			maven.Children(func() {
				field := ui.TextField(&s.coordinate, tr("Maven coordinate"), tr("Maven coordinate, e.g. org.postgresql:postgresql:42.7.7"))
				if narrow {
					field.FillWidth()
				} else {
					field.Basis(0).Grow(1).MinWidth(0)
				}
				var box ui.Box
				s.repository, box = choose("Maven repository", s.repository, mavenRepositories.options())
				box.Width(180).FontSize(12).Shrink(0)
				install = field.Submitted()
				if w.drivers.work == installingMaven {
					turning(16, mutedInk)
				}
				button := textButton("Install from Maven", primaryButton, &lucide.Download)
				install = enabled(button, ready).Clicked() || install
			})
			if s.repository == "custom" {
				install = ui.TextField(&s.own, tr("Repository"), "https://repo.example.com/repository/maven-public").FillWidth().Submitted() || install
			}
			if install && ready {
				w.installMaven()
			}
		})
		ui.Scroll().FillWidth().Basis(0).Grow(1).MinHeight(100).Radius(10).Border(1, hairline).Children(func() {
			items, query := s.items(), strings.ToLower(strings.TrimSpace(s.search))
			shown := slices.DeleteFunc(slices.Clone(items), func(item jdbcItem) bool {
				return !strings.Contains(strings.ToLower(fmt.Sprint(item.title, " ", item.about, " ", item.size)), query)
			})
			message := ""
			switch {
			case !s.loaded:
				message = "Loading..."
			case len(items) == 0:
				message = "No JDBC drivers imported yet."
			case len(shown) == 0:
				message = "No matching drivers."
			}
			if message != "" {
				ui.Text(tr(message)).FontSize(14).Color(mutedInk).MarginSides(16, 16, 16, 16)
			}
			for i, item := range shown {
				ui.Key(item.kind + item.id)
				if i > 0 {
					rule()
				}
				w.declareJDBCItem(item, free)
			}
		})
	})
}

func (w *workspace) declareJDBCItem(item jdbcItem, free bool) {
	ui.Row().FillWidth().Shrink(0).Pad(12).Gap(12).Items(ui.Center).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(item.title).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
				ui.Row().Height(20).PadX(8).Shrink(0).Items(ui.Center).Radius(10).Border(1, hairline).Children(func() {
					ui.Text(tr(item.source)).FontSize(10).Weight(gfx.WeightMedium).Color(ink)
				})
			})
			ui.Text(item.about).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
		})
		smallText(storedSize(item.size))
		if enabled(glyphButton("Remove", 32, lucide.Trash2, 16), free).Clicked() {
			w.changeJDBC(removingDriver, "jdbc.delete", map[string]string{"kind": item.kind, "id": item.id}, "Driver removed", nil)
		}
	})
}

func (w *workspace) declareJDBCPlugin(narrow bool) {
	s := &w.drivers
	plugin := s.jdbc.Plugin
	free := s.work == noDriverWork
	ui.Row().FillWidth().Shrink(0).MinHeight(82).Pad(16).Radius(10).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Gap(12).Items(ui.Center).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
			settingLabel("DBX JDBC plugin")
			if plugin == nil {
				smallText(tr("Loading..."))
			} else if !plugin.Installed {
				smallText(tr("Not installed"))
			}
		})
		if plugin != nil {
			ui.Flow().Gap(12).Items(ui.Center).Justify(ui.End).Children(func() {
				if s.work == installingPlugin {
					progressRing(s.progress[""], "Downloading JDBC plugin")
				}
				if plugin.Installed {
					text, tint := trf("Installed: v%s", firstText(plugin.Version, "-")), installedInk
					if !plugin.Compatible {
						text, tint = tr("Incompatible protocol"), danger
					}
					ui.Text(text).FontSize(12).Color(tint)
					if plugin.Outdated {
						driverBadge("→ v"+plugin.Latest, outdatedFill.WithAlpha(0.15), outdatedInk)
						if enabled(textButton("Update", outlineButton, nil), free).Clicked() {
							w.installJDBCPlugin()
						}
					}
					if enabled(textButton("Uninstall", outlineButton, nil), free).Clicked() {
						w.changeJDBC(removingPlugin, "jdbc.uninstallPlugin", struct{}{}, "JDBC plugin uninstalled", nil)
					}
				} else if enabled(textButton("Install JDBC plugin", primaryButton, nil), free).Clicked() {
					w.installJDBCPlugin()
				}
				local := textButton("Local install", outlineButton, &lucide.FolderOpen).Tooltip(tr("For air-gapped machines: on another computer with internet access, download the official dbx-jdbc-plugin-*.zip from the DBX GitHub Releases page, transfer it here, and select it — no network access is needed on this machine."))
				if enabled(local, free).Clicked() {
					ui.After(w.chooseJDBCPlugin)
				}
			})
		}
	})
}

func (w *workspace) chooseJDBCPlugin() {
	paths, err := app.OpenFiles(app.OpenFileOptions{Title: "Choose JDBC plugin zip file", Filters: []app.FileFilter{{Name: "ZIP", Pattern: "*.zip"}}})
	if path, ok := w.picked(paths, err); ok {
		w.changeJDBC(installingPlugin, "jdbc.importPlugin", map[string]string{"path": path}, "JDBC plugin installed", nil)
	}
}

func (w *workspace) chooseJARs() {
	paths, err := app.OpenFiles(app.OpenFileOptions{Title: "Import JAR", AllowMultiple: true, Filters: []app.FileFilter{{Name: "JDBC Driver", Pattern: "*.jar"}}})
	if _, ok := w.picked(paths, err); ok {
		w.importJARs(paths)
	}
}
