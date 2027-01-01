package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// parameterEditor edits the connection parameters, one by one or as text. It takes the
// place of the connection dialog while it is open.
type parameterEditor struct {
	open     bool
	catalog  []parameterDefinition
	syntax   parameterSyntax
	list     parameters
	raw      bool
	text     string // of the raw mode
	exposed  bool   // the text is shown although it has secrets
	search   string
	filter   parameterFilter
	selected int // of the rows
	fieldStates
}

type parameterFilter string

const (
	allParameters        parameterFilter = "All parameters"
	configuredParameters parameterFilter = "Configured"
	customParameters     parameterFilter = "Custom"
)

// parameterRow is a parameter that is set, one a driver knows, or both.
type parameterRow struct {
	definition *parameterDefinition
	entry      int // of the list, or -1
}

func (e *parameterEditor) begin(d *connectionDialog) {
	*e = parameterEditor{
		open: true, catalog: parameterCatalog(d.kind), syntax: parametersOf(&d.config), filter: allParameters,
		text: d.config.URLParams, fieldStates: newFieldStates(),
	}
	e.read()
}

// read takes up the text of the raw mode.
func (e *parameterEditor) read() {
	e.list = parseParameters(e.text, e.syntax)
	e.selected = 0
	e.exposed = false
}

func (e *parameterEditor) secret(row parameterRow) bool {
	return row.definition != nil && row.definition.secret || secretParameter.MatchString(e.key(row))
}

func (e *parameterEditor) hasSecrets() bool {
	return slices.ContainsFunc(e.rows(), func(row parameterRow) bool { return row.entry >= 0 && e.secret(row) })
}

// rows are all parameters: those of the driver in its order, and then the others.
func (e *parameterEditor) rows() []parameterRow {
	var rows []parameterRow
	taken := map[int]bool{}
	for i := range e.catalog {
		definition := &e.catalog[i]
		found := false
		for j, entry := range e.list.entries {
			if !entry.blank && !taken[j] && definition.named(entry.key) {
				rows = append(rows, parameterRow{definition, j})
				taken[j], found = true, true
			}
		}
		if !found {
			rows = append(rows, parameterRow{definition, -1})
		}
	}
	for j, entry := range e.list.entries {
		if !entry.blank && !taken[j] {
			rows = append(rows, parameterRow{nil, j})
		}
	}
	return rows
}

func (e *parameterEditor) key(row parameterRow) string {
	if row.entry >= 0 {
		return e.list.entries[row.entry].key
	}
	return row.definition.name
}

func (e *parameterEditor) shows(row parameterRow) bool {
	if e.filter == configuredParameters && row.entry < 0 || e.filter == customParameters && row.definition != nil {
		return false
	}
	text := e.key(row)
	if row.definition != nil {
		text += " " + row.definition.about + " " + strings.Join(row.definition.aliases, " ")
	}
	return strings.Contains(strings.ToLower(text), strings.ToLower(strings.TrimSpace(e.search)))
}

func (e *parameterEditor) complaint(row parameterRow) string {
	if row.entry < 0 || row.definition == nil {
		return ""
	}
	entry := e.list.entries[row.entry]
	if entry.flag || entry.raw != "" && entry.state() == entry.before {
		return "" // what was there is not judged
	}
	return row.definition.complaint(entry.value)
}

func (e *parameterEditor) valid() bool {
	if e.raw {
		return true
	}
	_, err := e.list.text()
	return err == nil && !slices.ContainsFunc(e.rows(), func(row parameterRow) bool { return e.complaint(row) != "" })
}

// add makes an entry for a parameter and selects it.
func (e *parameterEditor) add(key string) {
	e.list.entries = append(e.list.entries, parameter{key: key})
	at := len(e.list.entries) - 1
	e.filter, e.search = allParameters, ""
	e.selected = slices.IndexFunc(e.rows(), func(row parameterRow) bool { return row.entry == at })
}

func (e *parameterEditor) remove(entry int) {
	e.list.entries = slices.Delete(e.list.entries, entry, entry+1)
	e.selected = min(e.selected, len(e.rows())-1)
}

