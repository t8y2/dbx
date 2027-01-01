package main

import (
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

var emeraldInk = gfx.RGB(0, 153, 102)

func (w *workspace) declareImport() {
	d := &w.imports
	if !d.open {
		return
	}
	frame := workDialog{title: "Import Data", icon: lucide.FileUp, width: 980, hide: "Minimize import", focus: dialogPart("table import", "cancel"), page: int(d.step)}
	if d.given != "" {
		frame.title = "Import Table Data"
	}
	running := d.run != nil && d.run.task.running()
	frame.busy = running
	if d.run == nil {
		frame.hide = "" // there is nothing yet to come back to
	}
	hidden, closed := frame.declare(func() { d.declare(w) }, func() {
		ui.Spacer()
		switch {
		case running:
			stop := textButton(tr("Cancel"), dangerButton, nil).Hit(frame.focus, tr("Cancel")).Disabled(d.run.task.cancelling)
			if stop.Clicked() {
				d.run.task.cancel()
			}
			return
		case d.run != nil:
			d.open = !wizardButton("Close", outlineButton, lucide.X).Hit(frame.focus, tr("Close")).Clicked()
			if d.run.task.state == taskDone && wizardButton("Done", primaryButton, lucide.Check).Clicked() {
				d.open = false
			}
			return
		}
		d.open = !wizardButton("Cancel", outlineButton, lucide.X).Hit(frame.focus, tr("Cancel")).Clicked()
		if d.step > sourceStep && wizardButton(trIn("tableImport.back", "Back"), outlineButton, lucide.ArrowLeft).Clicked() {
			d.step--
		}
		if d.step == reviewStep {
			if enabled(wizardButton("Start Import", primaryButton, lucide.Upload), d.canOpen(reviewStep)).Clicked() {
				ui.After(func() { d.start(w) })
			}
		} else if enabled(wizardButton("Next", primaryButton, lucide.ArrowRight), d.canOpen(d.step+1)).Clicked() {
			d.step++
		}
	})
	if hidden || closed {
		d.open = false // the list of background tasks still has it
	}
}

func (d *tableImport) declare(w *workspace) {
	ui.Row().FillWidth().Height(40).Shrink(0).Gap(8).Children(func() {
		ui.Row().Basis(0).Grow(1).MinWidth(0).FillHeight().PadX(12).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
			smallText(tr("Target table")).Shrink(0)
			ui.Text(d.place(w)).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
		})
		label := "Select File"
		if d.path != "" {
			label = "Change File"
		}
		icon := lucide.Upload
		choose := enabled(wizardButton(label, outlineButton, icon).Height(40).PadX(12), (d.run == nil || !d.run.task.running()) && !d.reading)
		if choose.Clicked() {
			ui.After(func() {
				d.run = nil
				d.choose(w)
			})
		}
	})
	if step, ok := steps(importStepNames, int(d.step), func(i int) bool { return d.canOpen(importStep(i)) }); ok {
		d.step = importStep(step)
	}
	switch d.step {
	case sourceStep:
		d.declareSource(w)
	case optionsStep:
		d.declareOptions(w)
	case mappingStep:
		d.declareMapping()
	case reviewStep:
		d.declareReview(w)
	default:
		d.run.declare()
	}
	if d.filling && d.step != runStep {
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			turning(14, mutedInk)
			smallText(tr("Loading..."))
		})
	}
	if d.failure != "" && d.step != runStep {
		failureLine(d.failure, &d.failed)
		if d.options.Format == "sql" && d.path != "" && d.file == nil {
			d.declareScriptHint(w)
		}
	}
}

func (d *tableImport) declareScriptHint(w *workspace) {
	ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
		hint := "This file is not a single-table INSERT script (a full-database export usually contains CREATE and INSERT statements for many tables). Run it with \"Execute SQL File\" instead, which streams the script in chunks and suits large files."
		ui.Wrap(tr(hint)).FontSize(12).LineHeight(16).Color(mutedInk).Basis(0).Grow(1)
		if workButton("Execute SQL File", outlineButton, nil).Height(24).PadX(8).Clicked() {
			ui.After(func() { d.runInstead(w) })
		}
	})
}

func (d *tableImport) declareSource(w *workspace) {
	drop := ui.Column().FillWidth().Height(158).Shrink(0).Pad(24).Items(ui.Center).Radius(6)
	drop.Draw(func(c *ui.DrawContext) { c.DashedBorder(c.Rect, 6, 1, hairline) })
	drop.Children(func() {
		ui.Icon(lucide.FileUp).Size(32, 32).Color(mutedInk)
		ui.Text(d.fileName()).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).MarginTop(12)
		if workButton("Select File", primaryButton, &lucide.Upload).MarginTop(16).Clicked() {
			ui.After(func() { d.choose(w) })
		}
	})
	ui.Row().FillWidth().Gap(8).Children(func() {
		icons := map[string]*gfx.Icon{"json": &lucide.FileBraces, "excel": &lucide.FileSpreadsheet, "sql": &lucide.FileCode}
		for _, format := range importFormats {
			ui.Key(format.id)
			icon := icons[format.id]
			if icon == nil {
				icon = &lucide.FileText
			}
			if optionCard(format.label, tr(format.about), icon, d.options.Format == format.id).Height(92).Clicked() {
				d.options = newImportOptions(format.id)
				d.showRows()
				if d.path != "" {
					ui.After(func() { d.readFile(w) })
				}
			}
		}
	})
}

