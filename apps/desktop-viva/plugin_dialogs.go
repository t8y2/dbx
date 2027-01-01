package main

import (
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/markdown"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// installQuestion is what the user is asked before a plugin is installed.
type installQuestion struct {
	offer       *pluginOffer
	request     installRequest // when it is no offer
	permissions []string       // what it may do that it did not before
}

func (w *workspace) declareInstallQuestion() {
	s := &w.plugins
	question := s.asks
	if question == nil {
		return
	}
	title, source := tr("Install a plugin package"), firstText(question.request.Path, question.request.URL)
	button := "Install"
	program := tr("A plugin can contain a program that runs with your user permissions. DBX does not limit what such a program reads, changes or sends.")
	offer := question.offer
	if offer != nil {
		title, source = trf("Install %s %s?", offer.Name, offer.Latest), offer.Publisher+" · "+offer.Repository.Name
		if offer.Installed != "" {
			button = "Update"
			title = trf("Update %s to %s?", offer.Name, offer.Latest)
		}
		program = ""
		if offer.Native {
			program = tr("This plugin contains a program that runs with your user permissions. DBX does not limit what it reads, changes or sends.")
		}
	}
	keepID := dialogPart("install plugin", "keep")
	kept, agreed := false, false
	dismissed, closed := dialog{title: title, icon: &lucide.Puzzle, calm: true, width: 520, focus: keepID}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Text(source).FontSize(12).Color(mutedInk).Ellipsis().FillWidth()
			if program != "" {
				pluginNotice(program, lucide.TriangleAlert, warning)
			}
			if question.request.AllowUnsigned {
				pluginNotice(tr("Unsigned plugins can run native code with your user permissions. Enable this only for packages you built and trust."), lucide.TriangleAlert, danger)
			}
			if offer == nil {
				return
			}
			if change := offer.Change; change != nil {
				change.declare()
			}
			label := "Permissions"
			if offer.Installed != "" {
				label = "New permissions"
			}
			settingLabel(label)
			declarePermissions(question.permissions)
		})
	}, func() {
		ui.Spacer()
		kept = textButton(tr("Cancel"), outlineButton, nil).Hit(keepID, tr("Cancel")).Clicked()
		agreed = textButton(tr(button), primaryButton, nil).Clicked()
	})
	if agreed {
		if offer != nil {
			ui.After(func() { w.installOffer(offer) })
		} else {
			ui.After(func() { w.install(firstText(question.request.Path, question.request.URL), question.request) })
		}
	}
	if kept || agreed || dismissed || closed {
		s.asks = nil
	}
}

// declarePermissions lists permissions as their authors wrote them, as the web client does.
func declarePermissions(permissions []string) {
	if len(permissions) == 0 {
		ui.Text(tr("No special permissions declared.")).FontSize(12).Color(mutedInk)
		return
	}
	ui.Flow().FillWidth().Gap(6).Children(func() {
		for _, permission := range permissions {
			ui.Key(permission)
			tint := ink
			if isSensitive(permission) {
				tint = danger
			}
			pluginBadge(permission, tint)
		}
	})
}

// declare says from where an update comes that is not from where the plugin was.
func (c *sourceChange) declare() {
	pluginNotice(tr("The candidate update comes from a different repository, publisher, or signing key than the recorded install. Updating replaces the plugin and records the new source."), lucide.TriangleAlert, warning)
	for _, line := range []struct {
		label string
		was   [2]string
	}{{"Repository", c.Repository}, {"Publisher", c.Publisher}, {"Signing key", c.SigningKey}} {
		if line.was[0] == line.was[1] {
			continue
		}
		ui.Key(line.label)
		ui.Row().FillWidth().Gap(8).Children(func() {
			ui.Text(tr(line.label)).FontSize(12).Color(mutedInk).Width(110).Shrink(0)
			ui.Text(firstText(line.was[0], "—") + " → " + line.was[1]).FontSize(12).Color(ink).Ellipsis().Basis(0).Grow(1)
		})
	}
}

