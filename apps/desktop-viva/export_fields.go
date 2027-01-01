package main

import (
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// dumpHeight is the most of the window the body of the dialog takes.
const dumpHeight = 0.85

func (w *workspace) declareDatabaseExport() {
	d := &w.dump
	if !d.open {
		return
	}
	cancelID := dialogPart("database export", "cancel")
	act, cancelled := false, false
	_, closed := dialog{title: tr("Export Database"), icon: &lucide.Download, width: 720, compact: true, foot: workFoot, stays: true, focus: cancelID}.declare(func() {
		if d.run != nil {
			d.run.declareProgress()
			return
		}
		// It has the padding of the dialog to its right for the scroll bar.
		ui.Scroll().FillWidth().MaxHeight(ui.PageBounds().Height*dumpHeight - 127).MarginRight(-15).Children(func() {
			ui.Column().FillWidth().PadSides(8, 34, 8, 0).Gap(16).Children(func() { d.declareFields(w) })
		})
	}, func() {
		ui.Spacer()
		run := d.run
		switch {
		case run == nil:
			cancelled = workButton("Cancel", outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
			label := "Export"
			if d.whole {
				label = "Export All Databases"
			}
			act = enabled(workButton(label, primaryButton, &lucide.Download), d.ready()).Clicked()
		case run.task.running():
			cancelled = workButton("Run in background", outlineButton, nil).Clicked()
			act = enabled(workButton("Cancel", dangerButton, &lucide.X), !run.task.cancelling).Clicked()
		default:
			if run.task.state == taskDone {
				act = workButton("Open containing folder", primaryButton, &lucide.FolderOpen).Clicked()
			}
			cancelled = workButton("Close", outlineButton, nil).Clicked()
		}
	})
	switch {
	case cancelled || closed:
		d.open = false
	case act && d.run == nil:
		ui.After(func() { d.export(w) })
	case act && d.run.task.running():
		d.run.task.cancel()
	case act:
		w.reveal(d.run.files[0])
	}
}

func (d *databaseExport) declareFields(w *workspace) {
	ui.Column().FillWidth().Gap(12).Children(func() {
		titled(tr("Source Connection"), func() {
			w.connectionChoice(tr("Source Connection"), &d.place.ConnectionID, (*connection).hasTables)
		}).FillWidth()
		switch {
		case d.whole && len(d.databases.names) > 0:
			d.declarePicks(trIn("databaseExport.databaseSelection", "Databases"), &d.databases, func() {
				d.databases.declare("Search databases...", 176, nil, ink)
			})
		case !d.whole && len(d.databaseNames) > 0:
			d.declarePlace(w)
		}
		if !d.whole && d.place.Schema != "" && d.place.Schema != allSchemas {
			d.declareTables()
		}
		d.declareOptions(w)
	})
	if d.place != d.shown {
		// Below what was chosen everything is chosen again.
		switch {
		case d.place.ConnectionID != d.shown.ConnectionID:
			d.place.Database, d.place.Schema = "", ""
		case d.place.Database != d.shown.Database:
			d.place.Schema = ""
		}
		d.shown = d.place
		ui.Canvas().RequestFrame()
		d.load(w, "")
	}
}

func (d *databaseExport) declarePlace(w *workspace) {
	ui.Row().FillWidth().Gap(12).Children(func() {
		titled(tr("Source Database"), func() {
			choice(tr("Source Database"), "Select database", &d.place.Database, d.databaseNames, func(name string) string { return name })
		}).Basis(0).Grow(1).MinWidth(0)
		if len(d.schemas) == 0 {
			return
		}
		schemas := d.schemas
		if c := w.connection(d.place.ConnectionID); c != nil && c.DatabaseType == "postgres" {
			schemas = append([]string{allSchemas}, schemas...)
		}
		titled(tr("Select schema"), func() {
			choice(tr("Select schema"), "Select schema", &d.place.Schema, schemas, func(name string) string {
				if name == allSchemas {
					return tr("All schemas")
				}
				return name
			})
		}).Basis(0).Grow(1).MinWidth(0)
	})
}

// declarePicks is a list to choose from under its name and how many are chosen.
func (d *databaseExport) declarePicks(label string, list *pickList, body func()) {
	ui.Column().FillWidth().Gap(8).Children(func() {
		ui.Row().FillWidth().Height(16).Items(ui.Center).Children(func() {
			fieldLabel(tr(label))
			ui.Spacer()
			if len(list.names) > 0 {
				ui.Text(trf("%d/%d selected", len(list.chosen()), len(list.names))).FontSize(11).Color(mutedInk)
			}
		})
		body()
	})
}

func (d *databaseExport) declareTables() {
	d.declarePicks(trIn("databaseExport.tableSelection", "Tables"), &d.tables, func() {
		switch {
		case d.loading:
			smallText(tr("Loading tables..."))
		case d.failure != "":
			ui.Wrap(trf("Failed to load tables: %s", d.failure)).FontSize(12).LineHeight(16).Color(danger).FillWidth()
		case len(d.tables.names) == 0:
			smallText(tr("No tables found"))
		default:
			d.tables.declare("Filter tables (comma-separated or /regex/)...", 160, objectIcons[tableKind].icon, objectIcons[tableKind].color)
		}
	})
}

func (d *databaseExport) declareOptions(w *workspace) {
	o := &d.options
	c := w.connection(d.place.ConnectionID)
	mysql, postgres := c != nil && c.DatabaseType == "mysql", c != nil && c.DatabaseType == "postgres"
	ui.Column().FillWidth().PadTop(4).Gap(10).Children(func() {
		ui.Text(strings.ToUpper(tr("Options"))).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk)
		tickLine("Table structure (DDL)", &o.Structure, true)
		if mysql {
			tickLine("Include database setup (CREATE DATABASE / USE)", &o.CreateDatabase, true)
		}
		tickLine("Add DROP TABLE IF EXISTS before DDL", &o.DropTable, o.Structure)
		if postgres && o.Structure && o.DropTable && !o.Objects {
			noteText("Restore stops and preserves existing objects if a dependent view in the target is missing from the export.").PadLeft(20)
		}
		if mysql && o.Structure {
			tickLine("Omit AUTO_INCREMENT (for fresh-install scripts)", &o.OmitIncrement, true)
		}
		if mysql && (o.Data || o.Objects) {
			tickLine("Omit database prefix in table names", &o.OmitDatabase, true)
		}
		if o.Data {
			tickLine(`Preserve original language in SQL (decode \uXXXX escapes)`, &o.OriginalLanguage, true)
		}
		tickLine("Table data (INSERT)", &o.Data, true)
		ui.Column().FillWidth().Gap(4).Children(func() {
			tickLine("Use Standard SQL INSERT for table data", &o.Standard, o.Data)
			noteText("Uses ANSI double-quoted identifiers and portable scalar literals. DDL and other objects keep the source database dialect.").PadLeft(20)
		})
		if o.Data {
			d.declareInsertMode()
		}
		tickLine("Views / Procedures / Functions / Sequences", &o.Objects, true)
		d.declareSplitting()
		d.declareLimit()
	})
}

func (d *databaseExport) declareInsertMode() {
	o := &d.options
	ui.Column().FillWidth().PadTop(2).Gap(6).Children(func() {
		fieldLabel(tr("SQL INSERT Export Mode"))
		ui.Row().Gap(20).Children(func() {
			for _, single := range []bool{false, true} {
				label := "Batch append"
				if single {
					label = "One row per statement"
				}
				radioLine(&o.Single, single, label, 14, func() ui.Box { return ui.Text(tr(label)).FontSize(12).LineHeight(16).Color(ink) })
			}
		})
		about := "Combine multiple rows into each INSERT statement for smaller files and faster execution."
		if o.Single {
			about = "Write one complete INSERT statement per row for easier individual execution and troubleshooting."
		}
		noteText(about)
	})
}

func (d *databaseExport) declareSplitting() {
	o := &d.options
	ui.Row().MinHeight(16).Gap(12).Items(ui.Center).Children(func() {
		if tickLine("Split SQL export into a ZIP archive", &o.SplitBySize, true).Changed() && o.SplitBySize {
			o.SplitByTable = false
		}
		if o.SplitBySize {
			ui.TextField(&d.partSize, tr("Maximum size per SQL part (MB)"), "").Width(96).Height(28)
		}
	})
	if o.SplitBySize {
		noteText(trf("Creates a ZIP archive containing numbered SQL parts and a manifest. Parts are split between complete SQL statements (%d–%d MB).", minPartMegabytes, maxPartMegabytes)).PadLeft(20)
	}
	if (d.whole || d.place.Schema != allSchemas) && (o.Structure || o.Data) {
		if tickLine("Split SQL by table (ZIP)", &o.SplitByTable, true).Changed() && o.SplitByTable {
			o.SplitBySize = false
		}
	}
}

func (d *databaseExport) declareLimit() {
	o := &d.options
	limited := o.Data && o.LimitRows
	ui.Row().MinHeight(16).Gap(12).Items(ui.Center).Children(func() {
		tickLine("Limit rows per table", &o.LimitRows, o.Data)
		if limited {
			ui.TextField(&d.rowLimit, tr("Rows per table"), "").Width(112).Height(28)
		}
	})
	if !limited {
		return
	}
	noteText("Export at most the given number of rows per table. Rows follow the export's existing read order; tables without a stable order may pick different rows between runs.").PadLeft(20)
	ui.Column().FillWidth().PadLeft(20).Gap(6).Children(func() {
		ui.Row().Gap(16).Items(ui.Center).Children(func() {
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				smallText(tr("Sort column"))
				ui.TextField(&o.SortColumn, tr("Sort column"), tr("e.g. id, created_at")).Width(176).Height(28).FontSize(12)
			})
			for _, descending := range []bool{false, true} {
				label := "Earliest first"
				if descending {
					label = "Latest first"
				}
				radioLine(&o.SortDescending, descending, label, 13, func() ui.Box { return ui.Text(tr(label)).FontSize(12).LineHeight(16).Color(ink) })
			}
		})
		noteText("Orders each table by this column before taking the first N rows. Leave blank to keep the existing read order; a table without this column falls back too, and the rows it exports may differ between runs.")
	})
}
