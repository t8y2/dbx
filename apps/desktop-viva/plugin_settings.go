package main

import (
	"net/url"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// pluginSection is a part of the settings with its title.
func pluginSection(title, about string, icon gfx.Icon, body func()) {
	ui.Key(title)
	pluginCard().Pad(16).Gap(12).Children(func() {
		ui.Row().FillWidth().Gap(12).Items(ui.Start).Children(func() {
			ui.Row().Size(32, 32).Shrink(0).Radius(6).Center().Background(muted).Children(func() { ui.Icon(icon).Size(16, 16).Color(ink) })
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
				ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
				ui.Wrap(tr(about)).FontSize(12).LineHeight(20).Color(mutedInk).FillWidth()
			})
		})
		body()
	})
}

func (w *workspace) declarePluginSettings() {
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Gap(16).PadBottom(20).Children(func() {
			pluginSection("Global settings", "Choose where plugin shortcuts appear. Drag icons to reorder them.", lucide.Settings2, w.declarePluginShortcutSettings)
			pluginSection("Install a plugin package", "Install a signed .dbxp obtained outside the marketplace from a local file or URL. DBX verifies package integrity and signatures automatically.", lucide.FileUp, w.declarePackageForm)
			pluginSection("Plugin repositories", "The official source is signed and managed by DBX. Custom repositories use one repository-level trust key configured below.", lucide.Store, w.declareRepositories)
			pluginSection("Third-party and developer options", "Use only for custom repositories or local plugin development.", lucide.Settings2, w.declareDeveloperOptions)
		})
	})
}

func (w *workspace) declarePackageForm() {
	s, form := &w.plugins, &w.plugins.form
	free := s.busy == ""
	ui.Flow().FillWidth().Gap(12).Items(ui.Center).Children(func() {
		if enabled(driverButton("Install .dbxp", outlineButton, &lucide.FileUp, 32), free).Clicked() {
			ui.After(w.choosePackage)
		}
		packageHint(lucide.ShieldCheck, verifiedInk, "Signatures are verified automatically")
		packageHint(lucide.FileUp, mutedInk, "You can also drop a .dbxp file onto this page")
	})
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		var field ui.Box
		box := ui.Row().HitWith(ui.ID(), "", gfx.HitOptions{Presentational: true}).Basis(0).Grow(1).MaxWidth(448).Height(32).PadX(10).Gap(8).Items(ui.Center).
			Radius(6).Border(1, fieldLine).Focused(ui.Look{}.Ring(1, ring))
		box.StateFrom(box).Children(func() {
			ui.Icon(lucide.Link2).Size(14, 14).Shrink(0).Color(mutedInk)
			field = ui.TextFieldBase(&form.url, tr("Install from URL"), "https://example.com/plugin.dbxp").Basis(0).Grow(1).FillHeight().FontSize(12).Mono().PlaceholderColor(mutedInk)
		})
		address := strings.TrimSpace(form.url)
		icon := &lucide.Download
		if s.busy == address && address != "" {
			icon = nil
		}
		clicked := enabled(driverButton("Install from URL", outlineButton, icon, 32), free && address != "").Clicked()
		if clicked || field.Submitted() && free && address != "" {
			if parsed, err := url.Parse(address); err != nil || parsed.Host == "" || parsed.Scheme != "http" && parsed.Scheme != "https" {
				w.toast("Enter a valid http:// or https:// plugin package URL")
			} else {
				w.wantPackage(installRequest{URL: address})
			}
		}
	})
	if s.busy != "" && s.received > 0 {
		text := trf("Downloading %s", byteSize(int(s.received)))
		if s.expected > 0 {
			text = trf("Downloading %s of %s", byteSize(int(s.received)), byteSize(int(s.expected)))
		}
		ui.Text(text).FontSize(11).Color(mutedInk)
	}
}

// verifiedInk is the web client's emerald-600, and emerald-400 in the dark.
var verifiedInk gfx.Color

var _ = themed(func(pick shades) { verifiedInk = pick(gfx.RGB(0, 153, 102), gfx.RGB(0, 212, 146)) })

// packageHint is what is said beside the button that installs a package.
func packageHint(icon gfx.Icon, tint gfx.Color, text string) {
	ui.Key(text)
	ui.Row().Gap(6).Items(ui.Center).Children(func() {
		ui.Icon(icon).Size(14, 14).Shrink(0).Color(tint)
		ui.Text(tr(text)).FontSize(11).Color(mutedInk)
	})
}

// enabledBadge says whether a repository is in use.
func enabledBadge(enabled bool) {
	if !enabled {
		pluginBadge(trIn("pluginPlatform.disabled", "Disabled"), ink)
		return
	}
	ui.Row().Height(20).PadX(6).Shrink(0).Radius(10).Center().Background(muted).Children(func() {
		ui.Text(trIn("pluginPlatform.enabled", "Enabled")).FontSize(10).Weight(gfx.WeightMedium).Color(ink)
	})
}

func repositoryKind(kind string) string {
	switch kind {
	case "official":
		return trIn("pluginPlatform.repositoryKind.official", "Official")
	case "enterprise":
		return trIn("pluginPlatform.repositoryKind.enterprise", "Enterprise")
	}
	return trIn("pluginPlatform.repositoryKind.custom", "Custom")
}

