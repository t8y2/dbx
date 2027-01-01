package main

import (
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datepicker"
)

// meiliKeyForm makes a key, or changes what one is called.
type meiliKeyForm struct {
	open, busy       bool
	of               string // the key that is changed, or ""
	uid, name, about string
	actions, indexes nameChoice
	expires          string
	picker           datepicker.DatePicker
	failure          string
}

var meiliKeyActions = []string{
	"search", "documents.add", "documents.get", "documents.delete", "indexes.create", "indexes.get", "indexes.update", "indexes.delete", "tasks.get",
	"settings.get", "settings.update", "stats.get", "dumps.create", "version", "keys.get", "keys.create", "keys.update", "keys.delete",
}

func (f *meiliKeyForm) start(key *meiliKey) {
	*f = meiliKeyForm{open: true}
	f.actions.chosen, f.indexes.chosen = []string{"search"}, []string{"*"}
	if key != nil {
		f.of, f.uid, f.name, f.about, f.expires = key.UID, key.UID, key.Name, key.About, key.Expires
		f.actions.chosen, f.indexes.chosen = slices.Clone(key.Actions), slices.Clone(key.Indexes)
	}
}

// expiration is the time that was typed as the server takes it, or nil for none.
func expiration(text string) (any, error) {
	if text = strings.TrimSpace(text); text == "" {
		return nil, nil
	}
	for _, layout := range []string{time.RFC3339, "2006-01-02T15:04:05", "2006-01-02T15:04", "2006-01-02 15:04:05", "2006-01-02 15:04", "2006-01-02"} {
		if at, err := time.ParseInLocation(layout, text, time.Local); err == nil {
			return at.UTC().Format("2006-01-02T15:04:05.000Z"), nil
		}
	}
	return nil, errors.New(tr("Enter a valid expiration date and time."))
}

func (f *meiliKeyForm) save(k *meiliKeys) {
	text := func(text string) any {
		if text = strings.TrimSpace(text); text == "" {
			return nil
		}
		return text
	}
	w, action := k.workspace, "updateKey"
	with := map[string]any{"name": text(f.name), "description": text(f.about), "uid": text(f.uid)}
	f.failure = ""
	if f.of == "" {
		expires, err := expiration(f.expires)
		if err != nil {
			f.failure = err.Error()
			return
		}
		if len(f.actions.chosen) == 0 || len(f.indexes.chosen) == 0 {
			f.failure = tr("At least one action and one index are required.")
			return
		}
		action, with["actions"], with["indexes"], with["expiresAt"] = "createKey", f.actions.chosen, f.indexes.chosen, expires
	}
	w.guardMongo(target{ConnectionID: k.connectionID, Database: elasticPlace}, "Meilisearch", "MEILISEARCH "+action, func() {
		f.busy = true
		askMeili(w, k.connectionID, action, with, func(key meiliKey, err error) {
			if f.busy = false; err != nil {
				f.failure = err.Error()
				return
			}
			if f.open = false; action == "createKey" {
				k.created = &key
			} else {
				w.toast("API key updated")
			}
			k.load()
		})
	})
}