// third is one of three fields in a row.
func third(label string, field func()) {
	titled(tr(label), field).Basis(0).Grow(1).MinWidth(0)
}

func itself(name string) string { return name }

// countField is a field for a number, as typed.
func countField(label string, typed *string) {
	ui.TextField(typed, tr(label), "").FillWidth().Height(32)
}

// fitting is a list as wide as what is chosen in it.
func fitting[T comparable](label string, value *T, choices []T, name func(T) string) ui.Box {
	return ui.Select(value, choices, name).Label(tr(label)).FontSize(12).Height(32).Self(ui.Start)
}

func (d *tableImport) declareOptions(w *workspace) {
	o := &d.options
	ui.Row().FillWidth().Gap(12).Children(func() {
		third("Source format", func() {
			ids, names := []string{}, map[string]string{}
			for _, format := range importFormats {
				ids, names[format.id] = append(ids, format.id), format.label
			}
			fitting("Source format", &o.Format, ids, func(id string) string { return tr(names[id]) })
		})
		third("Preview rows", func() { countField("Preview rows", &d.preview) })
		third("Source file", func() { shownValue(d.fileName()) })
	})
	d.declareTarget(w)
	switch {
	case delimited(o.Format):
		panel().Gap(12).Children(func() { d.declareTextOptions() })
	case o.Format == "sql":
		panel().Children(func() { d.declareEncoding() })
	case o.Format == "json":
		panel().Children(func() {
			titled(tr("JSON rows"), func() {
				names := map[string]string{"auto": "Auto-detect", "objects": "Objects", "arrays": "Arrays"}
				fitting("JSON rows", &o.Shape, []string{"auto", "objects", "arrays"}, func(shape string) string { return tr(names[shape]) })
			})
		})
	case o.Format == "excel":
		panel().Gap(12).Children(func() { d.declareSheetOptions() })
	}
	d.declareConflicts(w)
	panel().Gap(4).Children(func() {
		smallCheck(&d.goOn, "Continue after failed rows")
		noteText("Rows that fail are reported and skipped instead of stopping the import. Retrying a failed batch row by row makes imports with errors slower.")
	})
	ui.Row().Gap(8).Items(ui.Center).Children(func() {
		label := "Load Preview"
		if d.file != nil {
			label = "Reload Preview"
		}
		if enabled(workButton(label, primaryButton, &lucide.RefreshCw), d.path != "" && !d.reading).Clicked() {
			ui.After(func() { d.readFile(w) })
		}
		switch {
		case d.reading:
			turning(14, mutedInk)
		case d.file != nil && d.file.Exact:
			smallText(trf("%d rows, %d columns", d.file.Total, len(d.file.Columns)))
		case d.file != nil:
			smallText(trf("Previewed %d rows, %d columns; total will be confirmed during import", len(d.file.Rows), len(d.file.Columns)))
		}
	})
	if d.path != "" {
		d.takeOptions(w)
	}
}

func (d *tableImport) declareTarget(w *workspace) {
	create, table, schema := d.create, d.table, d.at.Schema
	ui.Row().FillWidth().Radius(6).Border(1, hairline).Pad(12).Gap(12).Children(func() {
		titled(tr("Target"), func() {
			ui.Row().FillWidth().Gap(8).Children(func() {
				about := d.table
				if about == "" {
					about = tr("No table selected")
				}
				if optionCard("Existing table", about, nil, !d.create).Height(67).Disabled(d.given == "" && len(d.tables) == 0).Clicked() {
					d.create = false
				}
				if optionCard(trIn("tableImport.createTable", "Create table"), tr("Infer columns from the file"), nil, d.create).Height(67).Clicked() {
					d.create = true
				}
			})
		}).Basis(0).Grow(1.2).MinWidth(0)
		if len(d.schemas) > 0 {
			titled(tr("Target Schema"), func() {
				if d.given != "" {
					shownValue(d.at.Schema)
					return
				}
				choice(tr("Target Schema"), "Select schema", &d.at.Schema, d.schemas, itself)
			}).Basis(0).Grow(1).MinWidth(0)
		}
		titled(tr("Table name"), func() {
			switch {
			case d.create:
				ui.TextField(&d.name, tr("Table name"), "").FillWidth().Height(32).FontSize(12).Mono()
			case d.given != "":
				shownValue(d.table)
			default:
				choice(tr("Table name"), "No table selected", &d.table, d.tables, itself)
			}
		}).Basis(0).Grow(1.2).MinWidth(0)
	})
	switch {
	case d.at.Schema != schema:
		d.table = ""
		ui.After(func() { d.fill(w) })
	case d.create != create && !d.create && len(d.columns) == 0 && d.table != "", d.table != table:
		ui.After(func() { d.fill(w) })
	case d.create != create:
		if d.create && d.conflict == conflictUpdate {
			d.conflict = conflictError
		}
		ui.After(d.remap)
	}
}

