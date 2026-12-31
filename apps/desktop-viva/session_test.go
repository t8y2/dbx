package main

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// nextRun is a workspace that finds the session the last one left in dir.
func nextRun(t *testing.T, dir string) *workspace {
	t.Helper()
	w := testWorkspace()
	w.restoreSession(dir)
	return w
}

// addTestTable is openTable without the reading.
func (w *workspace) addTestTable(name string, structure bool) *queryTab {
	tab := w.newTab(name, target{ConnectionID: "a", Database: "shop"}, "")
	tab.showTable(objectRequest{target: tab.at, Name: name, Kind: tableKind})
	if structure {
		tab.table.changeStructure()
	}
	w.insertTab(len(w.tabs), tab)
	return tab
}

func endRun(t *testing.T, w *workspace) {
	t.Helper()
	if err := w.endSession(); err != nil {
		t.Fatal(err)
	}
}

func keptFiles(t *testing.T, dir string) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(dir, "viva-session-damaged-*"))
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func TestSessionComesBack(t *testing.T) {
	dir := t.TempDir()
	w := nextRun(t, dir)
	w.openTabs("a", "", "")
	w.addTestTable("users", false)
	tabs := slices.Clone(w.tabs)
	w.queryTabs()[0].editor.setText("select 1;\nselect 'é'")
	w.queryTabs()[0].editor.selectBytes(3, 7)
	w.queryTabs()[1].at.Schema = "sales"
	w.queryTabs()[3].table.where.set("id > 3")
	w.moveTab(tabs[3], tabs[0], false)
	w.activate(tabs[0])
	w.connections[0].Host = "secret-host"
	endRun(t, w)

	if data, err := os.ReadFile(filepath.Join(dir, "viva-session.json")); err != nil || strings.Contains(string(data), "secret-host") {
		t.Fatalf("the file has more of a connection than its ID: %s, %v", data, err)
	}
	w = nextRun(t, dir)
	w.expectTabs(t, "a", "users", "a", "Orders 1", "Orders 2")
	restored := w.queryTabs()
	a, users := restored[1], restored[0]
	if selected := a.editor.selection(); a.editor.text() != "select 1;\nselect 'é'" || !a.changed() || selected.Start != 3 || selected.End != 7 {
		t.Errorf("a has %q, %v selected", a.editor.text(), selected)
	}
	if restored[2].at != (target{"a", "shop", "sales"}) || restored[2].changed() {
		t.Errorf("the tab without SQL came back on %v", restored[2].at)
	}
	if users.kind() != dataKind || users.busy || !users.table.waiting || users.table.where.text() != "id > 3" {
		t.Error("the table is read before it is asked for, or not with its condition")
	}
	w.panes.layout.TabSort = sortByCreation
	w.expectTabs(t, "a", "a", "Orders 1", "Orders 2", "users")
	if len(keptFiles(t, dir)) > 0 {
		t.Error("a good file is taken for a damaged one")
	}
	w.openTabs("") // under an ID of its own
	endRun(t, w)
	nextRun(t, dir).expectTabs(t, "Orders 3", "users", "a", "Orders 1", "Orders 2", "Orders 3")
}

func TestDamagedSessionIsKept(t *testing.T) {
	good := `{"version":1,"tabs":[{"mode":"query","id":1,"connectionId":"a","sql":"select 1"}`
	for name, file := range map[string]string{
		"cut off": good, "not JSON": "\x00\x00", "empty": "", "a later version": `{"version":2,"tabs":[]}`,
		"a wrong type":                   `{"version":1,"tabs":{}}`,
		"a kind of tab it does not know": good + `,{"mode":"hologram","id":2,"connectionId":"a","sql":"text"}]}`,
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "viva-session.json"), []byte(file), 0o600); err != nil {
				t.Fatal(err)
			}
			w := nextRun(t, dir)
			w.openTabs("new")
			endRun(t, w)
			kept := keptFiles(t, dir)
			if len(kept) != 1 {
				t.Fatalf("%d files are kept", len(kept))
			}
			if data, err := os.ReadFile(kept[0]); err != nil || string(data) != file {
				t.Fatalf("kept %q, %v", data, err)
			}
			w = nextRun(t, dir)
			if !slices.ContainsFunc(w.tabs, func(tab tabPage) bool { return fullTitle(tab) == "new" }) {
				t.Error("the run after the damage did not save its tabs")
			}
		})
	}
}

func TestUnsavedSQLClosedWithoutAQuestionCanBeReopenedInTheNextRun(t *testing.T) {
	defer func(p preferences) { prefs = p }(prefs)
	prefs.ConfirmClose = false
	dir := t.TempDir()
	w := nextRun(t, dir)
	w.openTabs("a", "b")
	w.queryTabs()[0].editor.setText("select 1")
	w.closeTab(0)
	endRun(t, w)
	w = nextRun(t, dir)
	w.expectTabs(t, "b", "b")
	w.reopenClosedTab()
	w.expectTabs(t, "a", "a", "b")
	if tab := w.queryTabs()[0]; tab.editor.text() != "select 1" || !tab.changed() {
		t.Fatalf("reopened with %q", tab.editor.text())
	}
}

func TestRestoredTabFollowsWhatItWasOpenedFrom(t *testing.T) {
	w := testWorkspace()
	for _, test := range []struct {
		typed, source string
		found         bool
		text          string
		changed       bool
	}{
		{"old", "new", true, "new", false},
		{"mine", "new", true, "mine", true},
		{"old", "", false, "old", true},
	} {
		tab := w.newTab("", target{}, test.typed)
		tab.saved = "old"
		tab.refresh(test.source, test.found)
		if tab.editor.text() != test.text || tab.changed() != test.changed {
			t.Errorf("%v: %q, changed %v", test, tab.editor.text(), tab.changed())
		}
	}
}

