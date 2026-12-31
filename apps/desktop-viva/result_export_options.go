package main

import (
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// headerMode is what the header of a workbook says.
type headerMode uint8

const (
	nameHeader headerMode = iota
	commentHeader
	nameAndCommentHeader
	twoRowHeader
)

var headerModes = []string{
	"Use column names as headers", "Use column comments as headers", "Use column names and comments as headers",
	"Use column names and comments as two header rows",
}

// exportOptions is the dialog of the formats that have options.
type exportOptions struct {
	open bool
	job  exportJob

	loaded       bool // export the rows that are loaded, although there are more
	header       headerMode
	autoFilter   bool
	bigintAsText bool

	single  bool // one INSERT for each row
	columns []insertColumn
	chosen  []bool
}

func (o *exportOptions) ask(job exportJob) {
	*o = exportOptions{open: true, job: job}
	if job.format.id == "sql" {
		o.columns = job.insertable()
		o.chosen = slices.Repeat([]bool{true}, len(o.columns))
	}
}

// insertable are the columns INSERT statements can have: not those the table computes.
func (job exportJob) insertable() []insertColumn {
	r := job.result
	seen := map[string]int{}
	var columns []insertColumn
	for i, name := range r.result.Columns {
		column := insertColumn{Index: i, Name: name, Occurrence: seen[name]}
		seen[name]++
		table := r.grid.set.table
		if slices.Contains(job.columns, i) && !(i < len(table) && table[i] != nil && table[i].generated()) {
			columns = append(columns, column)
		}
	}
	return columns
}

// comments are the comments of the exported columns, and false without any.
func (job exportJob) comments() ([]string, bool) {
	comments, some := make([]string, len(job.columns)), false
	for i, column := range job.columns {
		if table := job.result.grid.set.table; column < len(table) && table[column] != nil {
			comments[i] = strings.TrimSpace(table[column].Comment)
		}
		some = some || comments[i] != ""
	}
	return comments, some
}

// headers are what the header of a workbook has in place of the names, or beside them.
func (job exportJob) headers(mode headerMode) []*string {
	comments, some := job.comments()
	if mode == nameHeader || !some {
		return nil
	}
	headers := make([]*string, len(comments))
	for i, comment := range comments {
		if comment == "" {
			continue
		}
		if mode == nameAndCommentHeader {
			comment = fmt.Sprintf("%s (%s)", job.result.result.Columns[job.columns[i]], comment)
		}
		headers[i] = &comment
	}
	return headers
}

// request is the options as the core takes them.
func (o *exportOptions) request() exportRequest {
	if o.job.format.id != "sql" {
		return exportRequest{
			Headers: o.job.headers(o.header), HeaderRows: o.header == twoRowHeader,
			AutoFilter: o.autoFilter, BigintAsText: o.bigintAsText,
		}
	}
	request := exportRequest{InsertMode: "batch", Selected: []insertColumn{}}
	if o.single {
		request.InsertMode = "single"
	}
	for i, column := range o.columns {
		if o.chosen[i] {
			request.Selected = append(request.Selected, column)
		}
	}
	return request
}

func (p *resultPane) declareExportOptions() {
	o := &p.exports.options
	if !o.open {
		return
	}
	sql := o.job.format.id == "sql"
	question := dialog{title: tr("Export Options"), width: 384}
	if o.job.again {
		question.width = 448
	}
	if sql {
		question = dialog{title: tr("SQL INSERT Export Mode"), width: 448}
	}
	ui.Key("export options")
	ui.Part("confirm")
	question.focus = ui.ID()
	confirmed, cancelled := false, false
	dismissed, closed := question.declare(func() {
		if sql {
			o.declareInsert()
		} else {
			o.declareWorkbook()
		}
	}, func() {
		ui.Spacer()
		cancelled = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		ready := !sql || slices.Contains(o.chosen, true)
		confirmed = enabled(textButton(tr("Confirm"), primaryButton, nil).Hit(question.focus, tr("Confirm")), ready).Clicked()
	})
	if confirmed {
		job := o.job
		if o.loaded {
			job.again = false
		}
		request := o.request()
		ui.After(func() { p.saveExport(job, request) })
	}
	if confirmed || cancelled || dismissed || closed {
		o.open = false
	}
}

func (o *exportOptions) declareWorkbook() {
	quiet := func(text string) { ui.Wrap(tr(text)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth() }
	ui.Column().FillWidth().Gap(20).PadY(8).Children(func() {
		if o.job.again {
			ui.Column().FillWidth().Gap(10).Children(func() {
				quiet("Choose the export scope:")
				rows := grouped(len(o.job.result.result.Rows))
				ui.Radio(&o.loaded, false, tr("All query results (re-executes SQL query)")).Justify(ui.Start)
				ui.Radio(&o.loaded, true, trf("Loaded %s rows only (no re-query)", rows)).Justify(ui.Start)
				hint := trf("Only %s rows are currently loaded in memory, so exporting all results re-executes the query on the database. To export all rows directly from memory, increase the page size or load all rows first.", rows)
				if o.loaded {
					hint = trf("Exports the %s rows already loaded in memory directly without re-running the query on the database.", rows)
				}
				ui.Wrap(hint).FontSize(12).LineHeight(19).Color(mutedInk).FillWidth()
			})
		}
		if _, some := o.job.comments(); some {
			ui.Column().FillWidth().Gap(12).Children(func() {
				quiet("Choose the header format for the exported Excel file:")
				for mode, label := range headerModes {
					ui.KeyInt(mode)
					ui.Radio(&o.header, headerMode(mode), tr(label)).Justify(ui.Start)
				}
				if o.header == twoRowHeader {
					ui.Wrap(tr("Row 1 keeps the column names, row 2 lists the comments, and data starts at row 3 — delete the comment row before re-importing to match the column names.")).
						FontSize(12).Color(mutedInk).FillWidth()
				}
			})
		}
		ui.Column().FillWidth().Gap(12).Children(func() {
			quiet("Choose whether the exported Excel file includes filters:")
			ui.Checkbox(&o.autoFilter, tr("Include filters")).Tooltip(tr("Adds filter dropdown buttons to the exported Excel header without changing the exported data."))
		})
		ui.Checkbox(&o.bigintAsText, tr("Export BIGINT as text"))
	})
}

func (o *exportOptions) declareInsert() {
	ui.Column().FillWidth().Gap(12).Children(func() {
		ui.Text(tr("Choose how rows are written to the SQL INSERT file:")).FontSize(14).Color(mutedInk)
		mode := func(single bool, label, about string) {
			ui.Column().FillWidth().Pad(12).Gap(6).Radius(6).Border(1, hairline).Children(func() {
				ui.Radio(&o.single, single, tr(label)).Justify(ui.Start)
				ui.Wrap(tr(about)).FontSize(12).LineHeight(18).Color(mutedInk).PadLeft(26).FillWidth()
			})
		}
		mode(false, "Batch append", "Combine multiple rows into each INSERT statement for smaller files and faster execution.")
		mode(true, "One row per statement", "Write one complete INSERT statement per row for easier individual execution and troubleshooting.")
		ui.Column().FillWidth().Pad(12).Gap(8).Radius(6).Border(1, hairline).Children(func() {
			ui.Row().FillWidth().Items(ui.Center).Children(func() {
				ui.Column().Basis(0).Grow(1).Gap(2).Children(func() {
					ui.Text(tr("Columns to export")).FontSize(14).Weight(gfx.WeightMedium)
					chosen := 0
					for _, on := range o.chosen {
						if on {
							chosen++
						}
					}
					ui.Text(trf("%d/%d columns selected", chosen, len(o.columns))).FontSize(12).Color(mutedInk)
				})
				all := func(label string, on bool) {
					if ui.Button(tr(label)).Ghost().Small().Clicked() {
						for i := range o.chosen {
							o.chosen[i] = on
						}
					}
				}
				all("Select all", true)
				all("Clear", false)
			})
			ui.Scroll().FillWidth().MaxHeight(190).Radius(6).Border(1, hairline).Children(func() {
				ui.Column().FillWidth().PadX(12).PadY(8).Gap(12).Children(func() {
					for i, column := range o.columns {
						ui.KeyInt(i)
						ui.Checkbox(&o.chosen[i], column.Name)
					}
				})
			})
		})
	})
}
