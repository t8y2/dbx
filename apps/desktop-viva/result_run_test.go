package main

import (
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"testing"
	"unsafe"
)

// recordedCore answers each method with a fixed result and keeps what it was asked.
type recordedCore struct {
	replies map[string]string
	mutex   sync.Mutex // the calls come from several goroutines
	calls   []recordedCall
}

type recordedCall struct {
	method string
	at     target
}

func (f *recordedCore) session(t *testing.T) *coreSession {
	return &coreSession{
		callMethod: func(_ uintptr, method, params string, size *uintptr) unsafe.Pointer {
			var at target
			if err := json.Unmarshal([]byte(params), &at); err != nil {
				t.Error(err)
			}
			f.mutex.Lock()
			if method != "query.leave" { // which comes whenever a tab moves on
				f.calls = append(f.calls, recordedCall{method, at})
			}
			f.mutex.Unlock()
			reply := []byte(`{"result":` + f.replies[method] + `}`)
			*size = uintptr(len(reply))
			return unsafe.Pointer(&reply[0])
		},
		freeReply: func(unsafe.Pointer) {},
	}
}

// settle waits for the work in the background, and for the work that follows from it.
func (w *workspace) settle() {
	for {
		w.background.pending.Wait()
		if len(w.background.finished) == 0 {
			return
		}
		w.background.apply()
	}
}

const peopleReply = `{"statements":[{"sql":"select * from people","executedSql":"select * from people limit 100","countSql":"select count(*)",
	"query":{"columns":["id","name"],"column_types":["int4","text"],"rows":[[1,"Ann"],[2,"Bo"]]}}]}`

const peopleSource = `{"editability":{"editable":true,"analysis":{"selectStar":true}},"indexes":[],
	"table":{"database":"shop","schema":"public","tableName":"people","primaryKeys":["id"],
	"columns":[{"name":"id","data_type":"int4","is_primary_key":true},{"name":"name","data_type":"text"}]}}`

func TestAResultKeepsTheDatabaseItCameFrom(t *testing.T) {
	core := &recordedCore{replies: map[string]string{
		"query.run": peopleReply, "query.describe": peopleSource, "query.count": "2", "editor.statements": "[]",
		"grid.preview": `{"statements":["UPDATE"]}`, "grid.save": `{"statements":["UPDATE"],"affectedRows":1}`,
	}}
	w := testWorkspace()
	w.core = core.session(t)
	w.open = []string{"a"}
	shop := target{ConnectionID: "a", Database: "shop", Schema: "public"}
	tab := w.openQuery("", shop, "select * from people")
	tab.execute("select * from people")
	w.settle()
	pane := &tab.results
	if !pane.current().grid.set.editable {
		t.Fatal("the result cannot be edited")
	}

	tab.retarget(target{ConnectionID: "b", Database: "archive"})
	pane.preview.open = true
	pane.current().grid.set.commit(area(0, 1, 0, 1), "Anna")
	pane.refreshPreview()
	pane.count(nil)
	saved := false
	tab.saveDrafts(func(ok bool) { saved = ok })
	w.settle()
	if !saved || tab.draftedRows() != 0 {
		t.Errorf("saved is %v with %d rows left", saved, tab.draftedRows())
	}
	pane.refresh()
	w.settle()
	for _, method := range []string{"grid.preview", "grid.save", "query.count"} {
		if !slices.ContainsFunc(core.calls, func(call recordedCall) bool { return call.method == method }) {
			t.Errorf("%s was not called", method)
		}
	}
	for _, call := range core.calls {
		if call.at != shop {
			t.Errorf("%s went to %+v", call.method, call.at)
		}
	}
}

func TestRefreshRunsTheWholeScriptAgain(t *testing.T) {
	people := peopleReply[len(`{"statements":[`) : len(peopleReply)-2]
	core := &recordedCore{replies: map[string]string{
		"query.run": `{"statements":[` + people + "," + people + `]}`, "query.describe": peopleSource,
		"editor.questions": `{"dangerous":true}`,
	}}
	w := testWorkspace()
	w.core = core.session(t)
	w.open = []string{"a"}
	shop := target{ConnectionID: "a", Database: "shop"}
	tab := w.openQuery("", shop, "")
	tab.execute("select * from people; select * from people")
	w.settle()
	tab.results.open(1)
	w.settle()
	tab.retarget(target{ConnectionID: "a", Database: "archive"})
	core.calls = nil
	tab.results.refresh()
	w.settle()
	gate := &tab.editor.safety
	if len(core.calls) != 1 || core.calls[0] != (recordedCall{"editor.questions", shop}) || gate.shown != dangerQuestion {
		t.Fatalf("refresh called %v and asks %d, want it to ask first", core.calls, gate.shown)
	}
	core.calls = nil
	gate.agree()
	w.settle()
	if len(core.calls) != 2 || core.calls[0] != (recordedCall{"query.run", shop}) {
		t.Errorf("refresh called %v", core.calls)
	}
	if tab.results.shown != 1 || !tab.results.current().grid.set.editable {
		t.Error("the second result is not shown, or cannot be edited")
	}
}

