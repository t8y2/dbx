package main

import (
	"encoding/json"
	"slices"
	"testing"
	"time"
)

func TestExportsTakeWhatIsShownOrWhatWasRead(t *testing.T) {
	set := people(t)
	r := &statementResult{statementRun: statementRun{SQL: "select * from people", ExecutedSQL: "select * from people limit 3", result: set.result}}
	r.grid.set = *set
	r.grid.set.commit(area(0, 1, 0, 1), "Anna")
	r.grid.set.addRow() // nothing is in it, so it is not exported
	names := func(scope exportScope) string {
		data, _ := json.Marshal(r.exportRows(scope, []int{1}))
		return string(data)
	}
	if got := names(currentPage); got != `[["Anna"],["bob"],["cat"]]` {
		t.Errorf("the page is %s", got)
	}
	if got := names(allResults); got != `[["ann"],["bob"],["cat"]]` {
		t.Errorf("all results are %s", got)
	}

	job := exportJob{result: r, format: exportFormats[6], scope: currentPage, label: "public.people", columns: []int{0, 1, 2, 3}}
	columns := job.insertable()
	if len(columns) != 3 || columns[2].Name != "age" {
		t.Errorf("INSERT can have %v", columns)
	}
	request := job.request("people.sql", exportRequest{Selected: columns[1:]})
	if !slices.Equal(request.Columns, []string{"name", "age"}) || len(request.Rows) != 3 || request.Table != "people" {
		t.Errorf("the page is written as %+v", request)
	}
	job.again, job.scope = true, allResults
	if request = job.request("people.sql", exportRequest{Selected: columns[1:]}); request.Rows != nil || len(request.Selected) != 2 || len(request.Columns) != 4 {
		t.Errorf("all results are written as %+v", request)
	}
}

func TestExportFileNames(t *testing.T) {
	now := time.Date(2026, 12, 31, 21, 57, 12, 0, time.UTC)
	job := exportJob{format: exportFormats[4], scope: currentPage, label: "lab.kinds"}
	if name := job.fileName(now); name != "lab.kinds_page_261231215712.md" {
		t.Error(name)
	}
	job.scope, job.label = allResults, `..a/b:c`
	if name := job.fileName(now); name != "a_b_c_261231215712.md" {
		t.Error(name)
	}
}
