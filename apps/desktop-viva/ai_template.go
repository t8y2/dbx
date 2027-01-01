package main

import (
	"maps"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// aiTemplate is what the user wants a model to keep to, for the questions it is chosen for.
type aiTemplate struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Content string `json:"content"`
}

// The limits of promptTemplate.ts, in characters.
const (
	maxTemplateName = 50
	maxTemplate     = 8000
	maxTemplates    = 16000 // of all that are chosen
)

// templateSet are the templates, and which are chosen for the next questions.
type templateSet struct {
	all    []aiTemplate
	loaded bool
	chosen []string
	at     target // for which database they were chosen
	open   bool
}

func (w *workspace) loadTemplates() {
	w.background.run(func() func() {
		var templates []aiTemplate
		err := w.core.call("ai.templates", struct{}{}, &templates)
		return func() {
			w.report(err)
			if err == nil {
				w.ai.templates.all, w.ai.templates.loaded = templates, true
			}
		}
	})
}

func (t *templateSet) template(id string) *aiTemplate {
	if i := slices.IndexFunc(t.all, func(template aiTemplate) bool { return template.ID == id }); i >= 0 {
		return &t.all[i]
	}
	return nil
}

// fitting are the templates of ids that exist, as far as there is room for them.
func (t *templateSet) fitting(ids []string) (fit []string) {
	room := maxTemplates
	for _, id := range ids {
		template := t.template(id)
		if template == nil || slices.Contains(fit, id) {
			continue
		}
		if size := len([]rune(template.Content)); size <= room {
			room -= size
			fit = append(fit, id)
		}
	}
	return fit
}

// follow chooses the templates for a chat on another database: the defaults for its type,
// and at the start else those that were used last. See promptTemplateDefaults.ts.
func (t *templateSet) follow(w *workspace) {
	at := w.chat().at
	if !t.loaded || !w.ai.loaded || at.ConnectionID == "" || t.at == at {
		return
	}
	first := t.at == target{}
	t.at = at
	selection, databaseType := &w.ai.settings.Selection, w.databaseType(at)
	ids := selection.DefaultTemplates[databaseType]
	if len(ids) == 0 && first {
		ids = selection.LastTemplates[databaseType]
	}
	t.chosen = t.fitting(ids)
}

// use returns the chosen templates for a question and remembers them.
func (t *templateSet) use(w *workspace, at target) []aiTemplate {
	used := []aiTemplate{}
	for _, id := range t.chosen {
		if template := t.template(id); template != nil {
			used = append(used, *template)
		}
	}
	selection, databaseType := &w.ai.settings.Selection, w.databaseType(at)
	if t.loaded && !slices.Equal(selection.LastTemplates[databaseType], t.chosen) {
		last := maps.Clone(selection.LastTemplates)
		if last == nil {
			last = map[string][]string{}
		}
		last[databaseType] = append([]string{}, t.chosen...)
		selection.LastTemplates = last
		w.changeAI(aiSettingsPatch{Selection: map[string]any{"lastUsedTemplatesByDbType": last}})
	}
	return used
}

func (t *templateSet) toggle(w *workspace, id string) {
	if i := slices.Index(t.chosen, id); i >= 0 {
		t.chosen = slices.Delete(t.chosen, i, i+1)
		return
	}
	chosen := append(slices.Clone(t.chosen), id)
	if len(t.fitting(chosen)) < len(chosen) {
		w.toaster.Show(trf("Selected templates exceed the total content limit (%d characters). Deselect some to continue.", maxTemplates), "", ui.ToastDefault)
		return
	}
	t.chosen = chosen
}

