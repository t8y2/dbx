package main

import (
	"fmt"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// pluginTab is a part of the Plugin Center.
type pluginTab string

const (
	marketplace      pluginTab = "Marketplace"
	installedPlugins pluginTab = "Installed"
	pluginSettings   pluginTab = "Settings"
)

var pluginIconColor = gfx.RGB(124, 58, 237)

// openPlugins shows the Plugin Center.
func (w *workspace) openPlugins(tab pluginTab) {
	s := &w.plugins
	if tab != "" || s.tab == "" {
		s.tab = pluginTab(firstText(string(tab), string(marketplace)))
	}
	opening := !s.open
	s.open = true
	w.showAside(&s.front)
	if opening {
		w.readPlugins(true)
		w.readRepositories()
	}
}

func (w *workspace) closePlugins() {
	s := &w.plugins
	s.open, s.front, s.detail, s.asks, s.removing = false, false, nil, nil, nil
}

func (w *workspace) declarePlugins() {
	s := &w.plugins
	ui.Key("plugin center")
	if _, paths := s.form.dropped.Dropped(); len(paths) > 0 && s.busy == "" {
		for _, path := range paths {
			if strings.HasSuffix(strings.ToLower(path), ".dbxp") {
				w.wantPackage(installRequest{Path: path})
				break
			}
		}
	}
	page := ui.Column().Basis(0).Grow(1).FillWidth().MinHeight(0).Items(ui.Center).Background(paper).DropFiles(&s.form.dropped)
	if s.form.dropped.Over() {
		page.Background(primaryInk.WithAlpha(0.06).Over(paper))
	}
	page.Children(func() {
		ui.Column().FillWidth().MaxWidth(1152).Basis(0).Grow(1).MinHeight(0).PadSides(20, 24, 0, 24).Gap(12).Children(func() {
			s.declareTabs()
			ui.Key(string(s.tab))
			switch s.tab {
			case installedPlugins:
				w.declareInstalled()
			case pluginSettings:
				w.declarePluginSettings()
			default:
				w.declareMarketplace()
			}
		})
	})
	w.declareOffer()
	w.declareInstallQuestion()
	w.declareRemoval()
	w.declareRollBack()
}

func (s *pluginStore) declareTabs() {
	ui.Row().FillWidth().Height(36).Shrink(0).Pad(3).Radius(8).Background(muted).Items(ui.Center).Children(func() {
		for _, tab := range []struct {
			pluginTab
			icon gfx.Icon
		}{{marketplace, lucide.Store}, {installedPlugins, lucide.PackageCheck}, {pluginSettings, lucide.Settings2}} {
			ui.Key(string(tab.pluginTab))
			tint := mutedInk
			button := ui.TabBase(&s.tab, tab.pluginTab, tr(string(tab.pluginTab))).Basis(0).Grow(1).FillHeight().Gap(6).Center().Radius(6).Focus(focusLook())
			if s.tab == tab.pluginTab {
				tint = ink
				button.Background(paper).Shadow(gfx.ShadowSM)
			}
			news := 0
			if tab.pluginTab == installedPlugins {
				news = len(s.updates())
			}
			button.Children(func() {
				ui.Icon(tab.icon).Size(14, 14).Color(tint)
				ui.Text(tr(string(tab.pluginTab))).FontSize(12).Weight(gfx.WeightMedium).Color(tint).Ellipsis()
				if news > 0 {
					ui.Row().Height(16).MinWidth(16).PadX(4).Radius(8).Center().Background(warning).Children(func() {
						ui.Text(fmt.Sprint(min(news, 99))).FontSize(10).Bold().Color(paper)
					})
				}
			})
		}
	})
}

// pluginCard is a box of the Plugin Center.
func pluginCard() ui.Box {
	return ui.Column().FillWidth().Shrink(0).Radius(10).Border(1, hairline).Background(barFill)
}

// pluginNotice is a line that says something about all of the page.
func pluginNotice(text string, icon gfx.Icon, tint gfx.Color) {
	ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(8).Items(ui.Start).Radius(8).Border(1, tint.WithAlpha(0.3)).Background(tint.WithAlpha(0.05)).Children(func() {
		ui.Icon(icon).Size(14, 14).Shrink(0).MarginTop(1).Color(tint)
		ui.Wrap(text).FontSize(12).LineHeight(18).Color(ink).Basis(0).Grow(1)
	})
}

// pluginPicture is the icon of a plugin in a frame, or the first letter of its name.
func (w *workspace) pluginPicture(id, icon, name string, size float32) {
	ui.Row().Size(size, size).Shrink(0).Radius(8).Border(1, hairline).Background(paper).Center().Clip().Children(func() {
		picture := w.pluginIcon(id, icon)
		if picture.Pix == nil {
			ui.Icon(lucide.Puzzle).Size(size/2, size/2).Color(mutedInk)
			return
		}
		side := size - 12
		scale := min(side/float32(picture.Width), side/float32(picture.Height))
		ui.Image(picture).Label(name).Size(float32(picture.Width)*scale, float32(picture.Height)*scale)
	})
}

func pluginBadge(text string, tint gfx.Color) ui.Box {
	return ui.Row().Height(20).PadX(6).Shrink(0).Radius(10).Center().Border(1, tint.WithAlpha(0.3)).Children(func() {
		ui.Text(text).FontSize(10).Color(tint).Ellipsis()
	})
}

const offerWidth, offerHeight = 304, 232

func (w *workspace) declareMarketplace() {
	s := &w.plugins
	query := strings.ToLower(strings.TrimSpace(s.search))
	var shown []*pluginOffer
	for _, offer := range s.offers {
		if (s.repository == "" || offer.Repository.ID == s.repository) && (s.publisher == "" || offer.Publisher == s.publisher) && offer.contains(query) {
			shown = append(shown, offer)
		}
	}
	look := &w.panes.layout
	sortOffers(shown, firstText(look.PluginOrder, byOfferName))
	w.declareMarketplaceBar(len(shown))
	for i, problem := range s.problems {
		ui.KeyInt(i)
		pluginNotice(problem[0]+": "+problem[1], lucide.CircleAlert, warning)
	}
	if s.failure != "" {
		pluginNotice(s.failure, lucide.CircleAlert, danger)
	}
	if s.offering && !s.offered {
		ui.Row().FillWidth().Basis(0).Grow(1).Center().Gap(8).Children(func() {
			turning(16, mutedInk)
			ui.Text(tr("Loading plugin marketplace")).FontSize(12).Color(mutedInk)
		})
		return
	}
	if len(shown) == 0 {
		declareNoPlugins(lucide.Store, "No plugins to show", "Configure a repository in Settings, or adjust the current search and filters.")
		return
	}
	width := min(ui.PageBounds().Width, 1152) - 48
	if !look.SidebarHidden {
		width = min(ui.PageBounds().Width-look.SidebarWidth, 1152) - 48
	}
	columns, height := max(int((width+12)/(offerWidth+12)), 1), float32(offerHeight)
	if look.PluginList {
		columns, height = 1, 76
	}
	var heads []int // the first offer of each row
	for i := 0; i < len(shown); i += columns {
		heads = append(heads, i)
	}
	ui.Key(fmt.Sprint("offers ", columns))
	ui.Scroll().FillWidth().Basis(0).Grow(1).Lazy().Children(func() {
		ui.Each(heads, func(head int) int { return head }, func(head int) {
			ui.Row().FillWidth().Height(height).MarginBottom(12).Gap(12).Children(func() {
				for column := range columns {
					i := head + column
					if i >= len(shown) {
						ui.Slot().Basis(0).Grow(1)
						continue
					}
					ui.Key(shown[i].key())
					if look.PluginList {
						w.declareOfferRow(shown[i])
					} else {
						w.declareOfferCard(shown[i])
					}
				}
			})
		})
	})
}

func declareNoPlugins(icon gfx.Icon, title, about string) {
	ui.Column().FillWidth().Basis(0).Grow(1).Center().Gap(8).Children(func() {
		ui.Icon(icon).Size(28, 28).Color(mutedInk)
		ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		ui.Wrap(tr(about)).TextCenter().FontSize(12).LineHeight(18).Color(mutedInk)
	})
}

func (w *workspace) declareMarketplaceBar(shown int) {
	s := &w.plugins
	pluginNotice(tr("Plugins are maintained by community developers")+" · "+tr("For plugin issues or feature requests, please open an issue in the plugin's own repository (use the source repository link on the plugin card); the main DBX repository only handles issues with the app itself."), lucide.Info, mutedInk)
	ui.Flow().FillWidth().Shrink(0).Gap(8).Items(ui.Center).Children(func() {
		ui.TextField(&s.search, tr("Search plugins, publishers, or tags"), trf("Search %d plugins…", len(s.offers))).Icon(lucide.Search).Width(260).Grow(1).Height(32).FontSize(12)
		if s.publisher != "" && nameChip(s.publisher, tr("Publisher")+": "+s.publisher, lucide.X, ink, false) {
			s.publisher = ""
		}
		if s.search != "" || s.publisher != "" || s.repository != "" {
			ui.Textf("%d / %d", shown, len(s.offers)).FontSize(12).Color(mutedInk)
		}
		order, box := choose("Sort by", firstText(w.panes.layout.PluginOrder, byOfferName), words{
			{byOfferName, "Name (A–Z)"}, {byOfferUpdate, "Recently updated"}, {byOfferListing, "Recently published"}, {updatesFirst, "Updates first"},
		}.options())
		if box.Width(160).FontSize(12).Shrink(0); box.Changed() {
			w.keepLayout(func(l *layout) { l.PluginOrder = order })
		}
		repositories := options{{"", tr("All repositories")}}
		for _, repository := range s.repositories {
			if repository.Enabled {
				repositories = append(repositories, struct{ value, name string }{repository.ID, repository.Name})
			}
		}
		if repository, box := choose("Repository", s.repository, repositories); box.Width(160).FontSize(12).Shrink(0).Changed() {
			s.repository = repository
		}
		for _, list := range []bool{false, true} {
			label, icon := "Grid view", lucide.LayoutGrid
			if list {
				label, icon = "List view", lucide.List
			}
			button := quietGlyph(label, 28, icon, 14)
			if w.panes.layout.PluginList == list {
				button.Background(muted)
			}
			if button.Clicked() {
				w.keepLayout(func(l *layout) { l.PluginList = list })
			}
		}
		if s.offering {
			turning(14, mutedInk)
		} else if quietGlyph("Refresh", 28, lucide.RefreshCw, 14).Clicked() {
			w.pluginsChanged()
			if !s.offered {
				w.readOffers()
			}
		}
	})
}

// declareOfferCard shows an offer. All of it opens the details.
func (w *workspace) declareOfferCard(offer *pluginOffer) {
	s := &w.plugins
	card := ui.ButtonBase(trf("Open details for %s", offer.Name)).Basis(0).Grow(1).MinWidth(0).FillHeight().Pad(16).Radius(10).Border(1, hairline).Background(barFill).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	card.Children(func() {
		ui.Column().Fill().Gap(12).Children(func() {
			ui.Row().FillWidth().Gap(12).Items(ui.Start).Children(func() {
				w.pluginPicture(offer.ID, offer.Icon, offer.Name, 40)
				ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() { offer.declareName() })
			})
			ui.Row().FillWidth().Height(20).Shrink(0).Gap(6).Clip().Children(func() {
				for i, tag := range offer.Tags[:min(len(offer.Tags), 3)] {
					ui.KeyInt(i)
					pluginBadge(tag, mutedInk).Shrink(1).MinWidth(0)
				}
				for _, permission := range offer.Permissions {
					if isSensitive(permission) {
						ui.Key(permission)
						pluginBadge(permission, danger)
					}
				}
			})
			ui.Paragraph(firstText(offer.Description, tr("No description provided.")), 3).FontSize(12).LineHeight(20).Color(mutedInk).FillWidth()
			ui.Spacer()
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(offer.standing()).FontSize(11).Color(mutedInk).Ellipsis().Basis(0).Grow(1)
				w.declareOfferButton(offer)
			})
		})
	})
	if card.Clicked() {
		s.detail, s.detailTab = offer, ""
	}
}

