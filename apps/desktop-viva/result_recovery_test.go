package main

import (
	"errors"
	"slices"
	"testing"
)

func TestAScriptGoesOnAfterAnError(t *testing.T) {
	w := testWorkspace()
	w.core = (&recordedCore{}).session(t)
	tab := &queryTab{workspace: w}
	p := &tab.results
	p.init(tab)
	script := "select 1;\nselec 2;\nselect 3"
	run := func(sql, failure string, ran bool) statementRun {
		r := statementRun{SQL: sql, Error: failure, ran: ran}
		if failure != "" {
			r.failure = errors.New(failure)
		}
		return r
	}
	p.show(target{}, script, queryPageReply{Statements: []statementRun{
		run("select 1", "", true), run("selec 2", "syntax", true), run("select 3", "", false),
	}})
	if failed, left := p.recovery(); failed != 1 || left != 1 {
		t.Fatalf("the failed statement is %d and %d are left", failed, left)
	}
	if got := statementStarts(script, 0, p.results); !slices.Equal(got, []int{0, 10, 19}) {
		t.Errorf("the statements start at %v", got)
	}
	first := p.results[0]
	failure := &locatedError{message: "still", character: 1}
	p.resumed(1, 10, "", queryPageReply{Statements: []statementRun{
		{SQL: "selec 2", Error: "still", failure: failure}, run("select 3", "", false),
	}})
	if len(p.results) != 3 || p.results[0] != first || p.shown != 1 || p.view != runSummary || failure.character != 11 {
		t.Errorf("after a retry: %d results, shown %d, the error at %d", len(p.results), p.shown, failure.character)
	}
	p.stopped = true
	if _, left := p.recovery(); left != 0 {
		t.Error("a stopped script is still offered")
	}
}

func TestTheDelimiterThatHolds(t *testing.T) {
	sql := "DELIMITER //\ncreate procedure p() begin end//\ndelimiter ;\nselect 1;"
	for at, want := range map[int]string{0: "", 20: "DELIMITER //\n", len(sql): "delimiter ;\n"} {
		if got := delimiterBefore(sql, at); got != want {
			t.Errorf("at %d: %q", at, got)
		}
	}
}

// A failed statement counts the row that holds its message, as in the web client.
func TestTheSummaryOfAFailedStatement(t *testing.T) {
	refused := &statementResult{statementRun: statementRun{Error: "no such column", ErrorStage: "execute"}}
	if want := "Database returned an SQL error (stage: execute).\n\nno such column"; refused.summaryError() != want || refused.rowCount() != 1 {
		t.Errorf("%d rows, %q", refused.rowCount(), refused.summaryError())
	}
	lost := &statementResult{statementRun: statementRun{Error: "connection lost"}}
	if lost.summaryError() != "connection lost" {
		t.Errorf("%q", lost.summaryError())
	}
}