func (f *meiliKeyForm) declare(k *meiliKeys) {
	if !f.open {
		return
	}
	title := trIn("meilisearch.createKey", "Create key")
	if f.of != "" {
		title = tr("Edit key")
	}
	cancel, save := false, false
	dismissed, closed := dialog{title: title, width: 672, fills: true}.declare(func() {
		ui.Scroll().FillWidth().MaxHeight(ui.PageBounds().Height * 0.68).Children(func() {
			ui.Column().FillWidth().PadY(12).PadRight(4).Gap(16).Children(func() {
				if f.failure != "" {
					meiliFailure(f.failure)
				}
				f.declareFields(k.indexes)
			})
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Disabled(f.busy).Clicked()
		save = enabled(textButton("Save", primaryButton, nil), !f.busy).Clicked()
	})
	if save {
		ui.After(func() { f.save(k) })
	}
	if (cancel || dismissed || closed) && !f.busy {
		f.open = false
	}
}

func (f *meiliKeyForm) declareFields(indexes []string) {
	fixed := f.of != "" // the server lets nobody change the rest
	field := func(id, label, about string, body func()) {
		ui.Key(id)
		ui.Column().FillWidth().Gap(4).Children(func() {
			fieldLabel(meiliColumn{id: id, label: label}.name())
			body()
			ui.Wrap(tr(about)).FontSize(11).LineHeight(16).Color(mutedInk).FillWidth()
		})
	}
	field("uid", "UID", "Optional. When empty, Meilisearch generates a random UID.", func() {
		ui.TextField(&f.uid, tr("UID"), tr("Leave empty to generate a random UID")).FillWidth().Height(32).Disabled(fixed)
	})
	field("name", "Name", "Optional name used to identify this key.", func() {
		ui.TextField(&f.name, tr("Name"), tr("Name your key")).FillWidth().Height(32)
	})
	field("description", "Description", "Optional note describing where or why the key is used.", func() {
		ui.TextField(&f.about, tr("Description"), tr("Add an optional description")).FillWidth().Height(32)
	})
	field("indexes", "Indexes", "Choose one or more accessible indexes. * grants access to every index.", func() {
		f.indexes.declare("Select permitted indexes", append([]string{"*"}, indexes...), fixed)
	})
	field("actions", "Actions", "Choose the API operations this key is allowed to perform.", func() {
		f.actions.declare("Select permitted actions", meiliKeyActions, fixed)
	})
	field("expiresAt", "Expires at", "Optional. Leave empty for no expiration, or enter a valid date and time.", func() {
		ui.Row().FillWidth().Gap(8).Children(func() {
			ui.TextField(&f.expires, tr("Expires at"), tr("Select or enter a date and time")).Basis(0).Grow(1).Height(32).Disabled(fixed)
			if fixed {
				return
			}
			at := time.Time{}
			if given, err := expiration(f.expires); err == nil && given != nil {
				at, _ = time.Parse(time.RFC3339, given.(string))
				at = at.Local()
			}
			day := at
			// A button with the icon alone, as in the web client.
			f.picker.Labels(calendarWords()).Layout("2006-01-02").Placeholder(" ").View(tr("Open date and time picker"), &day).Size(32, 32).FontSize(1).PadX(8)
			if f.picker.Changed() { // the time of the day stays
				f.expires = time.Date(day.Year(), day.Month(), day.Day(), at.Hour(), at.Minute(), at.Second(), 0, time.Local).Format(time.RFC3339)
			}
		})
	})
	if fixed {
		ui.Wrap(tr("Actions, indexes, expiration, UID, and secret are immutable. Recreate the key to change them.")).FontSize(12).LineHeight(16).Color(mutedInk).
			FillWidth().PadX(12).PadY(8).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3))
	}
}

// nameChoice chooses several names of a list, as MeilisearchMultiSelect.vue.
type nameChoice struct {
	chosen []string
	open   bool
	search string
}

func (c *nameChoice) declare(placeholder string, names []string, fixed bool) {
	button := ui.ButtonBase(tr(placeholder)).FillWidth().Height(36).PadX(12).Gap(8).Radius(6).Border(1, fieldLine).Background(paper).Items(ui.Center).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.3))).Focus(focusLook())
	button.Children(func() {
		if len(c.chosen) > 0 {
			ui.Text(strings.Join(c.chosen, ", ")).FontSize(12).Mono().Color(ink).Ellipsis().Basis(0).Grow(1)
		} else {
			ui.Text(tr(placeholder)).FontSize(14).Color(mutedInk).Ellipsis().Basis(0).Grow(1)
		}
		ui.Icon(ChevronDown).Size(14, 14).Color(mutedInk)
	})
	if enabled(button, !fixed).Clicked() {
		c.open, c.search = !c.open, ""
	}
	ui.Popover(button, &c.open, ui.PopoverSpec{Width: 384, Align: ui.Start, Padding: 6, Instant: true}, func() {
		ui.Column().FillWidth().Gap(4).Children(func() {
			ui.TextField(&c.search, tr("Search"), tr("Search")).FillWidth().Height(32).FontSize(12).AutoFocus()
			ui.Scroll().FillWidth().MaxHeight(240).Children(func() {
				ui.Column().FillWidth().Children(func() {
					for _, name := range names {
						if !strings.Contains(strings.ToLower(name), strings.ToLower(strings.TrimSpace(c.search))) {
							continue
						}
						ui.Key(name)
						on := slices.Contains(c.chosen, name)
						if ui.Checkbox(&on, name).FillWidth().PadX(8).PadY(6).Gap(8).FontSize(12).Weight(gfx.WeightRegular).Changed() {
							c.chosen = slices.DeleteFunc(slices.Clone(names), func(other string) bool {
								return other == name && !on || other != name && !slices.Contains(c.chosen, other)
							})
						}
					}
				})
			})
		})
	})
}