// declare chooses among the templates.
func (t *templateSet) declare(w *workspace) {
	t.follow(w)
	label := trf("Templates: %s", tr("Not selected"))
	if len(t.chosen) > 0 {
		if label = ""; t.template(t.chosen[0]) != nil {
			label = t.template(t.chosen[0]).Name
		}
		if len(t.chosen) > 1 {
			label = trf("%s +%d", label, len(t.chosen)-1)
		}
	}
	button := menuChip(label, func() { ui.Icon(lucide.FileCode).Size(12, 12).Shrink(0).Color(mutedInk) })
	if button.Clicked() {
		if t.open = !t.open; t.open {
			w.loadTemplates()
		}
	}
	ui.Popover(button, &t.open, ui.PopoverSpec{Width: 288, Side: ui.PopoverTop, Align: ui.Start, Offset: 4, Padding: 6, Instant: true, Radius: 6}, func() {
		if len(t.all) == 0 {
			ui.Wrap(tr("No templates. Click Manage to add.")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth().PadX(8).PadY(12)
		}
		ui.Scroll().FillWidth().MaxHeight(256).Children(func() {
			for i := range t.all {
				template := &t.all[i]
				ui.Key(template.ID)
				on := slices.Contains(t.chosen, template.ID)
				row := ui.ButtonBase(template.Name).FillWidth().MinHeight(40).PadX(8).PadY(4).Gap(8).Radius(4).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
				row.Children(func() {
					checkMark(on)
					ui.Column().Basis(0).Grow(1).Children(func() {
						ui.Row().Gap(4).Items(ui.Center).Children(func() {
							ui.Text(template.Name).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
							if slices.Contains(w.ai.settings.Selection.DefaultTemplates[w.databaseType(t.at)], template.ID) {
								ui.Icon(lucide.Star).Size(12, 12).Shrink(0).Color(warning)
							}
						})
						ui.Text(strings.Join(strings.Fields(template.Content), " ")).FontSize(10).Color(mutedInk).Ellipsis()
					})
				})
				if row.Clicked() {
					t.toggle(w, template.ID)
				}
			}
		})
		rule()
		if len(t.chosen) > 0 && choiceRow(tr("Deselect All"), false, func() {}) {
			t.chosen = nil
		}
		if choiceRow(tr("Settings"), false, func() { ui.Icon(lucide.Settings).Size(14, 14).Color(mutedInk) }) {
			t.open = false
			w.settings.section = aiSection
			ui.After(w.openSettings)
		}
	})
}

// templatePage is the part of the settings about the templates.
type templatePage struct {
	form     *templateForm
	deleting *aiTemplate
	defaults string // the template whose databases are being chosen
}

type templateForm struct {
	id, name string
	content  ui.Field
	saving   bool
	problem  string
}

func (p *templatePage) declare(w *workspace) {
	set := &w.ai.templates
	ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
		ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
			settingLabel("Scenario Prompt Templates")
			ui.Wrap(tr("Select one or more templates in the AI assistant to inject scenario-specific conventions.")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		})
		if p.form == nil && textButton(tr("New Template"), primaryButton, &lucide.Plus).Clicked() {
			p.form = &templateForm{}
		}
	})
	if p.form != nil {
		p.declareForm(w)
		return
	}
	if set.loaded && len(set.all) == 0 {
		ui.Text(tr("No templates yet. Create one to get started.")).FontSize(12).Color(mutedInk)
	}
	for i := range set.all {
		ui.Key(set.all[i].ID)
		p.declareTemplate(w, &set.all[i])
	}
	p.declareDeletion(w)
}

func (p *templatePage) declareTemplate(w *workspace, template *aiTemplate) {
	defaults := &w.ai.settings.Selection.DefaultTemplates
	var types []string
	for _, databaseType := range slices.Sorted(maps.Keys(*defaults)) {
		if slices.Contains((*defaults)[databaseType], template.ID) {
			types = append(types, databaseType)
		}
	}
	ui.Row().FillWidth().Shrink(0).PadX(12).PadY(10).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).Children(func() {
		ui.Column().Basis(0).Grow(1).Gap(2).Children(func() {
			ui.Text(template.Name).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			ui.Text(strings.Join(strings.Fields(template.Content), " ")).FontSize(12).Color(mutedInk).Ellipsis()
			if len(types) > 0 {
				names := make([]string, len(types))
				for i, databaseType := range types {
					names[i] = typeName(databaseType)
				}
				ui.Text(strings.Join(names, ", ")).FontSize(11).Color(mutedInk).Ellipsis()
			}
		})
		star := ui.ButtonBase(tr("Set as default")).Size(28, 28).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr("Set as default"))
		star.Children(func() {
			color := mutedInk
			if len(types) > 0 {
				color = warning
			}
			ui.Icon(lucide.Star).Size(14, 14).Color(color)
		})
		open := p.defaults == template.ID
		if star.Clicked() {
			if open = !open; open {
				p.defaults = template.ID
			}
		}
		ui.Popover(star, &open, ui.PopoverSpec{Width: 260, Align: ui.End, Offset: 4, Padding: 6, Instant: true, Radius: 6}, func() {
			ui.Text(tr("Default for database types")).FontSize(12).Weight(gfx.WeightMedium).Color(ink).PadX(8).PadY(4)
			ui.Scroll().FillWidth().MaxHeight(200).Children(func() {
				for _, databaseType := range databaseTypes() {
					ui.Key(databaseType)
					if choiceRow(typeName(databaseType), false, func() { checkMark(slices.Contains(types, databaseType)) }) {
						w.toggleDefaultTemplate(databaseType, template.ID)
					}
				}
			})
			if len(types) == 0 {
				ui.Wrap(tr("Not a default for any database type yet. Default templates are applied automatically when the AI panel opens on a matching connection.")).FontSize(10).LineHeight(14).Color(mutedInk).FillWidth().PadX(8).PadTop(4)
			}
		})
		if !open && p.defaults == template.ID {
			p.defaults = ""
		}
		if textButton(tr("Edit"), quietButton, nil).Clicked() {
			p.form = &templateForm{id: template.ID, name: template.Name}
			p.form.content.SetText(template.Content)
		}
		if textButton(tr("Delete"), quietButton, nil).Clicked() {
			p.deleting = template
		}
	})
}

