package main

import (
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// importPlugin reads the settings of other programs; see ai_import.rs.
const importPlugin = "cc-switch"

// aiImport lets the user choose from what another program has.
type aiImport struct {
	source  string // "" while nothing was asked for
	reading bool
	saving  bool
	open    bool
	entries []*importEntry
	skipped []skippedEntry
}

type importEntry struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Provider   string   `json:"provider"`
	Endpoint   string   `json:"endpoint"`
	Model      string   `json:"defaultModel"`
	Selectable bool     `json:"selectable"`
	Models     []string `json:"models"`

	chosen bool
}

type skippedEntry struct {
	Name   string `json:"name"`
	Reason string `json:"reason"`
}

// importer is the plugin, when it is there and works.
func (s *pluginStore) importer() *plugin {
	if found := s.plugin(importPlugin); found != nil && found.Compatibility.Compatible {
		return found
	}
	return nil
}

func (w *workspace) readImport(source string) {
	m := &w.settings.ai.imports
	m.source, m.reading = source, true
	w.background.run(func() func() {
		var found struct {
			Entries []*importEntry `json:"entries"`
			Skipped []skippedEntry `json:"skipped"`
		}
		err := w.core.call("ai.importable", map[string]string{"source": source}, &found)
		return func() {
			if m.reading = false; err != nil {
				w.toaster.Show(aiImportFailure(err.Error()), "", ui.ToastError)
				return
			}
			for _, entry := range found.Entries {
				entry.chosen = entry.Selectable
			}
			m.entries, m.skipped, m.open = found.Entries, found.Skipped, true
		}
	})
}

func (w *workspace) saveImport() {
	m := &w.settings.ai.imports
	chosen := map[string]string{}
	for _, entry := range m.entries {
		if entry.chosen {
			chosen[entry.ID] = entry.Model
		}
	}
	m.saving = true
	w.background.run(func() func() {
		var count int
		err := w.core.call("ai.import", map[string]any{"source": m.source, "chosen": chosen}, &count)
		return func() {
			if m.saving = false; err != nil {
				w.toaster.Show(aiImportFailure(err.Error()), "", ui.ToastError)
				return
			}
			text := trf("Imported %d AI config(s) from CC-SWITCH", count)
			if m.source == "magpie" {
				text = trf("Imported %d AI config(s) from Magpie", count)
			}
			w.toaster.Show(text, "", ui.ToastSuccess)
			m.open = false
			w.settings.ai.form = nil
			w.loadAI()
		}
	})
}

// aiImportFailure is why nothing could be read, in the words of the web client.
func aiImportFailure(message string) string {
	name, _, _ := strings.Cut(message, ":")
	switch name {
	case "ccSwitchNotInstalled":
		return tr("CC-SWITCH configuration was not found on this computer")
	case "ccSwitchPluginNotInstalled":
		return tr("Install AI Config Importer first")
	case "ccSwitchInvalidDatabase":
		return tr("The CC-SWITCH configuration database is not supported")
	case "ccSwitchHomeDirectoryFailed":
		return tr("Unable to locate the home directory for CC-SWITCH")
	case "ccSwitchOpenFailed":
		return tr("Unable to open the CC-SWITCH configuration database")
	case "ccSwitchReadFailed":
		return tr("Unable to read CC-SWITCH AI configurations")
	case "magpieNotInstalled":
		return tr("Magpie providers.json was not found on this computer")
	case "magpieInvalidConfig":
		return tr("Magpie providers.json has an unsupported format")
	case "magpieReadFailed":
		return tr("Unable to read Magpie providers.json")
	case "magpieConfigDirectoryFailed":
		return tr("Unable to locate the Magpie configuration directory")
	}
	return message
}

func aiSkippedReason(reason string) string {
	switch reason {
	case "ccSwitchInvalidCodexConfig":
		return tr("The Codex configuration is invalid.")
	case "ccSwitchInvalidProviderConfig":
		return tr("The provider configuration is invalid.")
	case "ccSwitchProviderNotConfigured", "magpieProviderNotConfigured":
		return tr("Required endpoint, model, or authentication settings are missing.")
	case "ccSwitchUnsupportedProviderType":
		return tr("This provider type is not supported by DBX.")
	case "magpieNoCompatibleEndpoint":
		return tr("The configured API protocol is not supported by DBX.")
	case "magpieProviderDisabled":
		return tr("This provider is disabled in Magpie.")
	case "magpieProviderHasNoModels":
		return tr("This provider has no models configured.")
	case "magpieProviderHidden":
		return tr("This provider is hidden in Magpie.")
	}
	return reason
}