// declareRemoval asks before a plugin is uninstalled, or says what needs it.
func (w *workspace) declareRemoval() {
	s := &w.plugins
	doomed := s.removing
	if doomed == nil {
		return
	}
	name, used := doomed.Manifest.Name, len(doomed.Connections) > 0
	title := trf("Uninstall %s?", name)
	if used {
		title = tr("Plugin connections must be removed first")
	}
	keepID := dialogPart("uninstall plugin", "keep")
	kept, agreed := false, false
	dismissed, closed := dialog{title: title, width: 440, focus: keepID}.declare(func() {
		if used {
			ui.Wrap(trf("%s is still used by these saved connections. Deleting a connection also removes its stored settings:", name) + "\n\n" + strings.Join(doomed.Connections, "\n")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
		}
	}, func() {
		ui.Spacer()
		kept = textButton(tr("Cancel"), outlineButton, nil).Hit(keepID, tr("Cancel")).Clicked()
		if !used {
			agreed = textButton(tr("Uninstall"), dangerButton, nil).Clicked()
		}
	})
	if agreed {
		id := doomed.Manifest.ID
		ui.After(func() {
			w.changePlugin(id, "plugins.uninstall", map[string]string{"id": id}, func(string) string { return trf("Uninstalled %s", name) })
		})
	}
	if kept || agreed || dismissed || closed {
		s.removing = nil
	}
}

// declareOffer shows all there is to know of an offer.
func (w *workspace) declareOffer() {
	s := &w.plugins
	offer := s.detail
	if offer == nil {
		return
	}
	dismissed, closed := dialog{name: "plugin offer", title: offer.Name + "  v" + firstText(offer.Installed, offer.Latest), width: 760, height: min(ui.PageBounds().Height*0.9, 640)}.declare(func() {
		ui.Column().Fill().Gap(12).Children(func() {
			ui.Row().FillWidth().Shrink(0).Gap(12).Items(ui.Center).Children(func() {
				w.pluginPicture(offer.ID, offer.Icon, offer.Name, 48)
				ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
					ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
						if offer.Verified {
							ui.Icon(lucide.BadgeCheck).Size(14, 14).Shrink(0).Color(succeededFill)
						}
						publisher := ui.ButtonBase(tr("Publisher") + ": " + offer.Publisher).Radius(4).Focus(focusLook())
						publisher.Children(func() {
							ui.Text(offer.Publisher).FontSize(12).Weight(gfx.WeightMedium).Color(primaryInk)
						})
						if publisher.Clicked() {
							s.publisher, s.detail, s.tab = offer.Publisher, nil, marketplace
						}
						ui.Text(" · " + offer.Repository.Name).FontSize(12).Color(mutedInk).Ellipsis()
					})
					ui.Text(offer.ID).FontSize(10).Mono().Color(mutedInk).Ellipsis()
				})
				w.declareOfferButton(offer)
			})
			if obstacle := offer.obstacle(); obstacle != "" {
				pluginNotice(obstacle, lucide.CircleAlert, warning)
			}
			tabs := []string{"Overview", "Update history", "Permissions", "Repository"}
			if s.detailTab == "" {
				s.detailTab = tabs[0]
			}
			ui.Row().FillWidth().Height(32).Shrink(0).Pad(3).Radius(6).Background(muted).Children(func() {
				for _, tab := range tabs {
					ui.Key(tab)
					tint := mutedInk
					button := ui.TabBase(&s.detailTab, tab, tr(tab)).Basis(0).Grow(1).FillHeight().Center().Radius(4).Focus(focusLook())
					if s.detailTab == tab {
						tint = ink
						button.Background(paper).Shadow(gfx.ShadowSM)
					}
					button.Children(func() { ui.Text(tr(tab)).FontSize(12).Weight(gfx.WeightMedium).Color(tint).Ellipsis() })
				}
			})
			ui.Key(s.detailTab)
			ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
				ui.Column().FillWidth().Gap(12).PadY(4).Children(func() {
					switch s.detailTab {
					case "Overview":
						w.declareOverview(offer)
					case "Update history":
						w.declareVersions(offer)
					case "Permissions":
						if offer.Native {
							pluginNotice(tr("This plugin contains a program that runs with your user permissions. DBX does not limit what it reads, changes or sends."), lucide.TriangleAlert, warning)
						}
						declarePermissions(offer.Permissions)
					default:
						declareOfferFacts([][2]string{
							{"Repository", offer.Repository.Name}, {"Publisher", offer.Publisher}, {"Current target", offer.Target},
							{"Status", tr(offerLabels[offer.Status])}, {"Verified", tr(map[bool]string{true: "Verified", false: "Not verified"}[offer.Verified])},
						})
					}
				})
			})
		})
	}, nil)
	if dismissed || closed {
		s.detail = nil
	}
}

