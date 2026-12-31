package main

import (
	"slices"
	"testing"
)

func TestTransferRunTellsWhatWasWritten(t *testing.T) {
	total := 100
	run := transferRun{task: &backgroundTask{state: taskRunning}, job: transferJob{Request: transferRequest{Tables: []string{"a", "b"}}}}
	run.hear(transferProgress{Table: "a", TotalTables: 2, Rows: 5, Status: "tableDone"})
	run.hear(transferProgress{Table: "b", TableIndex: 1, TotalTables: 2, Rows: 50, TotalRows: &total, Status: "running"})
	if run.task.share != 0.75 || len(run.log) != 2 {
		t.Errorf("a share of %v and %d lines", run.task.share, len(run.log))
	}
	if run.written() != "" {
		t.Error("it is not over yet")
	}
	run.task.state = taskCancelled
	if want := "1 of 2 tables were transferred completely. b may have some of its rows or none."; run.written() != want {
		t.Errorf("cancelled: %q", run.written())
	}
	run.hear(transferProgress{Table: "b", TableIndex: 1, TotalTables: 2, Status: "error", Error: "no\nDBX_SQL_ERROR_POSITION:7"})
	run.task.state = taskFailed
	if want := "1 of 2 tables were transferred completely."; run.written() != want || run.failures[0].text != "no" {
		t.Errorf("failed: %q, %v", run.written(), run.failures)
	}
}

func TestTransferPlan(t *testing.T) {
	operations := []structureOperation{
		{Kind: "createTable", Source: "a", Target: "A"}, {Kind: "createTable", Source: "b", Target: "b"}, {Kind: "createSequence", Object: "s"},
		{Kind: "bindSequence", Object: "s", Target: "A"}, {Kind: "skipExistingTable", Target: "c"},
	}
	if got, want := planCounts(operations), []string{"Created: 2 tables · 1 sequence", "Skipped: 1 table"}; !slices.Equal(got, want) {
		t.Errorf("planCounts = %q, want %q", got, want)
	}
	if got := operations[0].String(); got != "CREATE table a → A" {
		t.Errorf("operation: %q", got)
	}
}

func TestTransferJobLeavesOutWhatCannotMove(t *testing.T) {
	d := dataTransfer{
		content: structureAndData, strategy: rebuildTables, newNames: map[string]string{"a": "z", "b": "y"}, filters: map[string]string{"a": "id > 1"},
		to: placeFields{at: target{ConnectionID: "2", Database: "d"}}, abilities: transferAbilities{Kinds: []objectKind{tableKind}},
		kinds: []*movedKind{{kind: tableKind, names: []string{"a", "b"}, picked: []bool{true, false}}, {kind: viewKind, names: []string{"v"}, picked: []bool{true}}},
	}
	request := d.job().Request
	if len(request.Objects) != 0 || !slices.Equal(request.Tables, []string{"a"}) || len(request.TableNames) != 1 || request.Filters["a"] == "" {
		t.Errorf("request: %+v", request)
	}
	if request.Mode != keepAndAdd || !request.Rebuild || request.TargetSchema != "d" {
		t.Errorf("mode %s, rebuild %v, schema %s", request.Mode, request.Rebuild, request.TargetSchema)
	}
}
