package main

import (
	"fmt"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const mappingHeight = 320 // of the lists of the mapping page

func (d *tableImport) mappedCount() string {
	return fmt.Sprintf("%d / %d", len(d.mappings()), len(d.file.Columns))
}

func (d *tableImport) rowCount() string {
	if d.file.Exact {
		return grouped(d.file.Total)
	}
	return trf("Previewed %d rows", len(d.file.Rows))
}

func (d *tableImport) declareMapping() {
	ui.Column().FillWidth().Gap(12).Children(func() {
		ui.Row().FillWidth().Gap(8).Children(func() {
			fact("File", d.file.Name)
			fact("Rows", d.rowCount())
			fact("Mapped", d.mappedCount())
		})
		ui.Row().FillWidth().Gap(12).Children(func() {
			width := float32(480)
			if d.create {
				width = 560
			}
			ui.Column().Width(width).Shrink(0).Radius(6).Border(1, hairline).Children(func() { d.declareColumns() })
			ui.Column().Basis(0).Grow(1).MinWidth(0).Radius(6).Border(1, hairline).Children(func() { d.declarePreview() })
		})
		problem := mappingError(d.mappings())
		if problem == "" {
			problem = d.conflictProblem()
		}
		if problem != "" {
			failureLine(problem, &d.failed)
		} else if needed := neededColumns(d.columns, d.mappings()); !d.create && len(needed) > 0 {
			warningLine(trf("Required target columns are not mapped: %s", strings.Join(needed, ", ")))
		}
	})
}

// take maps a column of the file or skips it. One that is taken again goes where it went
// before.
func (d *tableImport) take(i int, on bool) {
	if !on {
		if d.targets[i] != "" {
			d.skipped[i], d.targets[i] = d.targets[i], ""
		}
		return
	}
	if d.targets[i] == "" {
		d.targets[i] = d.usualTarget(i)
	}
}

// usualTarget is where a skipped column would go, or "".
func (d *tableImport) usualTarget(i int) string {
	switch {
	case d.skipped[i] != "":
		return d.skipped[i]
	case d.create:
		return d.file.Columns[i]
	}
	return byColumnName(d.file.Columns[i:i+1], d.columnNames())[0]
}

func (d *tableImport) declareColumns() {
	ui.Row().FillWidth().Height(32).PadX(12).Gap(6).Items(ui.Center).Children(func() {
		fieldLabel(tr("Column Mapping"))
		ui.Spacer()
		if d.create {
			return
		}
		act := func(label string) bool {
			button := ui.ButtonBase(tr(label)).Focus(focusLook()).Radius(4)
			button.Children(func() {
				text := smallText(tr(label))
				if button.State().Hovered {
					text.Color(ink)
				}
			})
			return button.Clicked()
		}
		dot := func() { smallText("·").Color(mutedInk.WithAlpha(0.4)) }
		if act("Map by Position") {
			d.targets, d.skipped = byPosition(d.file.Columns, d.columnNames()), make([]string, len(d.targets))
		}
		dot()
		if act("Map by Name") {
			d.targets, d.skipped = byColumnName(d.file.Columns, d.columnNames()), make([]string, len(d.targets))
		}
		dot()
		if act("Skip All") {
			for i := range d.targets {
				d.take(i, false)
			}
		}
	})
	rule()
	line := func(tick, source, target, kind func()) {
		ui.Row().FillWidth().Height(36).Shrink(0).PadX(8).Gap(8).Items(ui.Center).Children(func() {
			ui.Row().Width(16).Shrink(0).Children(tick)
			ui.Row().Basis(0).Grow(1).MinWidth(0).Children(source)
			ui.Row().Basis(0).Grow(1).MinWidth(0).Children(target)
			if d.create {
				ui.Row().Width(140).Shrink(0).Children(kind)
			}
		})
	}
	heading := func(text string) func() {
		return func() { ui.Text(tr(text)).FontSize(11).Weight(gfx.WeightMedium).Color(mutedInk) }
	}
	line(func() { d.declareTickAll() }, heading("Source"), heading(trIn("tableImport.targetColumn", "Target")), heading("Type"))
	ui.Slot().FillWidth().Height(1).MarginX(8).Background(hairline)
	names := append([]string{""}, d.columnNames()...)
	ui.Scroll().FillWidth().MaxHeight(mappingHeight - 37).Lazy().Children(func() {
		for i, column := range d.file.Columns {
			ui.KeyInt(i)
			line(func() {
				on := d.targets[i] != ""
				tick := ui.ButtonBase(column).Size(14, 14).Focus(focusLook()).Disabled(!on && d.usualTarget(i) == "")
				tick.Children(func() { tickBox(on) })
				if tick.Clicked() {
					d.take(i, !on)
				}
			}, func() {
				ui.Text(column).FontSize(12).Mono().Color(ink).Ellipsis()
			}, func() {
				if d.create {
					ui.TextField(&d.targets[i], trf("Target %s", column), "").FillWidth().Height(28).FontSize(12).Mono()
					return
				}
				before := d.targets[i]
				choice(trf("Target %s", column), "Skip", &d.targets[i], names, func(name string) string {
					if name == "" {
						return tr("Skip")
					}
					return name
				}).Height(28).Mono()
				if d.targets[i] == "" && before != "" {
					d.skipped[i] = before
				}
			}, func() {
				ui.TextField(&d.types[i], trf("Type %s", column), tr("Type")).FillWidth().Height(28).FontSize(12).Mono()
			})
		}
	})
}

func (d *tableImport) declareTickAll() {
	all, some := true, false
	for i := range d.targets {
		if d.targets[i] != "" {
			some = true
		} else if d.usualTarget(i) != "" {
			all = false
		}
	}
	label := "Select all"
	if all && some {
		label = "Deselect all"
	}
	tick := ui.ButtonBase(tr(label)).Size(14, 14).Focus(focusLook()).Tooltip(tr(label))
	tick.Children(func() {
		if some && !all {
			ui.Row().Size(14, 14).Radius(2.5).Background(primaryInk).Center().Children(func() { ui.Icon(lucide.Minus).Size(12, 12).Color(onPrimary) })
			return
		}
		tickBox(some)
	})
	if tick.Clicked() {
		for i := range d.targets {
			d.take(i, !all || !some)
		}
	}
}

// declarePreview shows the first rows, column by column so that each is as wide as what is
// in it.
func (d *tableImport) declarePreview() {
	ui.Row().FillWidth().Height(32).PadX(12).Items(ui.Center).Children(func() { fieldLabel(tr("Preview")) })
	rule()
	ui.Scroll().Sideways().Scrollbars().FillWidth().MaxHeight(mappingHeight).Children(func() {
		ui.Row().Children(func() {
			for i, name := range d.file.Columns {
				ui.KeyInt(i)
				skipped := d.targets[i] == ""
				ui.Column().Shrink(0).Children(func() {
					cell := func(text string, mono bool, width float32, color gfx.Color) {
						box := ui.Row().FillWidth().Height(29).Shrink(0).PadX(8).Items(ui.Center).Draw(drawCellEdges)
						if skipped && mono {
							box.Background(muted.WithAlpha(muted.Alpha * 0.2))
						}
						box.Children(func() {
							label := ui.Text(text).FontSize(12).Color(color).Ellipsis().MaxWidth(width)
							if mono {
								label.Mono()
							} else {
								label.Weight(gfx.WeightMedium)
							}
							if skipped {
								label.Strike()
							}
						})
					}
					color := ink
					if skipped {
						color = mutedInk
					}
					cell(name, false, 140, color)
					for _, row := range d.file.Rows {
						if i >= len(row) {
							break
						}
						text, null := previewText(row[i])
						color := ink
						if null || skipped {
							color = mutedInk
						}
						cell(firstLine(text), true, 164, color)
					}
				})
			}
		})
	})
}

func drawCellEdges(d *ui.DrawContext) {
	r := d.Rect
	d.Canvas.Fill(gfx.Rect{X: r.X, Y: r.Y + r.Height - 1, Width: r.Width, Height: 1}, hairline)
	d.Canvas.Fill(gfx.Rect{X: r.X + r.Width - 1, Y: r.Y, Width: 1, Height: r.Height}, hairline)
}

// firstLine is a text on one line, as a page of the web shows it.
func firstLine(text string) string { return strings.Join(strings.Fields(text), " ") }

// importSample is SQL the review page shows on request: the statements for the first rows,
// or the one that creates the table.
type importSample struct {
	sql, failure string
	loading      bool
	asked        int
	selection    ui.TextSelectionState
}

func (d *tableImport) loadSample(w *workspace) {
	s := &d.sample
	s.asked++
	s.loading, s.failure = true, ""
	asked, request, create := s.asked, d.importRequest(w), d.create
	request.Sources = d.file.Columns
	for _, column := range d.columns {
		request.ColumnTypes = append(request.ColumnTypes, [2]string{column.Name, column.DataType})
	}
	w.background.run(func() func() {
		var sql string
		var rows struct {
			SQL    string `json:"sql"`
			Sample int    `json:"sampleRows"`
		}
		var err error
		if create {
			err = w.core.call("import.previewTable", request, &sql)
		} else if err = w.core.call("import.previewRows", request, &rows); err == nil {
			sql = fmt.Sprintf("-- Sample for the first %d rows. Generated values may differ during import. A clear-table statement appears as a comment.\n\n%s", rows.Sample, rows.SQL)
		}
		return func() {
			if s.asked != asked {
				return
			}
			s.loading, s.sql = false, sql
			if err != nil {
				s.failure = err.Error()
			}
		}
	})
}

func (d *tableImport) declareReview(w *workspace) {
	ui.Column().FillWidth().Gap(12).Children(func() {
		ui.Row().FillWidth().Gap(12).Children(func() {
			fact("Target table", d.place(w))
			fact("Source file", d.file.Name)
		})
		ui.Row().FillWidth().Gap(12).Children(func() {
			fact("Rows", d.rowCount())
			fact("Mapped", d.mappedCount())
		})
		before := d.truncate
		ui.Row().FillWidth().Gap(12).Children(func() {
			if !d.create {
				third("Import mode", func() {
					fitting("Import mode", &d.truncate, []bool{false, true}, func(truncate bool) string {
						if truncate {
							return tr("Truncate then import")
						}
						return tr("Append data")
					})
				})
			}
			third("Batch size", func() { countField("Batch size", &d.batch) })
			ui.Slot().Basis(0).Grow(1)
			if d.create {
				ui.Slot().Basis(0).Grow(1)
			}
		})
		if d.truncate != before {
			d.sample = importSample{asked: d.sample.asked + 1}
		}
		if d.truncate && !d.create {
			warningLine(tr("Existing rows in the target table will be removed before import starts."))
		}
		d.declareSample(w)
	})
}

func (d *tableImport) declareSample(w *workspace) {
	s := &d.sample
	label, copying := "Preview import SQL", "Copy SQL"
	if d.create {
		label = "Preview CREATE TABLE SQL"
	}
	ui.Row().Gap(8).Items(ui.Center).Children(func() {
		if enabled(workButton(label, outlineButton, &lucide.FileCode).Gap(4), !s.loading).Clicked() {
			ui.After(func() { d.loadSample(w) })
		}
		if s.sql == "" {
			return
		}
		if workButton(copying, quietButton, nil).Clicked() {
			_ = app.SetClipboardText(s.sql)
		}
		if !d.create && workButton("Open in a new query", quietButton, nil).Clicked() {
			ui.After(func() {
				w.openQuery("", d.at, s.sql)
				d.open = false
			})
		}
	})
	if s.sql != "" {
		sqlText(s.sql, &s.selection)
	}
	if s.failure != "" {
		ui.Wrap(s.failure).FontSize(12).LineHeight(16).Color(danger).FillWidth()
	}
}

// sqlText shows SQL that can be selected, in a frame that scrolls.
func sqlText(sql string, selection *ui.TextSelectionState) {
	ui.Scroll().Sideways().Scrollbars().FillWidth().MaxHeight(192).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
		ui.TextSelectionArea(selection).Pad(12).Children(func() {
			for i, line := range strings.Split(sql, "\n") {
				ui.KeyInt(i)
				ui.Text(line).FontSize(12).LineHeight(16).Height(16).Mono().Color(ink)
			}
		})
	})
}