func declareOfferFacts(facts [][2]string) {
	ui.Grid(150).FillWidth().Gap(12).Children(func() {
		for _, fact := range facts {
			ui.Key(fact[0])
			ui.Column().FillWidth().Pad(12).Gap(4).Radius(8).Border(1, hairline).Children(func() {
				ui.Text(tr(fact[0])).FontSize(12).Color(mutedInk).Ellipsis()
				ui.Text(fact[1]).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			})
		}
	})
}

func (w *workspace) declareOverview(offer *pluginOffer) {
	ui.Wrap(firstText(offer.Description, tr("No description provided."))).FontSize(14).LineHeight(24).Color(mutedInk).FillWidth()
	declareOfferFacts([][2]string{{"Latest version", "v" + offer.Latest}, {"License", firstText(offer.License, tr("License not specified"))}, {"Release date", firstText(releaseDate(offer.Released), "—")}})
	ui.Flow().FillWidth().Gap(6).Children(func() {
		for i, tag := range offer.Tags {
			ui.KeyInt(i)
			pluginBadge(tag, mutedInk)
		}
	})
	w.declarePluginLinks(offer.Source, offer.Homepage)
}

// declarePluginLinks lead to where a plugin is made.
func (w *workspace) declarePluginLinks(source, homepage string) {
	ui.Row().Gap(8).Children(func() {
		if source != "" && driverButton("Source repository", outlineButton, &lucide.GitHub, 30).Clicked() {
			w.openURL(source)
		}
		if homepage != "" && strings.TrimRight(homepage, "/") != strings.TrimRight(source, "/") && driverButton("Homepage", outlineButton, &lucide.Globe, 30).Clicked() {
			w.openURL(homepage)
		}
	})
}

func (w *workspace) declareVersions(offer *pluginOffer) {
	if len(offer.Versions) == 0 {
		ui.Text(tr("No version history available.")).FontSize(12).Color(mutedInk)
	}
	for i := range offer.Versions {
		version := &offer.Versions[i]
		ui.Key(version.Version)
		ui.Column().FillWidth().Pad(12).Gap(8).Radius(8).Border(1, hairline).Children(func() {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text("v" + version.Version).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
				if date := releaseDate(version.Released); date != "" {
					ui.Text(trf("Released %s", date)).FontSize(12).Color(mutedInk)
				}
			})
			if version.Notes == "" {
				ui.Text(tr("No release notes provided.")).FontSize(12).Color(mutedInk)
				return
			}
			if version.text == nil {
				version.text = &markdown.State{Source: version.Notes, AutoHeight: true, Selectable: true}
				version.text.Pointer = w.followLink(version.text)
			}
			version.text.Style, version.text.Look = markdown.Style{Size: 12, LineHeight: 20, CodeSize: 11}, markdownLook
			markdown.View(version.Version, version.text).FillWidth()
		})
	}
}
