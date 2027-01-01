package main

import (
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// snippetPage is where the snippets are changed.
type snippetPage struct {
	search string
	picked map[string]bool // by their ID
	form   snippetForm
}

type snippetForm struct {
	open    bool
	id      string // none for a new one
	label   string
	prefix  string
	body    string
	problem string
}

func (s *sqlSnippet) matches(search string) bool {
	search = strings.ToLower(strings.TrimSpace(search))
	return strings.Contains(strings.ToLower(s.Label+"\n"+s.Prefix+"\n"+s.Body), search)
}

func (p *settingsPage) draftSnippets(list []sqlSnippet) { p.draft.Snippets = rawOfSnippets(list) }

var snippetKeys = []string{"tab", "space", "both"}

func (w *workspace) declareSnippetSettings() {
	s := &w.settings
	p := &s.snippets
	all := s.draft.Snippets.list()
	if p.picked == nil {
		p.picked = map[string]bool{}
	}
	ui.Flow().FillWidth().Gap(8).Items(ui.Center).Justify(ui.Between).Children(func() {
		ui.Text(tr("Customize SQL snippet templates triggered in the editor.")).FontSize(14).Color(mutedInk)
		ui.Row().Gap(8).Shrink(0).Children(func() {
			if count := len(p.picked); count > 0 && textButton(trf("Delete Selected (%d)", count), outlineButton, &lucide.Trash2).Clicked() {
				all = slices.DeleteFunc(all, func(one sqlSnippet) bool { return p.picked[one.ID] })
				s.draftSnippets(all)
				p.picked = nil
				ui.Canvas().RequestFrame()
			}
			if textButton(tr("Import"), outlineButton, &lucide.Upload).Clicked() {
				ui.After(w.importSnippets)
			}
			if enabled(textButton(tr("Export"), outlineButton, &lucide.Download), len(all) > 0).Clicked() {
				ui.After(w.exportSnippets)
			}
			if textButton(tr("Add Snippet"), outlineButton, &lucide.Plus).Clicked() {
				p.form = snippetForm{open: true}
			}
		})
	})
	settingCard("Snippet trigger key", "Choose the key used to trigger snippet expansion in the editor (Tab, Space, or Both).", func() {
		settingSelect("Snippet trigger key", 176, &s.draft.SnippetKey, snippetKeys, map[string]string{"tab": tr("Tab"), "space": tr("Space"), "both": tr("Tab or Space")})
	})
	ui.Column().FillWidth().PadX(12).PadY(8).Gap(8).Radius(6).Border(1, hairline).Background(barFill).Children(func() {
		ui.Wrap(tr("Use ${number:default text} to create an editable placeholder. Placeholders with the same number stay linked; for example:")).FontSize(12).Color(mutedInk).FillWidth()
		ui.Wrap(tr("SELECT t.*\nFROM ${1:table} t\nWHERE t.del_flag = 0\nLIMIT 100;")).FontSize(11).Mono().Color(ink).FillWidth()
	})
	shown := slices.DeleteFunc(slices.Clone(all), func(one sqlSnippet) bool { return !one.matches(p.search) })
	ui.Row().Gap(8).Items(ui.Center).Children(func() {
		ui.TextField(&p.search, tr("Filter by label, prefix, or body…"), tr("Filter by label, prefix, or body…")).Icon(lucide.Search).Width(320).Height(32).FontSize(14)
		if p.search != "" {
			smallText(trf("Showing %d of %d", len(shown), len(all)))
		}
	})
	s.declareSnippets(all, shown)
	w.declareSnippetForm()
}

func (s *settingsPage) declareSnippets(all, shown []sqlSnippet) {
	p := &s.snippets
	cells := func(height float32, tick, name, prefix, status, body, acts func()) {
		ui.Row().FillWidth().Height(height).PadX(12).Gap(12).Items(ui.Center).Children(func() {
			ui.Row().Width(16).Shrink(0).Children(tick)
			ui.Row().Basis(0).Grow(1.2).MinWidth(0).Children(name)
			ui.Row().Basis(0).Grow(0.7).MinWidth(0).Children(prefix)
			ui.Row().Width(96).Shrink(0).Gap(8).Items(ui.Center).Children(status)
			if !settingsNarrow {
				ui.Row().Basis(0).Grow(2).MinWidth(0).Children(body)
			}
			ui.Row().Width(56).Shrink(0).Children(acts)
		})
	}
	heading := func(label string) func() {
		return func() { ui.Text(tr(label)).FontSize(13).Weight(gfx.WeightMedium).Color(ink) }
	}
	ui.Column().FillWidth().Radius(6).Border(1, hairline).Children(func() {
		every := len(shown) > 0
		for _, one := range shown {
			every = every && p.picked[one.ID]
		}
		cells(38, func() {
			if on := every; snippetTick(&on, tr("Select all snippets")) {
				for _, one := range shown {
					if delete(p.picked, one.ID); on {
						p.picked[one.ID] = true
					}
				}
			}
		}, heading("Label"), func() {
			ui.Text(trIn("settings.snippetsPrefix", "Prefix")).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
		}, heading("Status"), heading("SQL Body"), func() {})
		if len(shown) == 0 {
			ui.Slot().FillWidth().Height(1).Background(hairline)
			ui.Row().FillWidth().PadY(32).Center().Children(func() {
				ui.Text(tr("No snippets match the filter.")).FontSize(14).Color(mutedInk)
			})
		}
		for _, one := range shown {
			ui.Slot().FillWidth().Height(1).Background(hairline)
			ui.Key(one.ID)
			place := slices.IndexFunc(all, func(other sqlSnippet) bool { return other.ID == one.ID })
			tint := ink
			if !one.on() {
				tint = mutedInk
			}
			cells(44, func() {
				if on := p.picked[one.ID]; snippetTick(&on, tr("Select snippet")) {
					if delete(p.picked, one.ID); on {
						p.picked[one.ID] = true
					}
				}
			}, func() {
				ui.Text(one.Label).FontSize(14).Color(tint).Ellipsis().EllipsisTooltip(true)
			}, func() {
				ui.Row().Height(20).PadX(6).Radius(6).Border(1, hairline).Items(ui.Center).MinWidth(0).Children(func() {
					ui.Text(one.Prefix).FontSize(11).Mono().Color(mutedInk).Ellipsis()
				})
			}, func() {
				on := one.on()
				if settingSwitch("Enable or disable snippet", &on, 24, 14).Changed() {
					all[place].Enabled = &on
					s.draftSnippets(all)
				}
				state := trIn("settings.snippetsDisabled", "Disabled")
				if on {
					state = trIn("settings.snippetsEnabled", "Enabled")
				}
				ui.Text(state).FontSize(12).Color(mutedInk)
			}, func() {
				ui.Text(strings.Join(strings.Fields(one.Body), " ")).FontSize(12).Mono().Color(mutedInk).Ellipsis()
			}, func() {
				if toolIcon(tr("Edit Snippet"), lucide.Pencil, ink).Clicked() {
					p.form = snippetForm{open: true, id: one.ID, label: one.Label, prefix: one.Prefix, body: one.Body}
				}
				if toolIcon(tr("Delete"), lucide.Trash2, ink).Clicked() {
					delete(p.picked, one.ID)
					s.draftSnippets(slices.Delete(slices.Clone(all), place, place+1)) // the rows below are drawn from all
				}
			})
		}
	})
}

func snippetTick(on *bool, label string) bool {
	box := ui.ToggleBase(on, label).Size(16, 16).Shrink(0).Center().Focus(focusLook())
	box.Children(func() { tickBox(*on) })
	return box.Changed()
}

func (w *workspace) declareSnippetForm() {
	s := &w.settings
	f := &s.snippets.form
	if !f.open {
		return
	}
	title := tr("Add Snippet")
	if f.id != "" {
		title = tr("Edit Snippet")
	}
	save := false
	dismissed, closed := dialog{title: title, width: 500}.declare(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			part := func(label string, field func()) {
				ui.Column().FillWidth().Gap(6).Children(func() {
					fieldLabel(label)
					field()
				})
			}
			part(tr("Label"), func() {
				save = ui.TextField(&f.label, tr("Label"), tr("e.g. select *")).FillWidth().Height(36).FontSize(14).AutoFocus().Submitted()
			})
			part(trIn("settings.snippetsPrefix", "Prefix"), func() {
				save = ui.TextField(&f.prefix, trIn("settings.snippetsPrefix", "Prefix"), tr("e.g. sel")).FillWidth().Height(36).FontSize(14).Submitted() || save
				if f.problem != "" {
					ui.Text(tr(f.problem)).FontSize(12).Color(danger)
				}
			})
			part(tr("SQL Body"), func() {
				ui.TextArea(&f.body, tr("SQL Body"), tr("SELECT *\nFROM table\nLIMIT 100;")).FillWidth().Height(140).FontSize(13).Mono()
			})
		})
	}, func() {
		ui.Spacer()
		if textButton(trIn("settings.cancel", "Cancel"), outlineButton, nil).Clicked() {
			f.open = false
		}
		save = textButton(tr("Save"), primaryButton, nil).Clicked() || save
	})
	if save {
		s.saveSnippet()
	}
	if dismissed || closed {
		f.open = false
	}
}

