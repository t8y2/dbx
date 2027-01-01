package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The form of a connection that a plugin provides: PluginConnectionFields.vue.

func (w *workspace) declarePluginFields() {
	d, grid := &w.dialog, basicGrid
	values, config := d.plugin, &d.config
	if values == nil {
		failureBox(tr("This plugin connection provider is unavailable. Reinstall or enable the plugin, then try again."))
		return
	}
	if values.of.Description != "" {
		grid.row("", func() { plainHint(values.of.Description) })
	}
	for i := range values.of.Fields {
		field := &values.of.Fields[i]
		if field.Binding == "name" || !values.shows(field, config) { // the dialog has the name
			continue
		}
		ui.Key(field.Key)
		label := field.Label
		if values.requires(field, config) {
			label += " *"
		}
		grid.explained(label, "", ui.Start, func() {
			text, ok := values.value(field, config)
			before := text
			w.declarePluginField(field, &text)
			if text != before || !ok && text != "" {
				values.given[field.Key] = text
				if field.Type == "number" && text == "" {
					delete(values.given, field.Key) // which leaves it to the default
				}
				d.forget()
			}
			if field.Picker != nil {
				w.declarePluginPicker(field)
			}
			if field.Description != "" {
				plainHint(field.Description)
			}
		})
	}
}

// plainHint is a hint in the words of a plugin.
func plainHint(text string) {
	ui.Wrap(text).FontSize(12).LineHeight(20).Color(mutedInk).FillWidth()
}

func (w *workspace) declarePluginField(field *pluginField, text *string) {
	d := &w.dialog
	if field.OptionsAction != "" {
		if _, asked := d.plugin.offers[field.Key]; !asked {
			w.askOptions(field)
		}
	}
	line := func() ui.Box { return ui.TextField(text, field.Label, field.Placeholder).FillWidth() }
	from := func(offered options) {
		if *text != "" && offered.name(*text) == *text && !slices.ContainsFunc(offered, func(one struct{ value, name string }) bool { return one.value == *text }) {
			offered = append(options{{*text, *text}}, offered...) // it is not offered any more
		}
		var box ui.Box
		*text, box = selectFrom(field.Label, *text, offered)
		box.FillWidth().Placeholder(field.Placeholder)
	}
	switch field.Type {
	case "boolean":
		on := *text == "true"
		ui.Row().Height(32).Items(ui.Center).Children(func() { switchFor(field.Label, &on, 32, 18) })
		if on != (*text == "true") {
			*text = map[bool]string{true: "true", false: "false"}[on]
		}
	case "select":
		offered := make(options, len(field.Options))
		for i, option := range field.Options {
			offered[i].value, offered[i].name = option.Value, option.Label
		}
		from(offered)
	case "radio":
		for _, option := range field.Options {
			ui.Row().Height(28).Gap(8).Items(ui.Center).Children(func() {
				dot := radioDot(text, option.Value, option.Label)
				ui.Text(option.Label).FontSize(14).Color(ink).LabelFor(dot.N().ID)
			})
		}
	case "password":
		d.secretField(text, field.Label, field.Placeholder)
	case "textarea":
		w.declarePluginArea(field, text)
	case "number":
		line()
		*text = strings.Map(func(r rune) rune {
			if strings.ContainsRune("0123456789.-", r) {
				return r
			}
			return -1
		}, *text)
	default:
		offered := d.plugin.offers[field.Key]
		switch {
		case len(offered) > 0:
			from(offered)
		case field.Key == "private_key_path":
			line()
			w.declareKeys(field)
		default:
			line()
		}
	}
}

// declarePluginArea is a field of several lines. A secret is hidden until the user wants to see it.
func (w *workspace) declarePluginArea(field *pluginField, text *string) {
	d := &w.dialog
	ui.Row().FillWidth().Gap(4).Items(ui.Start).Children(func() {
		area := ui.TextArea(text, field.Label, field.Placeholder).Basis(0).Grow(1).MinHeight(80).MaxHeight(200)
		if field.boundTo() != "secret" {
			return
		}
		name, icon := "Hide password", lucide.EyeOff
		if !d.reveal[field.Label] {
			name, icon = "Show password", lucide.Eye
			area.Secure()
		}
		if glyphButton(name, 28, icon, 14).Clicked() {
			d.reveal[field.Label] = !d.reveal[field.Label]
		}
	})
}

