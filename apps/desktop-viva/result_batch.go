package main

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
)

// label is the name of the result at a place in one line, for a comment.
func (p *resultPane) resultLabel(place int) string {
	return strings.Join(strings.Fields(p.results[place].title(place)), " ")
}

func (p *resultPane) copyQueries(page *ui.Page, places []int) {
	var queries []string
	for _, i := range places {
		sql := strings.TrimSuffix(strings.TrimSpace(p.results[i].SQL), ";")
		queries = append(queries, fmt.Sprintf("-- %s\n%s;", p.resultLabel(i), sql))
	}
	p.results[places[0]].grid.put(page, strings.Join(queries, "\n\n"), nil)
}

// clipboardText is the most SQL that is put on the clipboard at once.
const clipboardText = 32 << 20

// copyInserts copies INSERT statements for the loaded rows of results. Each has to be of one
// table, which is looked up if the result was not on screen yet.
func (p *resultPane) copyInserts(page *ui.Page, places []int) {
	if p.busy() {
		return
	}
	core := p.tab.workspace.core
	sources := make([]*resultSource, len(places))
	results := make([]*statementResult, len(places))
	for i, place := range places {
		results[i] = p.results[place]
		sources[i] = results[i].source
	}
	p.load(func() func() {
		var err error
		for i, result := range results {
			if sources[i] == nil && result.hasRows() && err == nil {
				var source resultSource
				source, err = core.describe(result.at, result.SQL)
				sources[i] = &source
			}
		}
		return func() {
			var sections []string
			size := 0
			for i, result := range results {
				if err != nil {
					break
				}
				text, rows := "", len(result.result.Rows)
				if rows == 0 && result.hasRows() {
					continue
				}
				if result.hasRows() && sources[i] != nil && sources[i].Table != nil {
					// A grid of its own, so that the drafts and the filters of the one on screen
					// have no part in it.
					grid := resultGrid{databaseType: result.grid.databaseType, pane: p}
					grid.show(result.result)
					grid.describe(*sources[i])
					var output extracted
					format := copyFormat{id: "sql-inserts", keys: "include"}
					output, err = core.extract(grid.extraction(numbersTo(rows), numbersTo(len(result.result.Columns)), format))
					text = strings.TrimSpace(output.Text)
				}
				if text == "" && err == nil {
					err = fmt.Errorf("%s: no safe single-table INSERT mapping, or full cell values are unavailable. Nothing was copied.", p.resultLabel(places[i]))
				}
				size += len(text)
				sections = append(sections, fmt.Sprintf("-- %s\n%s", p.resultLabel(places[i]), text))
			}
			switch {
			case err != nil:
			case len(sections) == 0:
				err = errors.New("No selected result can be copied as SQL.")
			case size > clipboardText:
				err = errors.New("The generated SQL is too large for the clipboard. Export it to a file instead.")
			}
			results[0].grid.put(page, strings.Join(sections, "\n\n"), err)
		}
	})
}

// exportSheets writes the loaded rows of results to a workbook, each to a sheet.
func (p *resultPane) exportSheets(places []int) {
	type sheet struct {
		Name        string    `json:"name"`
		Columns     []string  `json:"columns"`
		ColumnTypes []string  `json:"columnTypes"`
		Rows        [][]value `json:"rows"`
	}
	var sheets []sheet
	for _, i := range places {
		if result := p.results[i]; result.hasRows() {
			one := sheet{Name: p.resultLabel(i), Columns: result.result.Columns, ColumnTypes: result.result.ColumnTypes, Rows: result.result.Rows}
			if one.Rows == nil {
				one.Rows = [][]value{}
			}
			sheets = append(sheets, one)
		}
	}
	if len(sheets) == 0 {
		p.say(tr("Select a result set to export."))
		return
	}
	job := exportJob{label: fullTitle(p.tab), format: exportFormat{extension: "xlsx"}, scope: allResults}
	path, err := app.SaveFile(app.SaveFileOptions{SuggestedName: job.fileName(time.Now()), DefaultExtension: "xlsx"})
	if errors.Is(err, app.ErrCanceled) {
		return
	}
	w := p.tab.workspace
	w.background.run(func() func() {
		if err == nil {
			err = w.core.call("export.sheets", struct {
				Path   string  `json:"path"`
				Sheets []sheet `json:"sheets"`
			}{path, sheets}, new(any))
		}
		return func() {
			if err != nil {
				w.toaster.Show(trf("Export failed: %s", err.Error()), "", ui.ToastError)
				return
			}
			w.toaster.Show(tr("Exported"), filepath.Base(path), ui.ToastSuccess)
		}
	})
}
