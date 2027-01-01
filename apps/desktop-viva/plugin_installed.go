package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

func (w *workspace) declareInstalled() {
	s := &w.plugins
	if !s.loaded {
		ui.Row().FillWidth().Basis(0).Grow(1).Center().Children(func() { turning(16, mutedInk) })
		return
	}
	if len(s.installed) == 0 {
		declareNoPlugins(lucide.PackageCheck, "No plugins installed", "Install a signed .dbxp, or explicitly enable unsigned packages for local development.")
		return
	}
	w.declareUpdates()
	chosen := s.plugin(s.chosen)
	if chosen == nil {
		chosen = s.installed[0]
	}
	narrow := ui.PageBounds().Width < 900
	body := ui.Row().FillWidth().Gap(16)
	if narrow {
		body = ui.Column().FillWidth().Gap(12)
	}
	body.Basis(0).Grow(1).MinHeight(0).PadBottom(20).Children(func() {
		list := ui.Scroll().Shrink(0)
		if narrow {
			list.FillWidth().MaxHeight(200)
		} else {
			list.Width(260).FillHeight()
		}
		list.Children(func() {
			ui.Column().FillWidth().Gap(4).Children(func() {
				for _, plugin := range s.installed {
					ui.Key(plugin.Manifest.ID)
					w.declareInstalledRow(plugin, plugin == chosen)
				}
			})
		})
		ui.Key(chosen.Manifest.ID)
		ui.Scroll().Basis(0).Grow(1).FillHeight().MinWidth(0).Children(func() {
			pluginCard().Pad(16).Gap(16).Children(func() { w.declarePlugin(chosen) })
		})
	})
}

func (w *workspace) declareUpdates() {
	s := &w.plugins
	updates := s.updates()
	switch {
	case s.offering:
		ui.Text(tr("Checking for plugin updates…")).FontSize(12).Color(mutedInk)
	case s.failure != "":
		pluginNotice(tr("Plugin updates cannot be checked")+" · "+s.failure, lucide.CircleAlert, warning)
	case len(s.problems) > 0:
		pluginNotice(tr("Some plugin repositories failed to check; update status may be incomplete."), lucide.CircleAlert, warning)
	case len(updates) == 0:
		ui.Text(tr("All installed plugins are up to date.")).FontSize(12).Color(mutedInk)
	}
	if len(updates) == 0 {
		return
	}
	ui.Row().FillWidth().Shrink(0).PadX(16).PadY(10).Gap(12).Items(ui.Center).Radius(8).Border(1, warning.WithAlpha(0.3)).Background(warning.WithAlpha(0.08)).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
			ui.Text(trf("Plugin updates available (%d)", len(updates))).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
			ui.Wrap(tr("Updates verify signatures and checksums, and keep the previous version for one-click rollback.")).FontSize(12).LineHeight(16).Color(mutedInk)
		})
		icon := &lucide.Download
		if len(s.queue) > 0 {
			icon = nil
		}
		if enabled(driverButton("Update all", primaryButton, icon, 32), s.busy == "").Clicked() {
			w.updatePlugins()
		}
	})
}

func (w *workspace) declareInstalledRow(plugin *plugin, chosen bool) {
	s, m := &w.plugins, &plugin.Manifest
	row := ui.ButtonBase(m.Name).FillWidth().Height(52).PadX(8).Gap(10).Items(ui.Center).Justify(ui.Start).Radius(8).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	if chosen {
		row.Background(muted)
	}
	row.Children(func() {
		w.pluginPicture(m.ID, m.Icon, m.Name, 32)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
			ui.Text(m.Name).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			ui.Text("v" + m.Version).FontSize(11).Color(mutedInk).Ellipsis()
		})
		if !plugin.Compatibility.Compatible {
			ui.Icon(lucide.TriangleAlert).Size(14, 14).Shrink(0).Color(danger)
		} else if s.update(m.ID) != nil {
			ui.Slot().Size(8, 8).Shrink(0).Radius(4).Background(newsDot)
		}
	})
	if row.Clicked() {
		s.chosen = m.ID
	}
}

// declarePlugin shows an installed plugin and what can be done with it.
func (w *workspace) declarePlugin(plugin *plugin) {
	s, m := &w.plugins, &plugin.Manifest
	free := s.busy == ""
	ui.Row().FillWidth().Gap(12).Items(ui.Start).Children(func() {
		w.pluginPicture(m.ID, m.Icon, m.Name, 40)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
			ui.Text(m.Name).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			ui.Wrap(firstText(m.Description, tr("No description provided."))).FontSize(12).LineHeight(20).Color(mutedInk).FillWidth()
			ui.Text(m.ID + " · v" + m.Version + " · " + m.Publisher).FontSize(10).Mono().Color(mutedInk).Ellipsis()
		})
	})
	ui.Flow().FillWidth().Gap(8).Children(func() {
		if offer := s.update(m.ID); offer != nil {
			icon := &lucide.Download
			if s.busy == offer.key() {
				icon = nil
			}
			label := trf("Update to v%s", offer.Latest)
			if enabled(textButton(label, primaryButton, icon), free).Clicked() {
				w.wantOffer(offer)
			}
		}
		if enabled(driverButton("Rollback", outlineButton, &lucide.RotateCcw, 32), free).Clicked() {
			s.rolling = plugin
		}
		if enabled(driverButton("Uninstall", outlineButton, &lucide.Trash2, 32), free).Clicked() {
			s.removing = plugin
		}
		w.declarePluginLinks(m.Source, m.Homepage)
	})
	if !plugin.Compatibility.Compatible {
		pluginNotice(tr("Compatibility checks failed")+"\n"+strings.Join(plugin.Compatibility.Errors, "\n"), lucide.CircleAlert, danger)
	}
	settingLabel("Permissions")
	if m.Entrypoints.Backend != nil {
		pluginNotice(tr("This plugin contains a program that runs with your user permissions. DBX does not limit what it reads, changes or sends."), lucide.TriangleAlert, warning)
	}
	declarePermissions(m.Permissions)
	w.declareAccess(plugin)
	w.declareParts(plugin)
}