// declareKeys offers the private keys of this computer.
func (w *workspace) declareKeys(field *pluginField) {
	values := w.dialog.plugin
	if values.keys == nil {
		w.findKeys()
	}
	empty := "Pick local SSH key…"
	if len(*values.keys) == 0 {
		empty = "No local SSH keys found"
	}
	path, box := choose(empty, "", *values.keys)
	if enabled(box.FillWidth().Placeholder(tr(empty)), len(*values.keys) > 0); path != "" {
		values.choosePath(field, path)
		w.dialog.forget()
	}
}

// choosePath puts a path in. A copy of another file would count for more than it does.
func (v *pluginValues) choosePath(field *pluginField, path string) {
	v.given[field.Key] = path
	if field.Picker != nil && field.Picker.Content != "" {
		delete(v.given, field.Picker.Content)
	}
}

func (w *workspace) declarePluginPicker(field *pluginField) {
	values, label := w.dialog.plugin, "Choose file…"
	if field.Picker.Kind == "directory" {
		label = "Choose folder…"
	}
	ui.Row().Children(func() {
		if !compactButton(label, &lucide.FolderOpen).Clicked() {
			return
		}
		ui.After(func() {
			var paths []string
			var err error
			if field.Picker.Kind == "directory" {
				paths = make([]string, 1)
				paths[0], err = app.OpenDirectory(app.OpenDirectoryOptions{Title: field.Label})
			} else {
				paths, err = app.OpenFiles(app.OpenFileOptions{Title: field.Label, Filters: fileFilters(field.Label, field.Picker.Accept)})
			}
			if err != nil {
				w.reportPicker(err)
			} else if len(paths) > 0 && paths[0] != "" && w.dialog.plugin == values {
				values.choosePath(field, paths[0])
				w.dialog.forget()
			}
		})
	})
}

// fileFilters are for the extensions among what a plugin accepts. The others are media types,
// which the dialogs of the systems do not know.
func fileFilters(name string, accept []string) []app.FileFilter {
	var patterns []string
	for _, one := range accept {
		if strings.HasPrefix(one, ".") {
			patterns = append(patterns, "*"+one)
		}
	}
	if patterns == nil {
		return nil
	}
	return []app.FileFilter{{Name: name, Pattern: strings.Join(patterns, ";")}}
}

var actionLooks = map[string]buttonKind{"default": primaryButton, "destructive": dangerButton, "ghost": quietButton}

// declarePluginButtons are the buttons of the plugin and those every connection has.
func (w *workspace) declarePluginButtons() {
	d := &w.dialog
	if d.plugin == nil {
		return
	}
	complete := d.plugin.missing(&d.config) == nil
	idle := d.busy == noWork
	for i := range d.plugin.of.Actions {
		action := &d.plugin.of.Actions[i]
		if action.When == "edit" && !d.editing || action.When == "create" && d.editing {
			continue
		}
		look, ok := actionLooks[action.Variant]
		if !ok {
			look = outlineButton
		}
		button := enabled(wordedButton(action.Label, look, nil, 32, 14), idle && (complete || action.NeedsForm != nil && !*action.NeedsForm))
		if action.Description != "" {
			button.Tooltip(action.Description)
		}
		if button.Clicked() {
			w.runPluginAction(action)
		}
	}
	if slices.Contains(d.plugin.of.Capabilities, "test") {
		label := "Test"
		if d.busy == testWork {
			label = "Testing..."
		}
		if enabled(textButton(label, outlineButton, nil), idle && complete).Clicked() {
			w.testConnection()
		}
	}
	label := "Save & Connect"
	if d.editing {
		label = "Save"
	}
	if d.busy == saveWork {
		label = "Loading..."
	}
	if enabled(textButton(label, primaryButton, nil), idle && complete).Clicked() {
		w.saveConnection()
	}
}

// pluginMark is the icon of a plugin without a frame, as large as a logo.
func (w *workspace) pluginMark(id, icon string, size float32) {
	picture := w.pluginIcon(id, icon)
	if picture.Pix == nil {
		ui.Icon(lucide.Puzzle).Size(size, size).Shrink(0).Color(violet500)
		return
	}
	scale := size / max(float32(picture.Width), float32(picture.Height))
	ui.Image(picture).Size(float32(picture.Width)*scale, float32(picture.Height)*scale).Shrink(0)
}