func TestAStatementThatWritesRunsAgainOnlyWhenAsked(t *testing.T) {
	writes := strings.Replace(strings.Replace(peopleReply, `"countSql"`, `"writes":true,"unused"`, 1), `"rows"`, `"truncated":true,"rows"`, 1)
	core := &recordedCore{replies: map[string]string{
		"query.run": writes, "query.describe": peopleSource, "editor.questions": `{"dangerous":true}`,
	}}
	w := testWorkspace()
	w.core = core.session(t)
	const sql = "delete from people returning *"
	tab := w.openQuery("", target{ConnectionID: "a", Database: "shop"}, sql)
	tab.execute(sql)
	w.settle()
	pane := &tab.results
	result := pane.current()
	result.counted = false // as with more rows than fit in a page
	if result.grid.set.editable || slices.Contains(result.grid.scopes(), allResults) || pane.newExport(exportFormats[0], allResults).again {
		t.Error("a save or an export would run the statement again")
	}
	core.calls = nil
	pane.sort(&columnSort{column: 1})
	pane.sort(nil)
	pane.goTo(2)
	pane.goToLast()
	pane.resize(2)
	pane.count(nil)
	pane.loadAll()
	pane.save()
	pane.rollback()
	w.settle()
	if len(core.calls) != 0 {
		t.Errorf("reading its result called %v", core.calls)
	}
	asked := func(what string, times int) {
		t.Helper()
		w.settle()
		// The sidebar may ask which connections are open meanwhile.
		core.calls = slices.DeleteFunc(core.calls, func(call recordedCall) bool { return call.method == "connections.open" })
		if len(core.calls) != times || times > 0 && core.calls[0].method != "editor.questions" {
			t.Errorf("%s called %v", what, core.calls)
		}
		core.calls = nil
	}
	pane.refresh()
	asked("a refresh", 1)
	if gate := &tab.editor.safety; gate.shown != dangerQuestion {
		t.Errorf("a refresh shows question %d", gate.shown)
	}
	w.duplicateTab(tab)
	asked("a duplicate", 0)
	w.closeTabs([]tabPage{tab})
	w.reopenClosedTab()
	asked("opening the tab again", 0)
}

func TestAFailedSaveKeepsTheDrafts(t *testing.T) {
	core := &recordedCore{replies: map[string]string{
		"query.run": peopleReply, "query.describe": peopleSource, "grid.save": `null,"error":"duplicate key"`,
	}}
	w := testWorkspace()
	w.core = core.session(t)
	tab := w.openQuery("", target{ConnectionID: "a", Database: "shop"}, "select * from people")
	tab.saved = tab.editor.text()
	tab.execute("select * from people")
	w.settle()
	tab.results.current().grid.set.commit(area(0, 1, 0, 1), "Anna")
	w.closeTabs(w.tabs)
	w.saveClosing(tab)
	w.settle()
	if tab.draftedRows() != 1 || len(w.tabs) != 1 || tab.results.problem.message != "duplicate key" {
		t.Errorf("%d rows left, %d tabs, problem %q", tab.draftedRows(), len(w.tabs), tab.results.problem.message)
	}
	core.replies["grid.save"] = `{"statements":["UPDATE"],"affectedRows":1}`
	w.closeTabs(w.tabs)
	w.saveClosing(tab)
	w.settle()
	if len(w.tabs) != 0 {
		t.Error("the tab is still open after its changes were saved")
	}
}

func TestEachStatementHasItsOwnResult(t *testing.T) {
	core := &recordedCore{replies: map[string]string{"query.describe": `{"editability":{},"indexes":[]}`, "query.run": `{"statements":[
		{"sql":"select 1 as a","executedSql":"select 1 as a limit 100","query":{"columns":["a"],"rows":[[1]]}},
		{"sql":"select nope","executedSql":"select nope","query":{"columns":["Error"],"rows":[["no column"]]},"error":"no column\nDBX_SQL_ERROR_POSITION:22"},
		{"sql":"select 2","executedSql":"select 2","query":null}]}`}}
	w := testWorkspace()
	w.core = core.session(t)
	sql := "select 1 as a;select nope;select 2"
	tab := w.openQuery("", target{ConnectionID: "a", Database: "shop"}, sql)
	tab.editor.tab, tab.editor.dialect = tab, dialectFor("postgres")
	tab.editor.outcome = outcome{script: sql, sql: sql, at: -1}
	tab.execute(sql)
	w.settle()
	pane := &tab.results
	if len(pane.results) != 3 || pane.shown != 1 || pane.current().Error != "no column" {
		t.Fatalf("%d results, number %d is shown with the error %q", len(pane.results), pane.shown, pane.current().Error)
	}
	if !pane.results[0].hasRows() || pane.results[2].ran {
		t.Error("the statement before the error has no rows, or the one after it ran")
	}
	if tab.editor.outcome.at != 21 {
		t.Errorf("the error is marked at %d", tab.editor.outcome.at)
	}
}

func TestTheErrorIsFoundInTheScript(t *testing.T) {
	editor := &sqlEditor{}
	editor.setText("select 1;\nselect é, nope")
	at := strings.Index(editor.text(), "nope")
	editor.outcome = outcome{script: editor.text(), result: failed, at: at}
	pane := &resultPane{tab: &queryTab{}}
	pane.tab.editor = *editor
	editor = &pane.tab.editor
	found, line, column, ok := pane.errorPlace(-1)
	if found != at || line != 2 || column != 11 || !ok {
		t.Errorf("the error is at %d, line %d, column %d, %v", found, line, column, ok)
	}
	if editor.goToError(found); editor.caret() != at {
		t.Errorf("the caret went to %d", editor.caret())
	}
	editor.setText("select 2")
	if _, _, _, ok := pane.errorPlace(-1); ok {
		t.Error("a script that has changed still has the place of the error")
	}
}