// declare is the card in place of the settings of a provider.
func (m *aiImport) declare(w *workspace) {
	importer := w.plugins.importer()
	if importer == nil {
		return
	}
	pluginCard().Pad(12).Gap(12).Children(func() {
		ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
			w.pluginPicture(importPlugin, importer.Manifest.Icon, importer.Manifest.Name, 40)
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
				ui.Row().Gap(8).Items(ui.Center).Children(func() {
					ui.Text(tr("AI Config Importer")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
					pluginBadge("v"+importer.Manifest.Version, mutedInk)
				})
				formNote("Import AI configurations from CC-SWITCH or Magpie into DBX.")
			})
		})
		ui.Row().Gap(8).Children(func() {
			for _, source := range []struct{ id, label, busy string }{{"cc-switch", "Import from CC-SWITCH", "Importing..."}, {"magpie", "Import from Magpie", "Importing from Magpie..."}} {
				ui.Key(source.id)
				label, icon := source.label, &lucide.Download
				if m.reading && m.source == source.id {
					label, icon = source.busy, nil
				}
				if enabled(driverButton(label, outlineButton, icon, 32), !m.reading).Clicked() {
					w.readImport(source.id)
				}
			}
		})
	})
	m.declareChoice(w)
}

func (m *aiImport) count() (chosen, selectable int) {
	for _, entry := range m.entries {
		if entry.chosen {
			chosen++
		}
		if entry.Selectable {
			selectable++
		}
	}
	return chosen, selectable
}

func (m *aiImport) declareChoice(w *workspace) {
	if !m.open {
		return
	}
	program := "CC-SWITCH"
	if m.source == "magpie" {
		program = "Magpie"
	}
	chosen, selectable := m.count()
	kept, agreed := false, false
	dismissed, closed := dialog{name: "import ai", title: trf("Select configurations from %s", program), width: 640, height: min(ui.PageBounds().Height*0.9, 620)}.declare(func() {
		ui.Column().Fill().Gap(12).Children(func() {
			formNote("Choose which configurations to import and review the default model for each one.")
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				label := "Select all"
				if chosen == selectable {
					label = "Deselect all"
				}
				if enabled(driverButton(label, outlineButton, noIcon, 30), selectable > 0 && !m.saving).Clicked() {
					for _, entry := range m.entries {
						entry.chosen = entry.Selectable && chosen != selectable
					}
				}
				if enabled(driverButton("Refresh configurations", outlineButton, &lucide.RefreshCw, 30), !m.reading && !m.saving).Clicked() {
					w.readImport(m.source)
				}
				ui.Spacer()
				ui.Text(trf("%d selected", chosen)).FontSize(12).Color(mutedInk)
			})
			if len(m.entries)+len(m.skipped) == 0 {
				formNote("No source configurations were found. Refresh to check again.")
			}
			ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
				ui.Column().FillWidth().Gap(8).Children(func() {
					for _, entry := range m.entries {
						ui.Key(entry.ID)
						entry.declare()
					}
					for i, entry := range m.skipped {
						ui.KeyInt(i)
						ui.Column().FillWidth().Pad(12).Gap(4).Radius(8).Border(1, hairline).Children(func() {
							ui.Text(entry.Name).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis()
							ui.Wrap(aiSkippedReason(entry.Reason)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
						})
					}
				})
			})
		})
	}, func() {
		ui.Spacer()
		kept = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		agreed = enabled(textButton(trf("Import selected (%d)", chosen), primaryButton, nil), chosen > 0 && !m.saving).Clicked()
	})
	if agreed {
		w.saveImport()
	}
	if (kept || dismissed || closed) && !m.saving {
		m.open = false
	}
}

func (e *importEntry) declare() {
	ui.Column().FillWidth().Pad(12).Gap(8).Radius(8).Border(1, hairline).Children(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			enabled(ui.Checkbox(&e.chosen, e.Name).FontSize(12), e.Selectable)
			ui.Spacer()
			presetOf(e.Provider, e.Endpoint).declareLogo(14)
			ui.Text(e.Endpoint).FontSize(11).Color(mutedInk).Ellipsis().MaxWidth(260)
		})
		if !e.Selectable {
			ui.Text(tr("A matching configuration is already in DBX or in this source list.")).FontSize(12).Color(mutedInk)
			return
		}
		models := options{{"", tr("No default model")}}
		for _, model := range e.Models {
			models = append(models, struct{ value, name string }{model, model})
		}
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.Text(tr("Default Model")).FontSize(12).Color(mutedInk).Shrink(0)
			model, box := choose("Default Model", e.Model, models)
			box.Basis(0).Grow(1).FontSize(12)
			e.Model = model
		})
	})
}
