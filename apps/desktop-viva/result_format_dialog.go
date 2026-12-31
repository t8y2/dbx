package main

import (
	"crypto/rand"
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/autocomplete"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// formatDialog is the panel under a heading that chooses how the column is shown.
type formatDialog struct {
	open   bool
	column int // of the result

	kind           formatKind
	unit           string
	pattern        ui.Field
	patterns       *autocomplete.Autocomplete
	zone           string
	zones          timeZones
	path           ui.Field
	grouping       bool
	places         ui.Field
	prefix, suffix ui.Field
	labels         ui.Field
	saved          string // the ID of a saved template, "" for a new one
	filled         string // the one that the fields below were filled in with
	name, template ui.Field
}

var (
	formatKinds     = []formatKind{dateFormat, jsonPathFormat, maskFormat, numberFormat, enumFormat, templateFormat}
	formatKindNames = map[formatKind]string{
		dateFormat: "Unix timestamp", jsonPathFormat: "JSON path", maskFormat: "Mask text", numberFormat: "Number",
		enumFormat: "Enum Mapping", templateFormat: "Custom template",
		hexFormat: "Binary as hexadecimal", textFormat: "Binary as UTF-8", uuidFormat: "Binary as UUID", swappedUUIDFormat: "Binary as UUID (time-swapped)",
	}
	timestampUnits     = []string{"auto", "seconds", "milliseconds"}
	timestampUnitNames = map[string]string{"auto": "Auto", "seconds": "Seconds", "milliseconds": "Milliseconds"}
)

// begin opens the panel with the format the column has.
func (d *formatDialog) begin(view *resultGrid, column int) {
	zones := d.zones
	*d = formatDialog{open: true, column: column, zones: zones, zone: zones.Local, patterns: autocomplete.New(), kind: dateFormat, unit: "auto"}
	d.pattern.SetText("YYYY-MM-DD HH:mm:ss")
	d.path.SetText("$.user.name")
	d.prefix.SetText("4")
	d.suffix.SetText("4")
	d.template.SetText("${value}")
	if format := view.savedFormat(column); format.compile() != nil {
		d.take(format)
	}
	if zones.Names != nil {
		return
	}
	w := view.pane.tab.workspace
	w.background.run(func() func() {
		zones, err := w.core.timeZones()
		return func() {
			w.report(err)
			if d.zones = zones; d.zone == "" {
				d.zone = zones.Local
			}
		}
	})
}

// take fills the panel in with a format.
func (d *formatDialog) take(f *columnFormat) {
	switch d.kind = f.Kind; f.Kind {
	case dateFormat:
		d.unit = f.Unit
		d.pattern.SetText(f.Pattern)
		if f.Timezone != "" {
			d.zone = f.Timezone
		}
	case jsonPathFormat:
		d.path.SetText(f.Path)
	case maskFormat:
		d.prefix.SetText(strconv.Itoa(*f.Prefix))
		d.suffix.SetText(strconv.Itoa(*f.Suffix))
	case numberFormat:
		if d.grouping = *f.Grouping; f.Places != nil {
			d.places.SetText(strconv.Itoa(*f.Places))
		}
	case enumFormat:
		labels, _ := json.MarshalIndent(f.Labels, "", "  ")
		d.labels.SetText(string(labels))
	case savedFormat:
		d.kind = templateFormat
		d.choose(f.SavedID)
	case templateFormat:
		d.template.SetText(f.Template)
	}
}

// choose fills in a saved template, or the start of a new one for "".
func (d *formatDialog) choose(id string) {
	saved, ok := formats.Templates[id]
	if !ok {
		id, saved.Template = "", "${value}"
	}
	d.saved, d.filled = id, id
	d.name.SetText(saved.Name)
	d.template.SetText(saved.Template)
}

// draft is the format the panel describes. It does not compile while it is incomplete.
func (d *formatDialog) draft() *columnFormat {
	number := func(field *ui.Field) *int {
		n, _ := strconv.Atoi(strings.TrimSpace(field.Text()))
		n = max(n, 0)
		return &n
	}
	f := &columnFormat{Kind: d.kind}
	switch d.kind {
	case dateFormat:
		f.Unit, f.Pattern, f.Timezone = d.unit, d.pattern.Text(), d.zone
	case jsonPathFormat:
		if f.Path = strings.TrimSpace(d.path.Text()); f.Path == "" {
			f.Path = "$"
		}
	case maskFormat:
		f.Prefix, f.Suffix = number(&d.prefix), number(&d.suffix)
	case numberFormat:
		f.Grouping = &d.grouping
		if text := strings.TrimSpace(d.places.Text()); text != "" {
			places, err := strconv.Atoi(text)
			if err != nil {
				places = -1
			}
			f.Places = &places
		}
	case enumFormat:
		if json.Unmarshal([]byte(d.labels.Text()), &f.Labels) != nil {
			f.Labels = nil
		}
	case templateFormat:
		if f.Template = strings.TrimSpace(d.template.Text()); f.Template == "" {
			f.Template = "${value}"
		}
	}
	return f
}

func (d *formatDialog) save(view *resultGrid) {
	changes, format := formatChanges{}, d.draft()
	if name := strings.TrimSpace(d.name.Text()); d.kind == templateFormat && name != "" {
		if d.saved == "" {
			d.saved = "fmt_" + rand.Text()
		}
		changes.Templates = map[string]*formatTemplate{d.saved: {ID: d.saved, Name: name, Template: format.Template}}
		format = &columnFormat{Kind: savedFormat, SavedID: d.saved}
	}
	changes.Columns = map[string]*columnFormat{view.formatKeys(d.column)[0]: format}
	view.pane.tab.workspace.changeFormats(changes)
	d.open = false
}

// clearFormat takes the format of a column away, wherever it is stored.
func (view *resultGrid) clearFormat(place int) {
	changes := formatChanges{Columns: map[string]*columnFormat{}}
	for _, key := range view.formatKeys(place) {
		changes.Columns[key] = nil
	}
	view.pane.tab.workspace.changeFormats(changes)
}

// forget asks before a saved template is deleted, with the columns that use it.
func (d *formatDialog) forget(view *resultGrid) {
	id := d.saved
	d.open = false
	view.pane.dialog = resultDialog{
		open: true, danger: true, title: "Delete template", action: "Delete",
		message: trf("Delete \"%s\"? Formatting will be cleared from every column using this template.", formats.Templates[id].Name),
		proceed: func() {
			changes := formatChanges{Columns: map[string]*columnFormat{}, Templates: map[string]*formatTemplate{id: nil}}
			for key, format := range formats.Columns {
				if format != nil && format.Kind == savedFormat && format.SavedID == id {
					changes.Columns[key] = nil
				}
			}
			view.pane.tab.workspace.changeFormats(changes)
		},
	}
}

func (d *formatDialog) declare(view *resultGrid, at ui.Rect) {
	if !d.open || view.formatKeys(d.column) == nil {
		return
	}
	// The panel hangs off a box over the heading, which the grid paints itself.
	grid := view.grid.Bounds()
	anchor := ui.Column().Absolute().Left(at.X-grid.X).Top(at.Y-grid.Y).Size(at.Width, at.Height)
	ui.Popover(anchor, &d.open, ui.PopoverSpec{Width: 520, Align: ui.Start, NoPadding: true}, func() {
		ui.Column().FillWidth().Children(func() { d.declarePanel(view) })
	})
}

func (d *formatDialog) declarePanel(view *resultGrid) {
	ui.Column().FillWidth().Height(53).Shrink(0).PadX(12).PadY(8).Gap(2).Background(barFill).Children(func() {
		ui.Text(trf("Formatter for '%s'", view.set.result.Columns[d.column])).FontSize(14).Weight(gfx.WeightSemibold).Ellipsis()
		ui.Text(tr("Formats display only; raw values stay unchanged.")).FontSize(11).Color(mutedInk)
	})
	rule()
	format := d.draft()
	shown := format.compile()
	ui.Scroll().FillWidth().MaxHeight(270).Children(func() {
		ui.Column().FillWidth().Pad(12).Gap(12).Children(func() {
			kinds := formatKinds
			if formatsBytes(view.set.typeOf(d.column)) {
				kinds = append(slices.Clone(kinds), hexFormat, textFormat, uuidFormat, swappedUUIDFormat)
			}
			labeled("Type", func() {
				ui.Select(&d.kind, kinds, func(kind formatKind) string { return tr(formatKindNames[kind]) }).Label(tr("Type")).Height(32).FontSize(12)
			})
			switch d.kind {
			case dateFormat:
				d.declareDate()
			case jsonPathFormat:
				labeled("JSON path", func() { formatField(&d.path, "JSON path", "$.user.name").FontFace(gridFace) })
			case maskFormat:
				ui.Row().FillWidth().Gap(8).Children(func() {
					labeled("Visible prefix", func() { formatField(&d.prefix, "Visible prefix", "") }).Basis(0).Grow(1)
					labeled("Visible suffix", func() { formatField(&d.suffix, "Visible suffix", "") }).Basis(0).Grow(1)
				})
			case numberFormat:
				ui.Row().FillWidth().Items(ui.Center).Children(func() {
					ui.Text(tr("Thousands separators")).FontSize(12).Weight(gfx.WeightMedium)
					ui.Spacer()
					settingSwitch("Thousands separators", &d.grouping, 24, 14)
				})
				labeled("Decimal places (0–20)", func() { formatField(&d.places, "Decimal places (0–20)", "Automatic") })
				formatHint("Use standard notation; grouping example: 1,234.56. Leave decimal places empty to preserve precision.")
			case enumFormat:
				labeled("Enum Mapping", func() {
					ui.TextArea(&d.labels, tr("Enum Mapping"), tr(`{"0":"Pending","1":"Paid"}`)).FillWidth().Height(76).FontSize(12).FontFace(gridFace)
					if strings.TrimSpace(d.labels.Text()) != "" && shown == nil {
						ui.Text(tr("Enter a JSON object with non-empty text labels.")).FontSize(11).Color(danger)
					}
				})
			case templateFormat:
				d.declareTemplate(view)
			}
			d.declarePreview(view, shown)
		})
	})
	rule()
	ui.Row().FillWidth().Height(45).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(barFill).Children(func() {
		small := func(button ui.Box) ui.Box { return button.Small().FontSize(12) }
		if small(ui.Button(tr("Clear")).Ghost()).Disabled(view.savedFormat(d.column) == nil).Clicked() {
			view.clearFormat(d.column)
			d.open = false
		}
		ui.Spacer()
		if small(ui.Button(tr("Cancel")).Outline()).Clicked() {
			d.open = false
		}
		if small(ui.Button(tr("Save")).Background(primaryInk).Color(onPrimary)).Disabled(shown == nil).Clicked() {
			d.save(view)
		}
	})
}

func (d *formatDialog) declareDate() {
	ui.Row().FillWidth().Gap(8).Children(func() {
		labeled("Timestamp unit", func() {
			ui.Select(&d.unit, timestampUnits, func(unit string) string { return tr(timestampUnitNames[unit]) }).Label(tr("Timestamp unit")).Height(32).FontSize(12)
		}).Shrink(0)
		labeled("Datetime pattern", func() {
			d.patterns.View(&d.pattern, "Datetime pattern", "Select or enter a datetime pattern", autocomplete.Spec{Options: momentPatterns}).
				FillWidth().Height(32).FontSize(12)
		}).Basis(0).Grow(1)
		labeled("Timezone", func() {
			names := d.zones.Names
			if !slices.Contains(names, d.zone) {
				names = append([]string{d.zone}, names...)
			}
			ui.Combobox(&d.zone, names, nil, "Timezone").FillWidth().Height(32).FontSize(12)
		}).Basis(0).Grow(1)
	})
}

func (d *formatDialog) declareTemplate(view *resultGrid) {
	if len(formats.Templates) > 0 {
		labeled("Saved templates", func() {
			ids := []string{""}
			for id := range formats.Templates {
				ids = append(ids, id)
			}
			slices.SortFunc(ids[1:], func(a, b string) int { return strings.Compare(formats.Templates[a].Name, formats.Templates[b].Name) })
			ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
				if d.saved != d.filled {
					d.choose(d.saved)
				}
				ui.Select(&d.saved, ids, func(id string) string {
					if id == "" {
						return tr("New template")
					}
					return formats.Templates[id].Name
				}).Label(tr("Saved templates")).Basis(0).Grow(1).Height(32).FontSize(12)
				remove := ui.ButtonBase(tr("Delete template")).Size(32, 32).Shrink(0).Radius(6).Center().Tooltip(tr("Delete template")).Hover(ui.Look{}.Background(accent))
				remove.Children(func() { ui.Icon(lucide.Trash2).Size(14, 14).Color(danger) })
				if enabled(remove, d.saved != "").Clicked() {
					d.forget(view)
				}
			})
		})
	}
	labeled("Template name", func() { formatField(&d.name, "Template name", "Example: User label") })
	labeled("Template", func() { formatField(&d.template, "Template", "ID-${value}").FontFace(gridFace) })
	formatHint("Available variables: ${value}, ${upper}, ${lower}, ${length}. Give it a name to save it to the list.")
}