func (e *parameterEditor) declare(d *connectionDialog) {
	cancel := false
	ui.Key("connection parameters")
	dismissed, closed := dialog{title: tr("Connection parameters"), width: 920, height: 720}.declare(func() {
		hint(tr("Configure parameters for this connection. Changes take effect after applying."))
		ui.Row().FillWidth().Shrink(0).MarginTop(16).Items(ui.Center).Children(func() {
			ui.Row().Pad(3).Radius(6).Border(1, hairline).Children(func() {
				if modeButton(trIn("connection.parameterEditor.tableMode", "Parameters"), !e.raw).Clicked() && e.raw {
					e.raw = false
					e.read()
				}
				text, err := e.list.text()
				if enabled(modeButton("Raw text", e.raw), e.raw || err == nil).Clicked() && !e.raw {
					e.raw, e.text, e.exposed = true, text, !e.hasSecrets()
				}
			})
			ui.Spacer()
			if !e.raw && compactButton("Add parameter", &lucide.Plus).Clicked() {
				e.add("")
			}
		})
		if e.raw {
			e.declareRaw()
		} else {
			e.declareTable()
		}
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		if enabled(textButton("Apply", primaryButton, nil), e.valid()).Clicked() {
			if !e.raw {
				e.text, _ = e.list.text()
			}
			d.config.URLParams = e.text
			e.open = false
		}
	})
	if cancel || dismissed || closed {
		e.open = false
	}
}

func modeButton(label string, pressed bool) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(28).PadX(10).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	if pressed {
		button.Background(muted)
	}
	return button.Children(func() { ui.Text(tr(label)).FontSize(13).Weight(gfx.WeightMedium).Color(ink) })
}

func (e *parameterEditor) declareRaw() {
	ui.Column().FillWidth().Basis(0).Grow(1).MarginTop(16).Gap(12).Children(func() {
		hint(tr("The original text is retained exactly unless you edit it. Unknown parameters and repeated names are supported."))
		if e.exposed {
			ui.TextArea(&e.text, tr("Raw text"), "").Mono().FillWidth().Basis(0).Grow(1)
			return
		}
		ui.Column().FillWidth().Basis(0).Grow(1).Gap(12).Items(ui.Center).Justify(ui.Center).Radius(6).Border(1, hairline).Children(func() {
			ui.Text(tr("The raw text contains sensitive parameters.")).FontSize(14).Color(ink)
			if textButton("Show raw text", outlineButton, nil).Clicked() {
				e.exposed = true
			}
		})
	})
}

func (e *parameterEditor) declareTable() {
	rows := e.rows()
	ui.Row().FillWidth().Shrink(0).MarginTop(16).Gap(8).Children(func() {
		ui.TextField(&e.search, tr("Search names or descriptions"), tr("Search names or descriptions")).Icon(lucide.Search).Basis(0).Grow(1)
		ui.Select(&e.filter, []parameterFilter{allParameters, configuredParameters, customParameters}, func(f parameterFilter) string { return string(f) }).
			Label(tr("Show parameters")).Width(144).Height(32)
	})
	if slices.ContainsFunc(e.list.entries, func(p parameter) bool { return p.opaque && !p.blank }) {
		ui.Wrap(tr("Some existing parameters contain an unrecognized escape or format. They are preserved unchanged; use raw text to edit them.")).
			FontSize(12).Color(warningInk).FillWidth().MarginTop(8)
	}
	ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).MarginTop(16).Gap(16).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Radius(6).Border(1, hairline).Clip().Children(func() {
			ui.Row().FillWidth().Height(36).Shrink(0).Items(ui.Center).Background(muted).Children(func() {
				for i, title := range []string{"Parameter", "Value", "State"} {
					ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightMedium).Color(ink).WidthPercent(parameterColumns[i]).PadX(12)
				}
			})
			none := true
			ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
				for i, row := range rows {
					if e.shows(row) {
						none = false
						ui.KeyInt(i)
						e.declareRow(i, row)
					}
				}
			})
			if none {
				ui.Text(tr("No matching parameters. Custom parameters can be added above.")).FontSize(14).Color(mutedInk).Absolute().Left(24).Top(60)
			}
		})
		ui.Column().Width(280).FillHeight().Shrink(0).Pad(17).Gap(16).Radius(6).Border(1, hairline).Children(func() {
			if e.selected < 0 || e.selected >= len(rows) {
				hint(tr("Select a parameter to edit its value and view its description."))
				return
			}
			ui.KeyInt(e.selected)
			ui.Column().FillWidth().Gap(16).Children(func() { e.declareDetails(rows[e.selected]) })
		})
	})
	if _, err := e.list.text(); err != nil {
		ui.Text(tr("Check parameter names and values. This driver may require a different escaping format; raw text can preserve its original syntax.")).
			FontSize(12).Color(danger).MarginTop(8)
	}
}

// parameterColumns are the parts of the table's width its columns have.
var parameterColumns = [3]float32{45, 35, 20}

const hiddenValue = "••••••••"

