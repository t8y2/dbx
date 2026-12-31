package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestOnlySessionsThatRunSomethingAreShown(t *testing.T) {
	running := serverSession{State: "active", Query: "SELECT 1", Seconds: 7, Wait: "Lock:tuple"}
	idle, hidden, own := running, running, running
	idle.State, hidden.Query, own.Own = "idle", "<insufficient privilege>", true
	for i, test := range []struct {
		with    activeSessions
		session serverSession
		shown   bool
	}{
		{activeSessions{}, idle, true}, {activeSessions{on: true}, running, true}, {activeSessions{on: true}, idle, false}, {activeSessions{on: true}, hidden, false}, {activeSessions{on: true}, own, false},
		{activeSessions{on: true, seconds: "7"}, running, true}, {activeSessions{on: true, seconds: "8"}, running, false}, {activeSessions{on: true, locks: true}, running, true},
		{activeSessions{on: true, locks: true}, serverSession{State: "active", Query: "x", Wait: "LWLock:a"}, false},
	} {
		if test.with.shows(&test.session) != test.shown {
			t.Errorf("%d: %+v", i, test)
		}
	}
}

func TestAReportHasTheFailedRows(t *testing.T) {
	run := &importRun{task: &backgroundTask{state: taskCancelled}, progress: importProgress{Rows: 5, Failed: 2, Truncated: true, Failures: []importFailure{{Row: 3, Error: "no"}}}}
	data, err := run.report()
	var report struct {
		Status    string
		Imported  int  `json:"rowsImported"`
		Failed    int  `json:"rowsFailed"`
		Truncated bool `json:"failuresTruncated"`
		Failures  []importFailure
	}
	if err != nil || json.Unmarshal(data, &report) != nil || report.Status != "cancelled" || report.Imported != 5 || report.Failed != 2 || !report.Truncated || len(report.Failures) != 1 {
		t.Fatal(string(data), err)
	}
}

func TestInsertStatementsCanNameAnotherTable(t *testing.T) {
	source := insertTarget{"my schema", "a.b"}
	for target, valid := range map[insertTarget]bool{source: true, {"", "a.b"}: true, {"public", "people"}: true, {"public", "peo.ple"}: false, {`"x"`, "a.b"}: false, {"", ""}: false, {"", "人"}: true} {
		if target.valid(source) != valid {
			t.Errorf("%+v is not %v", target, valid)
		}
	}
}

func TestAWindowTitleIsOneLine(t *testing.T) {
	if got := windowTitle(" a\nb‮c "); got != "a b c" {
		t.Errorf("%q", got)
	}
	if got := windowTitle(strings.Repeat("宽", 200)); len([]rune(got)) != 96 {
		t.Error(len(got))
	}
}