func (w *workspace) declareOfferRow(offer *pluginOffer) {
	s := &w.plugins
	row := ui.ButtonBase(trf("Open details for %s", offer.Name)).Basis(0).Grow(1).MinWidth(0).FillHeight().PadX(12).Gap(12).Items(ui.Center).Radius(10).Border(1, hairline).Background(barFill).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	row.Children(func() {
		w.pluginPicture(offer.ID, offer.Icon, offer.Name, 40)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(3).Children(func() {
			offer.declareName()
			ui.Text(strings.Join(strings.Fields(firstText(offer.Description, tr("No description provided."))), " ")).FontSize(12).Color(mutedInk).Ellipsis()
		})
		ui.Text(offer.standing()).FontSize(11).Color(mutedInk).Shrink(0)
		w.declareOfferButton(offer)
	})
	if row.Clicked() {
		s.detail, s.detailTab = offer, ""
	}
}

func (o *pluginOffer) declareName() {
	ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
		ui.Text(o.Name).FontSize(14).Weight(gfx.WeightSemibold).Color(ink).Ellipsis().MinWidth(0)
		if o.Tools {
			pluginBadge(tr("MCP tools"), ink).Tooltip(tr("This plugin provides MCP tools. Enable and authorize them in Settings → MCP → Capabilities."))
		}
	})
	ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
		if o.Verified {
			ui.Icon(lucide.BadgeCheck).Size(14, 14).Shrink(0).Color(succeededFill)
		}
		ui.Text(o.Publisher + " · " + o.Repository.Name).FontSize(12).Color(mutedInk).Ellipsis().MinWidth(0)
	})
}