func (w *workspace) declareRepositories() {
	s, form := &w.plugins, &w.plugins.form
	for i := range s.repositories {
		repository := s.repositories[i]
		ui.Key(repository.ID)
		ui.Row().FillWidth().MinHeight(44).PadX(12).PadY(6).Gap(12).Items(ui.Center).Radius(6).Border(1, hairline).Children(func() {
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
				ui.Row().Gap(8).Items(ui.Center).Children(func() {
					ui.Text(repository.Name).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
					pluginBadge(repositoryKind(repository.Kind), mutedInk).Height(16)
				})
				ui.Text(firstText(repository.Catalog, tr("Catalog URL is not configured in this build"))).FontSize(10).Mono().Color(mutedInk).Ellipsis()
			})
			enabledBadge(repository.Enabled)
			if repository.Managed {
				return
			}
			label := "Enable"
			if repository.Enabled {
				label = "Disable"
			}
			if driverButton(label, quietButton, noIcon, 28).Clicked() {
				changed := repository
				changed.Enabled = !changed.Enabled
				w.changeRepositories("plugins.saveRepository", changed, trf("Plugin repository '%s' saved", changed.Name), func() {})
			}
			if quietGlyph("Delete", 28, lucide.Trash2, 14).Clicked() {
				w.changeRepositories("plugins.removeRepository", map[string]string{"id": repository.ID}, trf("Plugin repository '%s' removed", repository.Name), func() {})
			}
		})
	}
	ui.Key("new repository")
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		ui.TextField(&form.id, tr("Repository ID"), tr("Repository ID")).Basis(0).Grow(2).Height(32).FontSize(12)
		ui.TextField(&form.name, tr("Repository name"), tr("Repository name")).Basis(0).Grow(2).Height(32).FontSize(12)
		ui.TextField(&form.catalog, tr("Catalog URL"), "https://plugins.example.com/catalog/index.json").Basis(0).Grow(3).Height(32).FontSize(12)
		if driverButton("Add repository", primaryButton, &lucide.Plus, 32).Clicked() {
			repository := pluginRepository{ID: strings.TrimSpace(form.id), Name: strings.TrimSpace(form.name), Kind: "custom", Catalog: strings.TrimSpace(form.catalog), Enabled: true}
			if repository.ID == "" || repository.Name == "" || repository.Catalog == "" {
				w.toast("Repository ID, name, and catalog URL are required")
				return
			}
			w.changeRepositories("plugins.saveRepository", repository, trf("Plugin repository '%s' saved", repository.Name), func() { form.id, form.name, form.catalog = "", "", "" })
		}
	})
}

func (w *workspace) declareDeveloperOptions() {
	s, form := &w.plugins, &w.plugins.form
	pluginNotice(tr("Unsigned plugins can run native code with your user permissions. Enable this only for packages you built and trust."), lucide.CircleAlert, warning)
	settingCard("Plugin development documentation", "Learn how to develop, package, and publish DBX plugins to the marketplace.", func() {
		if driverButton("View documentation", outlineButton, &lucide.ExternalLink, 30).Clicked() {
			part := "en"
			if strings.HasPrefix(language.Code(), "zh") {
				part = "cn"
			}
			w.openURL("https://dbxio.com/" + part + "/docs/plugin-development")
		}
	}).Shrink(0)
	allowed := w.panes.layout.UnsignedPlugins
	settingCard("Allow unsigned development packages", "Applies only to manual .dbxp installation and never relaxes official marketplace verification.", func() {
		if settingSwitch("Allow unsigned development packages", &allowed, 32, 18).Changed() {
			w.keepLayout(func(l *layout) { l.UnsignedPlugins = allowed })
		}
	}).Shrink(0)
	custom := len(s.keys) > 0
	for _, repository := range s.repositories {
		custom = custom || !repository.Managed
	}
	if !custom {
		return
	}
	settingLabel("Custom repository trust")
	formNote("A custom repository operator signs all approved packages with its repository key. Obtain that public key through a separate trusted channel.")
	for _, key := range s.keys {
		ui.Key(key.ID)
		ui.Row().FillWidth().Height(40).PadX(12).Gap(12).Items(ui.Center).Radius(6).Border(1, hairline).Children(func() {
			ui.Text(key.ID).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			ui.Text(key.Public).FontSize(10).Mono().Color(mutedInk).Ellipsis().Basis(0).Grow(1)
			if quietGlyph("Delete", 28, lucide.Trash2, 14).Clicked() {
				w.changeRepositories("plugins.removeKey", map[string]string{"id": key.ID}, trf("Repository signing key '%s' removed", key.ID), func() {})
			}
		})
	}
	ui.Key("new key")
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		ui.TextField(&form.keyID, tr("Repository key ID"), tr("Repository key ID")).Width(180).Height(32).FontSize(12)
		ui.TextField(&form.key, tr("Base64 Ed25519 repository public key (32 bytes)"), tr("Base64 Ed25519 repository public key (32 bytes)")).Basis(0).Grow(1).Height(32).FontSize(12)
		if driverButton("Trust repository", primaryButton, &lucide.ShieldCheck, 32).Clicked() {
			key := pluginKey{strings.TrimSpace(form.keyID), strings.TrimSpace(form.key)}
			w.changeRepositories("plugins.saveKey", key, trf("Repository signing key '%s' added", key.ID), func() { form.keyID, form.key = "", "" })
		}
	})
}