var textEncodings = []string{"auto", "utf8", "gbk", "windows1252", "utf16Le", "utf16Be"}

var textEncodingNames = map[string]string{
	"auto": "Auto-detect", "utf8": "UTF-8", "gbk": "GBK / GB18030", "windows1252": "Windows-1252", "utf16Le": "UTF-16 LE", "utf16Be": "UTF-16 BE",
}

func encodingName(encoding string) string { return textEncodingNames[encoding] }

func (d *tableImport) declareEncoding() {
	third("Encoding", func() {
		fitting("Encoding", &d.options.Encoding, textEncodings, func(encoding string) string { return tr(encodingName(encoding)) })
		if d.options.Encoding == "auto" && d.file != nil && d.file.Encoding != nil {
			ui.Text(trf("Detected: %s", tr(encodingName(*d.file.Encoding)))).FontSize(11).LineHeight(16.5).Color(mutedInk).Ellipsis()
		}
	})
}

func (d *tableImport) declareTextOptions() {
	o := &d.options
	ui.Row().FillWidth().Gap(12).Children(func() {
		d.declareEncoding()
		third("Delimiter", func() { ui.TextField(&o.Delimiter, tr("Delimiter"), "").FillWidth().Height(32).Mono() })
		third("Decimal separator", func() { fitting("Decimal separator", &o.Decimal, []string{".", ","}, itself) })
		third("Title row (0 for none)", func() { countField("Title row (0 for none)", &d.titleRow) })
		third("Data start row", func() { countField("Data start row", &d.dataRow) })
		third("Last data row (0 for end)", func() { countField("Last data row (0 for end)", &d.lastRow) })
	})
	ui.Row().FillWidth().Gap(12).Children(func() {
		ui.Column().Width(140).Shrink(0).Children(func() { smallCheck(&o.Trim, "Trim values") })
		ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
			smallCheck(&o.DecodeGuard, "Decode DBX spreadsheet protection")
			noteText("Enable only for delimited files exported by DBX.")
		})
		ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
			smallCheck(&o.EmptyAsNull, "Empty string as NULL")
			noteText(`When checked, empty fields import as NULL and \N becomes plain text; otherwise empty fields stay as empty strings and \N imports as NULL.`)
		})
	})
}

func (d *tableImport) declareSheetOptions() {
	o := &d.options
	ui.Row().FillWidth().Gap(12).Children(func() {
		third("Sheet", func() {
			var sheets []string
			if d.file != nil {
				sheets = d.file.Sheets
			}
			fitting("Sheet", &o.Sheet, sheets, itself).Placeholder(tr("First sheet"))
		})
		third("Title row (0 for none)", func() { countField("Title row (0 for none)", &d.titleRow) })
		third("Data start row", func() { countField("Data start row", &d.dataRow) })
		third("Last data row (0 for end)", func() { countField("Last data row (0 for end)", &d.lastRow) })
	})
	ui.Column().FillWidth().Gap(4).Children(func() {
		smallCheck(&o.EmptyAsNull, "Empty string as NULL")
		noteText("When checked, empty strings are imported as NULL; otherwise, they are preserved as empty strings.")
	})
}

// upserting are the types of databases whose rows can be kept or updated when a new one
// has their key.
var upserting = []string{"postgres", "kingbase", "opengauss", "sqlite", "cloudflare-d1", "duckdb", "mysql", "doris", "starrocks"}

func (d *tableImport) declareConflicts(w *workspace) {
	if !slices.Contains(upserting, w.connection(d.at.ConnectionID).DatabaseType) {
		return
	}
	names := map[string]string{conflictError: "Stop with an error", conflictSkip: "Skip duplicate rows", conflictUpdate: "Update the existing row"}
	choices := []string{conflictError, conflictSkip}
	keyless := !d.create && len(d.primaryKeys()) == 0
	if !d.create && !keyless {
		choices = append(choices, conflictUpdate)
	}
	panel().Gap(6).Children(func() {
		fieldLabel(tr("On primary-key conflict"))
		choice(tr("On primary-key conflict"), "", &d.conflict, choices, func(policy string) string { return tr(names[policy]) })
		if keyless && !d.filling {
			noteText("Updating conflicts requires primary-key metadata for the target table.")
		}
	})
}

// smallCheck is an option with a small checkbox in the color of the theme.
func smallCheck(value *bool, label string) ui.Box {
	line := ui.ToggleBase(value, label).Row().Height(16).Shrink(0).Gap(8).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
	return line.Children(func() {
		tickBox(*value)
		ui.Text(tr(label)).FontSize(12).LineHeight(16).Color(ink)
	})
}

func tickBox(on bool) {
	box := ui.Row().Size(14, 14).Shrink(0).Radius(2.5).Border(1, nativeLine).Background(nativePaper).Center()
	if on {
		box.Border(1, primaryInk).Background(primaryInk)
	}
	box.Children(func() {
		if on {
			ui.Icon(lucide.Check).Size(12, 12).Color(onPrimary)
		}
	})
}