// standing is its version, and what of it is installed.
func (o *pluginOffer) standing() string {
	switch {
	case o.Status == offerUnsupported:
		return trf("Not available for %s", o.Target)
	case o.Status == offerUpdate:
		return trf("Installed v%s · Update to v%s", o.Installed, o.Latest)
	case o.Installed != "":
		return trf("Installed v%s", o.Installed)
	}
	parts := []string{"v" + o.Latest, firstText(o.License, tr("License not specified"))}
	if date := releaseDate(o.Released); date != "" {
		parts = append(parts, date)
	}
	return strings.Join(parts, " · ")
}

func (w *workspace) declareOfferButton(offer *pluginOffer) {
	s := &w.plugins
	kind, icon := primaryButton, noIcon
	if !offer.takes() {
		kind = outlineButton
	}
	if s.busy == offer.key() {
		icon = nil
	}
	button := enabled(driverButton(offerLabels[offer.Status], kind, icon, 28), offer.takes() && s.busy == "")
	if obstacle := offer.obstacle(); obstacle != "" {
		button.Tooltip(obstacle)
	}
	if button.Clicked() {
		w.wantOffer(offer)
	}
}

func isSensitive(permission string) bool {
	for _, sensitive := range sensitivePermissions {
		if permission == sensitive {
			return true
		}
	}
	return false
}

// choosePackage lets the user install a file.
func (w *workspace) choosePackage() {
	paths, err := app.OpenFiles(app.OpenFileOptions{Title: tr("Install .dbxp"), Filters: []app.FileFilter{{Name: tr("DBX plugin package"), Pattern: "*.dbxp"}}})
	if err != nil {
		w.report(err)
	} else if len(paths) > 0 {
		w.wantPackage(installRequest{Path: paths[0]})
	}
}

// wantPackage installs a package from elsewhere once the user agrees.
func (w *workspace) wantPackage(request installRequest) {
	request.AllowUnsigned = w.panes.layout.UnsignedPlugins
	w.plugins.asks = &installQuestion{request: request}
}
