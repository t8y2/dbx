package main

import (
	"fmt"
	"strings"
	"testing"
)

func TestRunsKeepTheirResults(t *testing.T) {
	core := &recordedCore{replies: map[string]string{
		"query.run": peopleReply, "query.describe": peopleSource, "editor.statements": "[]",
	}}
	w := testWorkspace()
	w.core = core.session(t)
	tab := w.openQuery("", target{ConnectionID: "a", Database: "shop"}, "")
	pane, k := &tab.results, &tab.results.keeper
	run := func(table string) {
		t.Helper()
		core.replies["query.run"] = strings.ReplaceAll(peopleReply, "from people", "from "+table)
		tab.execute("select * from " + table)
		w.settle()
	}
	expect := func(what, want string) {
		t.Helper()
		got := ""
		for _, run := range k.runs {
			mark := ""
			if run.pinned {
				mark += "*"
			}
			if run == k.front {
				mark += ">"
			}
			got += fmt.Sprintf("%s%d:%s ", mark, run.number, run.title(pane.output(run)))
		}
		if strings.TrimSpace(got) != want {
			t.Fatalf("%s: the runs are %q, want %q", what, got, want)
		}
	}
	run("one")
	expect("without keeping", "")
	k.on = true
	pane.keepRun(false)
	run("two")
	expect("keeping", "1:one >2:two")

	// What was changed in a run waits there, and a new run asks nothing.
	pane.current().grid.set.commit(area(0, 1, 0, 1), "Anna")
	run("three")
	expect("a third run", "1:one 2:two >3:three")
	if pane.dialog.open || pane.pending() != 0 || tab.draftedRows() != 1 || tab.clearResults() {
		t.Fatalf("%d changes are left, dialog %v", tab.draftedRows(), pane.dialog.open)
	}

	k.on = false
	pane.press(k.runs[0])
	expect("a press pins", "*>1:one 2:two 3:three")
	run("four")
	if !pane.dialog.open || k.front.number != 2 {
		t.Fatal("the run that is replaced has changes, and nobody was asked")
	}
	expect("the question", "*1:one >2:two 3:three")
	pane.dialog.proceed()
	w.settle()
	expect("a run beside a pinned one", "*1:one >2:four 3:three")

	pane.closeRuns(k.runs[2:])
	expect("closing one behind", "*1:one >2:four")
	k.front.pinned = true
	run("five")
	expect("when all are pinned", "*1:one *2:four >3:five")
	tab.run(tab.at, "select * from five", true)
	w.settle()
	expect("a refresh", "*1:one *2:four >3:five")

	pane.closeRuns(k.runs[2:])
	expect("closing the last", "*1:one *>2:four")
	if pane.current().title(0) != "four" {
		t.Fatalf("the pane shows %q", pane.current().title(0))
	}
	pane.press(k.front)
	expect("a second press", "*1:one >2:four")
	pane.closeRuns([]*keptRun{k.runs[0], k.runs[1]})
	if tab.output || len(k.runs) != 0 {
		t.Fatal("results are left")
	}
}