// pluginParts are what a plugin can add, in the words of the web client.
var pluginParts = []struct{ kind, label string }{
	{"connection-provider", "Connection provider"}, {"workbench", "Workbenches"}, {"filesystem-provider", "Filesystem providers"},
}

// declareParts lists what the plugin adds to DBX.
func (w *workspace) declareParts(plugin *plugin) {
	for _, part := range pluginParts {
		var found []pluginContribution
		for _, contribution := range plugin.Manifest.Contributions {
			if contribution.Type == part.kind {
				found = append(found, contribution)
			}
		}
		if len(found) == 0 {
			continue
		}
		ui.Key(part.kind)
		ui.Column().FillWidth().Gap(8).Children(func() {
			settingLabel(part.label)
			for _, contribution := range found {
				ui.Key(contribution.ID)
				ui.Column().FillWidth().Pad(12).Gap(2).Radius(8).Border(1, hairline).Children(func() {
					ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
						ui.Text(contribution.Label).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Basis(0).Grow(1)
						if part.kind == "workbench" && plugin.Compatibility.Compatible && messageButton("Open workbench", outlineButton, nil).Clicked() {
							ui.After(func() {
								w.openPluginView("", pluginPlace{Plugin: plugin.Manifest.ID, Contribution: contribution.ID, Context: map[string]any{"workbenchId": randomID()}}, false)
							})
						}
					})
					ui.Text(firstText(contribution.Description, contribution.ID)).FontSize(12).Color(mutedInk).Ellipsis()
					if part.kind == "connection-provider" {
						w.declareConnectionsOf(plugin, contribution.ID)
					}
					if part.kind == "filesystem-provider" && plugin.Compatibility.Compatible {
						w.declareBrowsing(plugin, contribution.ID)
					}
				})
			}
		})
	}
	if codecs := slices.DeleteFunc(slices.Clone(plugin.Manifest.Capabilities), func(c pluginCapability) bool { return c.Label == "" }); len(codecs) > 0 {
		settingLabel("Capabilities")
		ui.Flow().FillWidth().Gap(6).Children(func() {
			for _, codec := range codecs {
				ui.Key(codec.ID)
				pluginBadge(codec.Label, ink)
			}
		})
	}
}

// declareConnectionsOf are the connections of a plugin, and the way to another one.
func (w *workspace) declareConnectionsOf(plugin *plugin, id string) {
	kind := pluginConnectionKind(plugin.Manifest.ID, id, "")
	provider := w.plugins.provider(&kind)
	ui.Flow().FillWidth().MarginTop(8).Gap(8).Children(func() {
		if provider != nil && messageButton("New Connection", primaryButton, &lucide.Plus).Clicked() {
			ui.After(func() { w.newConnectionOf(provider) })
		}
		for i := range w.connections {
			c := &w.connections[i]
			if c.PluginID != plugin.Manifest.ID || c.Provider != id {
				continue
			}
			ui.Key(c.ID)
			if wordedButton(c.Name, outlineButton, &lucide.Pencil, 26, 11).Tooltip(tr("Edit Connection")).Clicked() {
				ui.After(func() { w.editConnection(c.ID) })
			}
		}
	})
}

// declareBrowsing opens the files of a provider, over each of the connections of the plugin.
func (w *workspace) declareBrowsing(plugin *plugin, id string) {
	browse := func(button ui.Box, connection string) {
		if button.Clicked() {
			ui.After(func() { w.openFiles(connection, filesPlace{Plugin: plugin.Manifest.ID, Provider: id}) })
		}
	}
	ui.Flow().FillWidth().MarginTop(8).Gap(8).Children(func() {
		any := false
		for i := range w.connections {
			if c := &w.connections[i]; c.PluginID == plugin.Manifest.ID {
				any = true
				ui.Key(c.ID)
				browse(wordedButton(c.Name, outlineButton, &lucide.FolderOpen, 26, 11).Tooltip(tr("Browse")), c.ID)
			}
		}
		if !any {
			browse(messageButton("Browse", outlineButton, &lucide.FolderOpen), "")
		}
	})
}

// declareRollBack asks before the version before comes back.
func (w *workspace) declareRollBack() {
	plugin := w.plugins.rolling
	if plugin == nil {
		return
	}
	keepID := dialogPart("roll back plugin", "keep")
	kept, agreed := false, false
	dismissed, closed := dialog{title: tr("Rollback") + " · " + plugin.Manifest.Name, width: 420, focus: keepID}.declare(func() {
		ui.Wrap(tr("Roll back this plugin to the previous installed version?")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		kept = textButton(tr("Cancel"), outlineButton, nil).Hit(keepID, tr("Cancel")).Clicked()
		agreed = textButton(tr("Rollback"), primaryButton, nil).Clicked()
	})
	if agreed {
		id := plugin.Manifest.ID
		ui.After(func() {
			w.changePlugin(id, "plugins.rollback", map[string]string{"id": id}, func(version string) string { return trf("Rolled back to %s", version) })
		})
	}
	if kept || agreed || dismissed || closed {
		w.plugins.rolling = nil
	}
}