func (e *parameterEditor) declareRow(i int, row parameterRow) {
	value, state, tint := tr("Not set"), "Default", mutedInk
	if row.entry < 0 {
		value = firstText(row.definition.fallback, value)
	} else {
		entry := e.list.entries[row.entry]
		tint, value, state = ink, firstText(entry.value, tr("Empty value")), "Custom"
		if entry.flag {
			value = tr("Flag without a value")
		}
		if e.secret(row) {
			value = hiddenValue
		}
		if row.definition != nil {
			state = "Configured"
		}
	}
	line := ui.ButtonBase(firstText(e.key(row), tr("New parameter"))).FillWidth().Height(33).Shrink(0).Items(ui.Center).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.5)))
	if e.selected == i {
		line.Background(accent)
	}
	line.Draw(func(d *ui.DrawContext) {
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: d.Rect.Width, Height: 1}, hairline)
	}).Children(func() {
		ui.Text(firstText(e.key(row), tr("New parameter"))).FontSize(12).Mono().Color(ink).Ellipsis().WidthPercent(parameterColumns[0]).PadX(12)
		ui.Text(value).FontSize(12).Mono().Color(tint).Ellipsis().WidthPercent(parameterColumns[1]).PadX(12)
		ui.Text(tr(state)).FontSize(12).Color(mutedInk).WidthPercent(parameterColumns[2]).PadX(8)
	})
	if line.Clicked() {
		e.selected = i
	}
}

func (e *parameterEditor) declareDetails(row parameterRow) {
	key := e.key(row)
	ui.Wrap(firstText(key, tr("New parameter"))).FontSize(14).Mono().Bold().Color(ink).FillWidth()
	definition := row.definition
	about := "A custom parameter supplied to the selected driver. Existing unknown parameters are preserved."
	if definition != nil {
		about = definition.about
	}
	hint(tr(about))
	opaque := row.entry >= 0 && e.list.entries[row.entry].opaque
	if definition == nil {
		entry := &e.list.entries[row.entry]
		ui.Column().FillWidth().Gap(6).Children(func() {
			ui.Text(tr("Parameter")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			lineField(&entry.key, "Parameter", "").Disabled(opaque && entry.raw != "")
		})
	} else {
		if definition.fallback != "" {
			ui.Text(trf("Default value: %s", definition.fallback)).FontSize(12).Color(mutedInk)
		}
		if definition.shared {
			hint(tr("This parameter shares its value with an existing connection setting. Applying updates both views."))
		}
	}
	ui.Column().FillWidth().Gap(6).Children(func() {
		ui.Text(tr("Value")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		e.declareValue(row, opaque)
		if complaint := e.complaint(row); complaint != "" {
			ui.Wrap(tr(complaint)).FontSize(12).Color(danger).FillWidth()
		}
	})
	if row.entry < 0 {
		return
	}
	entry := &e.list.entries[row.entry]
	if definition == nil && !opaque {
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			box := ui.Checkbox(&entry.flag, tr("Flag without a value")).Size(14, 14)
			ui.Text(tr("Flag without a value")).FontSize(12).Color(ink).LabelFor(box.N().ID)
		})
	}
	ui.Flow().FillWidth().Gap(8).Children(func() {
		label, icon := trIn("connection.parameterEditor.remove", "Remove"), &lucide.Trash2
		if definition != nil {
			label, icon = "Use default", &lucide.RotateCcw
			if definition.repeats {
				label, icon = "Delete value", &lucide.Trash2
			}
		}
		if compactButton(label, icon).Clicked() {
			at := row.entry
			ui.After(func() { e.remove(at) })
		}
		if definition != nil && definition.repeats && compactButton("Add another value", &lucide.Copy).Clicked() {
			ui.After(func() { e.add(definition.name) })
		}
	})
}

func (e *parameterEditor) declareValue(row parameterRow, opaque bool) {
	value := ""
	if row.entry >= 0 {
		value = e.list.entries[row.entry].value
	}
	before := value
	switch definition := row.definition; {
	case e.secret(row):
		e.fieldStates.secret(&value, "Value", "").Disabled(opaque)
	case definition != nil && len(definition.choices) > 0:
		choices := slices.Clone(definition.choices)
		if !slices.Contains(choices, value) {
			choices = append([]string{value}, choices...)
		}
		ui.Select(&value, choices, func(choice string) string { return firstText(choice, tr("Default")) }).Label(tr("Value")).FillWidth().Height(32).Disabled(opaque)
	default:
		placeholder := tr("Not set")
		if definition != nil {
			placeholder = firstText(definition.fallback, placeholder)
		}
		lineField(&value, "Value", placeholder).Disabled(opaque)
	}
	if value == before {
		return
	}
	if row.entry >= 0 {
		entry := &e.list.entries[row.entry]
		entry.value, entry.flag = value, false
	} else {
		e.list.entries = append(e.list.entries, parameter{key: row.definition.name, value: value})
	}
}