func (p *settingsPage) saveSnippet() {
	f := &p.snippets.form
	list, prefix := p.draft.Snippets.list(), strings.TrimSpace(f.prefix)
	same := slices.IndexFunc(list, func(one sqlSnippet) bool { return one.Prefix == prefix && one.ID != f.id })
	switch {
	case prefix == "":
		f.problem = "Prefix is required."
		return
	case same >= 0:
		f.problem = "Prefix must be unique."
		return
	}
	on := true
	changed := sqlSnippet{ID: f.id, Label: firstText(strings.TrimSpace(f.label), prefix), Prefix: prefix, Body: f.body, Enabled: &on}
	if place := slices.IndexFunc(list, func(one sqlSnippet) bool { return f.id != "" && one.ID == f.id }); place >= 0 {
		changed.Enabled = list[place].Enabled
		list[place] = changed
	} else {
		changed.ID = randomID()
		list = append(list, changed)
	}
	p.draftSnippets(list)
	f.open = false
}

func (w *workspace) importSnippets() {
	paths, err := app.OpenFiles(app.OpenFileOptions{Title: tr("Import"), Filters: []app.FileFilter{{Name: "VS Code snippets", Pattern: "*.json;*.code-snippets"}}})
	if err != nil || len(paths) == 0 {
		if err != nil && !errors.Is(err, app.ErrCanceled) {
			w.report(err)
		}
		return
	}
	w.background.run(func() func() {
		var read []sqlSnippet
		info, err := os.Stat(paths[0])
		if err == nil && info.Size() > maxSnippetFile {
			err = errors.New(trf("Snippets file is too large (limit %s).", "1 MB"))
		}
		if err == nil {
			var file []byte
			if file, err = os.ReadFile(paths[0]); err != nil {
				err = errors.New(trf("Failed to read the snippets file: %s", err.Error()))
			} else {
				read, err = readSnippets(file)
			}
		}
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			p := &w.settings
			all, renamed := addSnippets(p.draft.Snippets.list(), read)
			p.draftSnippets(all)
			said := trf("Imported %d snippets. Click Apply to save.", len(read))
			if renamed > 0 {
				said = trf("Imported %d snippets and renamed %d prefixes to avoid duplicates. Click Apply to save.", len(read), renamed)
			}
			w.toaster.Show(said, "", ui.ToastSuccess)
		}
	})
}

func (w *workspace) exportSnippets() {
	path, ok := w.askForFile(app.SaveFileOptions{SuggestedName: "dbx-snippets.code-snippets", DefaultExtension: "code-snippets", Filters: []app.FileFilter{{Name: "VS Code snippets", Pattern: "*.code-snippets"}}})
	if !ok {
		return
	}
	list := w.settings.draft.Snippets.list()
	w.background.run(func() func() {
		err := os.WriteFile(path, writeSnippets(list), 0o644)
		return func() {
			if err != nil {
				w.report(fmt.Errorf("%s", trf("Failed to write the snippets file: %s", err.Error())))
				return
			}
			w.toaster.Show(trf("Exported %d snippets.", len(list)), "", ui.ToastSuccess)
		}
	})
}