// The sessions of the first version had the statement of a table in an editor.
func TestTablesOfAnEarlierSession(t *testing.T) {
	const table = `{"mode":"data","id":%d,"title":"users","connectionId":"a","database":"shop","schema":"app","sql":"select * from users"%s}`
	object := `,"object":{"name":"users","kind":"VIEW","schema":"app"}`
	file := `{"version":1,"tabs":[` + fmt.Sprintf(table, 1, object) + "," + fmt.Sprintf(table, 2, object+`,"originalSql":"select"`) + "," + fmt.Sprintf(table, 3, "") + `],"activeTabId":1}`
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "viva-session.json"), []byte(file), 0o600); err != nil {
		t.Fatal(err)
	}
	w := nextRun(t, dir)
	tabs := w.queryTabs()
	if len(tabs) != 3 || len(keptFiles(t, dir)) != 0 {
		t.Fatalf("%d tabs, %v", len(tabs), keptFiles(t, dir))
	}
	if page := tabs[0].table; page == nil || !page.waiting || page.object.Name != "users" || page.object.Kind != viewKind || page.object.Schema != "app" {
		t.Errorf("the table is %+v", page)
	}
	for _, tab := range tabs[1:] {
		if tab.kind() != queryKind || tab.editor.text() != "select * from users" {
			t.Errorf("a %s with %q in place of the SQL", tab.kind(), tab.editor.text())
		}
	}
}

func TestTextOfAnUnknownKindIsShown(t *testing.T) {
	dir := t.TempDir()
	file := `{"version":1,"tabs":[{"mode":"hologram","id":2,"connectionId":"a","sql":"text"}],"closedQueryDrafts":[{"mode":"hologram","sql":"more"}]}`
	if err := os.WriteFile(filepath.Join(dir, "viva-session.json"), []byte(file), 0o600); err != nil {
		t.Fatal(err)
	}
	w := nextRun(t, dir)
	if tabs := w.queryTabs(); len(tabs) != 1 || tabs[0].editor.text() != "text" || !tabs[0].changed() || len(keptFiles(t, dir)) != 1 {
		t.Errorf("%d tabs", len(tabs))
	}
}

// changedStructure is a tab with a column that was renamed and not applied.
func (w *workspace) changedStructure() *queryTab {
	tab := w.addTestTable("users", true)
	s := tab.table.structure
	s.take(&structureInfo{Comment: "old", Columns: []*columnDraft{{ID: "1", Name: "id", DataType: "varchar(5)"}}})
	s.columns[0].Name, s.comment = "key", "new"
	s.plan = changePlan{Statements: []string{"alter"}}
	return tab
}

func TestStructureDraftsComeBack(t *testing.T) {
	dir := t.TempDir()
	w := nextRun(t, dir)
	w.duplicateTab(w.changedStructure())
	endRun(t, w)
	w = nextRun(t, dir)
	for _, tab := range w.queryTabs() {
		s := tab.table.structure
		if tab.table.waiting || !tab.changed() || s.columns[0].Name != "key" || s.columns[0].length != "5" || s.comment != "new" || s.was.Comment != "old" {
			t.Errorf("came back as %+v", s)
		}
		if s.ready() {
			t.Error("statements of the last run can be applied")
		}
	}
	if len(w.tabs) != 2 {
		t.Errorf("%d tabs", len(w.tabs))
	}
}

func TestQuittingAsksForWhatIsNotKept(t *testing.T) {
	w := nextRun(t, t.TempDir())
	w.openTabs("a")
	w.queryTabs()[0].editor.setText("select 1")
	quits := 0
	quit := func() { w.requestQuit(func() { quits++ }) }
	if quit(); quits != 1 {
		t.Fatal("SQL that the session keeps is asked about")
	}
	tab := w.changedStructure()
	w.activate(w.tabs[0])
	if quit(); quits != 1 || w.page() != tab || len(w.unsavedClosing()) != 1 {
		t.Fatal("changes of a table are not asked about")
	}
	if w.discardClosing(tab); quits != 2 || len(w.tabs) != 2 {
		t.Fatalf("quit %d times with %d tabs left", quits, len(w.tabs))
	}
	if tab.changed() {
		t.Error("changes that were discarded come back in the next run")
	}
	w.sessionFile.path = filepath.Join(t.TempDir(), "missing", "session.json")
	if quit(); quits != 2 {
		t.Error("SQL is lost without a question when the session cannot be written")
	}
}

func TestRestoringOnlySomeTabs(t *testing.T) {
	defer func(p preferences) { prefs = p }(prefs)
	dir := t.TempDir()
	w := nextRun(t, dir)
	tabs := w.openTabs("pinned", "plain", "typed")
	w.pinTab(tabs[0], true)
	w.queryTabs()[2].editor.setText("select 1")
	endRun(t, w) // without a question, as a crash ends it
	for mode, want := range map[string][]string{restorePinned: {"typed", "pinned"}, restoreNone: {"typed"}} {
		prefs.RestoreTabs = mode
		nextRun(t, dir).expectTabs(t, "typed", want...)
	}
	prefs.RestoreTabs = restoreNone
	w = nextRun(t, dir)
	quits := 0
	w.requestQuit(func() { quits++ })
	if quits != 0 {
		t.Fatal("SQL that will not come back is not asked about")
	}
	w.discardClosing(w.tabs[0])
	endRun(t, w)
	if w = nextRun(t, dir); quits != 1 || len(w.tabs) != 0 {
		t.Errorf("quit %d times, %d tabs came back after they were discarded", quits, len(w.tabs))
	}
}
