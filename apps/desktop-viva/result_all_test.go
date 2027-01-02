package main

import (
	"slices"
	"testing"
)

// A number in the search is that of a result; other text is looked for in what names it.
func TestTheResultsThatAreSearchedFor(t *testing.T) {
	result := func(sql string) *statementResult { return &statementResult{statementRun: statementRun{SQL: sql}} }
	p := &resultPane{}
	p.results = []*statementResult{result("SELECT 1"), result("SELECT * FROM journey.realms"), result("SELECT 11")}
	for query, want := range map[string][]int{"": {0, 1, 2}, " 2 ": {1}, "1": {0}, "REALMS": {1}, "result 3": {2}, "select 1": {0, 2}, "no": nil} {
		if found := p.found([]int{0, 1, 2}, query); !slices.Equal(found, want) {
			t.Errorf("%q finds %v, want %v", query, found, want)
		}
	}
}