func (w *workspace) toggleDefaultTemplate(databaseType, id string) {
	defaults := maps.Clone(w.ai.settings.Selection.DefaultTemplates)
	if defaults == nil {
		defaults = map[string][]string{}
	}
	ids := slices.Clone(defaults[databaseType])
	if i := slices.Index(ids, id); i >= 0 {
		ids = slices.Delete(ids, i, i+1)
	} else {
		ids = append(ids, id)
	}
	if defaults[databaseType] = ids; len(ids) == 0 {
		delete(defaults, databaseType)
	}
	w.ai.settings.Selection.DefaultTemplates = defaults
	w.changeAI(aiSettingsPatch{Selection: map[string]any{"defaultTemplatesByDbType": defaults}})
}

// databaseTypes are the types of databases there can be connections to.
func databaseTypes() (types []string) {
	for _, kind := range connectionKinds {
		if !slices.Contains(types, kind.databaseType) {
			types = append(types, kind.databaseType)
		}
	}
	return types
}

func typeName(databaseType string) string {
	if kind := kindOf(databaseType, databaseType); kind != nil {
		return kind.label
	}
	return databaseType
}

func (p *templatePage) declareForm(w *workspace) {
	f := p.form
	problem := f.problem
	name, content := strings.TrimSpace(f.name), strings.TrimSpace(f.content.Text())
	switch {
	case len([]rune(name)) > maxTemplateName:
		problem = trf("Template name too long (max %d characters)", maxTemplateName)
	case len([]rune(content)) > maxTemplate:
		problem = trf("Template content too long (max %d characters)", maxTemplate)
	case slices.ContainsFunc(w.ai.templates.all, func(other aiTemplate) bool { return other.ID != f.id && strings.EqualFold(other.Name, name) }):
		problem = trf("Template name '%s' already exists", name)
	}
	ui.Column().FillWidth().Shrink(0).Pad(12).Gap(8).Radius(6).Border(1, hairline).Children(func() {
		title := "New Template"
		if f.id != "" {
			title = "Edit Template"
		}
		settingLabel(title)
		ui.TextField(&f.name, tr("Template Name"), tr("e.g. Production DB rules")).FillWidth().Height(32).FontSize(12)
		ui.TextArea(&f.content, tr("Template Content"), tr("Describe the convention or instruction...")).FillWidth().Height(120).FontSize(12).Mono()
		ui.Text(trf("%d/%d characters", len([]rune(content)), maxTemplate)).FontSize(12).Color(mutedInk)
		if problem != "" {
			ui.Wrap(problem).FontSize(12).LineHeight(16).Color(danger).FillWidth()
		}
		ui.Row().FillWidth().Gap(8).Children(func() {
			ui.Spacer()
			if textButton(tr("Cancel"), outlineButton, nil).Clicked() {
				p.form = nil
			}
			ready := name != "" && content != "" && !f.saving && (problem == "" || problem == f.problem)
			if enabled(textButton(tr("Save"), primaryButton, nil), ready).Clicked() {
				f.saving, f.problem = true, ""
				template := aiTemplate{f.id, name, content}
				w.background.run(func() func() {
					err := w.core.call("ai.saveTemplate", template, new(any))
					return func() {
						if f.saving = false; err != nil {
							f.problem = err.Error()
							return
						}
						if p.form == f {
							p.form = nil
						}
						w.loadTemplates()
					}
				})
			}
		})
	})
}

func (p *templatePage) declareDeletion(w *workspace) {
	template := p.deleting
	if template == nil {
		return
	}
	keepID := dialogPart("Delete Template", "keep")
	kept, agreed := false, false
	dismissed, closed := dialog{title: tr("Delete Template"), width: 420, focus: keepID}.declare(func() {
		ui.Wrap(trf("Delete template '%s'? This cannot be undone.", template.Name)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		kept = textButton(tr("Cancel"), outlineButton, nil).Hit(keepID, tr("Cancel")).Clicked()
		agreed = textButton(tr("Delete"), dangerButton, nil).Clicked()
	})
	if agreed {
		id := template.ID
		w.background.run(func() func() {
			err := w.core.call("ai.deleteTemplate", map[string]string{"id": id}, new(any))
			return func() { w.report(err); w.loadTemplates() }
		})
	}
	if kept || agreed || dismissed || closed {
		p.deleting = nil
	}
}
