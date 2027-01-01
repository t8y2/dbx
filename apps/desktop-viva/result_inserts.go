package main

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
)

// insertsRequest asks for a file with all results of a run as INSERT statements.
type insertsRequest struct {
	target
	Path       string           `json:"path"`
	InsertMode string           `json:"insertMode"`
	Results    []insertedResult `json:"results"`
}

// insertedResult is a result with the table its rows go to. Without rows the statement runs
// again for all of them.
type insertedResult struct {
	target
	Label    string           `json:"label"`
	SQL      string           `json:"sql"`
	Rows     [][]value        `json:"rows"`
	Width    int              `json:"width"`
	Columns  []insertedColumn `json:"columns"`
	Into     string           `json:"intoSchema"`
	Table    string           `json:"table"`
	Database string           `json:"inDatabase,omitempty"`

	known    bool   // the table is the one the rows are of
	database string // that the table is in
}

type insertedColumn struct {
	At   int    `json:"at"`
	Name string `json:"name"`
	Kind string `json:"kind"`
}

// namesDatabases are the databases where a statement can name a table of another database.
var namesDatabases = []string{"mysql", "clickhouse", "doris", "starrocks", "goldendb", "sqlserver"}

// askInserts begins the export of all results to one file.
func (p *resultPane) askInserts() {
	for i, result := range p.results {
		if result.Error != "" {
			p.failInserts(trf("Cannot generate SQL INSERT for %s. Check that the query succeeded and each column has a unique name.", p.resultLabel(i)))
			return
		}
	}
	p.exports.options = exportOptions{open: true, all: true, job: exportJob{label: "query-results", format: exportFormat{id: "sql", extension: "sql", kind: "SQL"}, scope: allResults}}
}

func (p *resultPane) failInserts(why string) {
	p.tab.workspace.toaster.Show(trf("Export failed: %s", why), "", ui.ToastError)
}

// exportInserts asks for the file and writes it. The table of a result that was not on screen
// yet is looked up first.
func (p *resultPane) exportInserts(job exportJob, mode string) {
	places := p.tabular()
	results := make([]*statementResult, len(places))
	for i, place := range places {
		results[i] = p.results[place]
	}
	w := p.tab.workspace
	path, ok := w.askForFile(app.SaveFileOptions{
		SuggestedName: job.fileName(time.Now()), DefaultExtension: "sql", Filters: []app.FileFilter{{Name: "SQL", Pattern: "*.sql"}},
	})
	if !ok || p.busy() || len(results) == 0 {
		return
	}
	sources := make([]resultSource, len(results))
	var missing []int
	for i, result := range results {
		if result.source != nil {
			sources[i] = *result.source
		} else {
			missing = append(missing, i)
		}
	}
	p.load(func() func() {
		var err error
		for _, i := range missing {
			if err == nil {
				sources[i], err = w.core.describe(results[i].at, results[i].SQL)
			}
		}
		return func() {
			if err != nil {
				p.failInserts(err.Error())
				return
			}
			if now := p.tabular(); !slices.Equal(now, places) || slices.ContainsFunc(places, func(i int) bool { return !slices.Contains(results, p.results[i]) }) {
				p.failInserts(tr("The results or connection changed. Start the export again."))
				return
			}
			request := insertsRequest{target: results[0].at, Path: path, InsertMode: mode}
			again := false
			for i, result := range results {
				one, err := p.inserted(places[i], result, sources[i])
				if err != nil {
					p.failInserts(err.Error())
					return
				}
				again = again || one.Rows == nil
				request.Results = append(request.Results, one)
			}
			if label := nameDatabases(request.Results, p.tab.databaseType()); label != "" {
				p.failInserts(trf("Cannot identify the target table and database for %s in one SQL file. Export the results separately.", label))
				return
			}
			p.follow("export.inserts", request, path, again)
		}
	})
}

// inserted is what is written for a result: to the table it is of, or to a name of its own
// when it is of none, so that nothing goes to a table it was not read from.
func (p *resultPane) inserted(place int, result *statementResult, source resultSource) (insertedResult, error) {
	set := &resultSet{result: result.result}
	set.describe(source)
	one := insertedResult{
		target: result.at, Label: p.resultLabel(place), SQL: result.SQL, Width: len(result.result.Columns),
		Table: fmt.Sprintf("query_result_%d", place+1), database: result.at.Database,
	}
	one.known = set.source != nil && len(set.table) > 0 && !slices.Contains(set.table, nil)
	if one.known {
		one.Table, one.Into = set.source.Name, set.source.Schema
		if set.source.Database != "" {
			one.database = set.source.Database
		}
		if kind := p.tab.databaseType(); one.Into != "" && kind != "sqlserver" && slices.Contains(namesDatabases, kind) {
			one.database, one.Into = one.Into, "" // what stands before the name of a table there
		}
	}
	if result.whole() {
		one.Rows = result.exportRows(allResults, numbersTo(one.Width))
	} else if result.Writes {
		return one, errors.New(trf("Could not export all rows of “%s”. Load all rows and try again.", one.Label))
	}
	seen := map[string]bool{}
	for i, name := range result.result.Columns {
		if one.known {
			if name = set.table[i].Name; set.table[i].generated() {
				continue
			}
		}
		kind := ""
		if i < len(result.result.ColumnTypes) {
			kind = result.result.ColumnTypes[i]
		}
		if name == "" || seen[name] {
			one.Columns = nil
			break
		}
		seen[name] = true
		one.Columns = append(one.Columns, insertedColumn{i, name, kind})
	}
	if len(one.Columns) == 0 {
		return one, errors.New(trf("Cannot generate SQL INSERT for %s. Check that the query succeeded and each column has a unique name.", one.Label))
	}
	return one, nil
}

// nameDatabases has the statements name the database of their tables when those are not all
// in the one the statements ran in. It returns the label of a result where that cannot be.
func nameDatabases(results []insertedResult, databaseType string) string {
	databases, other := map[string]bool{}, false
	for _, one := range results {
		if one.known {
			databases[one.database] = true
			other = other || one.database != one.target.Database
		}
	}
	if len(databases) < 2 && !other {
		return ""
	}
	for i := range results {
		one := &results[i]
		if !one.known {
			continue
		}
		if one.database == "" || !slices.Contains(namesDatabases, databaseType) || databaseType == "sqlserver" && strings.TrimSpace(one.Into) == "" {
			return one.Label
		}
		one.Database = one.database
	}
	return ""
}