// declarePreview shows the first values as they are and as they would be shown.
func (d *formatDialog) declarePreview(view *resultGrid, format valueFormat) {
	labeled("Preview", func() {
		ui.Column().FillWidth().Radius(4).Border(1, hairline).Background(barFill).Children(func() {
			for row := range min(view.set.rows(), 5) {
				ui.KeyInt(row)
				if row > 0 {
					rule()
				}
				v := view.set.valueAt(datagrid.Cell{Row: view.set.place(row), Column: d.column})
				text := v.String()
				if format != nil {
					if formatted, ok := format(v); ok {
						text = formatted
					}
				}
				ui.Row().FillWidth().Height(28).PadX(8).Gap(8).Items(ui.Center).Children(func() {
					ui.Text(strconv.Itoa(row + 1)).FontSize(11).Color(mutedInk).Width(32).Shrink(0)
					ui.Text(v.String()).FontSize(11).FontFace(gridFace).Color(mutedInk).Ellipsis().Basis(0).Grow(1)
					ui.Text(text).FontSize(11).FontFace(gridFace).Ellipsis().Basis(0).Grow(1)
				})
			}
		})
	})
}

func labeled(label string, content func()) ui.Box {
	return ui.Column().Gap(6).Items(ui.Start).Children(func() {
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
		content()
	})
}

func formatField(field *ui.Field, label, placeholder string) ui.Box {
	return ui.TextField(field, tr(label), tr(placeholder)).FillWidth().Height(32).FontSize(12)
}

func formatHint(text string) {
	ui.Wrap(tr(text)).FontSize(11).LineHeight(16).Color(mutedInk).FillWidth()
}
