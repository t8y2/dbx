package main

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"
)

func fanOutWorkspace(t *testing.T) (*workspace, *recordedCore) {
	t.Helper()
	core := &recordedCore{replies: map[string]string{
		"tree.databases": `[{"name":"shop"},{"name":"archive"}]`, "tree.schemas": `[{"name":"public"},{"name":"old"}]`,
		"editor.questions": `{}`, "query.run": peopleReply, "query.describe": peopleSource, "editor.statements": "[]",
	}}
	w := testWorkspace()
	w.core = core.session(t)
	w.connections = []connection{
		{ID: "a", Name: "Main", DatabaseType: "postgres"}, {ID: "b", Name: "Branch", DatabaseType: "postgres"}, {ID: "m", Name: "My", DatabaseType: "mysql"},
	}
	saved := prefs
	t.Cleanup(func() { prefs = saved })
	return w, core
}

func TestTargetsAreChosenTogether(t *testing.T) {
	w, _ := fanOutWorkspace(t)
	f := &w.fanOut
	w.showFanOut(w.openQuery("", target{ConnectionID: "a", Database: "shop", Schema: "public"}, ""), "select 1")
	w.settle()
	if !f.fine() || len(f.usable(w)) != 2 || f.changed() {
		t.Fatalf("the place of the tab: %v %v, %d connections", f.chosen, f.checked, len(f.usable(w)))
	}
	f.toggle(w, target{ConnectionID: "b"}) // reads its databases and their schemas first
	w.settle()
	if len(f.chosen) != 5 || !f.fine() || !f.changed() {
		t.Fatalf("a whole connection: %v %v", f.chosen, f.checked)
	}
	f.toggle(w, target{ConnectionID: "b", Database: "shop"})
	w.settle()
	f.search.SetText("old")
	f.toggle(w, target{ConnectionID: "b"}) // only what the search finds
	w.settle()
	if want := []target{{"a", "shop", "public"}, {"b", "archive", "public"}, {"b", "archive", "old"}, {"b", "shop", "old"}}; !slices.Equal(f.chosen, want) {
		t.Fatalf("with a search: %v", f.chosen)
	}
	f.choose(w, []target{{"a", "gone", ""}, {"m", "shop", ""}, {"x", "shop", ""}, {"a", "shop", "nope"}})
	w.settle()
	if f.wrong() != 4 || f.fine() {
		t.Fatalf("targets that are not there: %v", f.checked)
	}
}

func TestTargetGroupsAreKept(t *testing.T) {
	w, _ := fanOutWorkspace(t)
	prefs.TargetGroups = ""
	f, now := &w.fanOut, time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	w.showFanOut(w.openQuery("", target{ConnectionID: "a", Database: "shop", Schema: "public"}, ""), "select 1")
	w.settle()
	f.askName(savesAs, nil)
	if problem := f.saveGroup(w, "Shops", now); problem != "" || f.changed() {
		t.Fatal(problem, f.changed())
	}
	f.toggle(w, target{ConnectionID: "b", Database: "shop"})
	w.settle()
	group := targetGroupOf(f.groups.current)
	f.askName(savesCopy, group)
	if f.saveGroup(w, "shops", now) == "" {
		t.Fatal("two groups have the same name")
	}
	f.saveGroup(w, "All", now.Add(time.Second))
	if groups := savedTargetGroups(); len(groups) != 2 || groups[0].Name != "All" || len(groups[0].Targets) != 3 || len(groups[1].Targets) != 1 {
		t.Fatalf("%+v", groups)
	}
	f.touched = false
	f.take(w, group.ID)
	w.settle()
	if len(f.chosen) != 1 || f.groups.leaving != nil {
		t.Fatal("the other group is not chosen", f.chosen)
	}
	f.drop(w, f.chosen[0])
	left := false
	if f.leave(func() { left = true }); left || f.groups.leaving == nil {
		t.Fatal("a changed choice was left without a question")
	}
	f.groups.subject = group.ID
	f.deleteGroup(w)
	if len(savedTargetGroups()) != 1 || f.groups.current != "" {
		t.Fatal("the group is still there")
	}
}

func TestSQLRunsOnSeveralDatabases(t *testing.T) {
	w, core := fanOutWorkspace(t)
	f := &w.fanOut
	tab := w.openQuery("", target{ConnectionID: "a", Database: "shop", Schema: "public"}, "")
	w.showFanOut(tab, "select * from people")
	f.toggle(w, target{ConnectionID: "b", Database: "shop"})
	w.settle()
	f.execute(w)
	w.settle()
	b := f.batch
	if b == nil || b.running() || b.count(fanSuccess) != 3 || b.task.state != taskDone {
		t.Fatalf("%+v", b)
	}
	if runs := tab.results.keeper.runs; len(runs) != 3 || runs[1].name != "Branch / shop / public" {
		t.Fatalf("%d runs are kept", len(runs))
	}
	rows := len(b.items[0].result().Rows)
	if m := b.merge(); m.sources != 3 || len(m.rows) != 3*rows || m.rows[rows][0].text != "Branch / shop / public" {
		t.Fatalf("%+v", m)
	}

	// Dangerous SQL needs the code, and what is refused for one target is left out there.
	w.showFanOut(tab, "delete from people")
	f.toggle(w, target{ConnectionID: "b", Database: "shop"})
	w.settle()
	core.replies["editor.questions"] = `{"dangerous":true,"production":true}`
	f.execute(w)
	w.settle()
	if !f.question.open || f.batch != nil || f.question.matches() {
		t.Fatal("nobody was asked")
	}
	f.question.typed.SetText(" " + strings.ToLower(f.question.code))
	if !f.question.matches() {
		t.Fatal("the code is not taken")
	}
	f.question = fanQuestion{}
	f.start(w)
	gate := &w.changes.gate
	w.settle()
	gate.shown = noQuestion
	gate.cancelled()
	for range 2 {
		w.settle()
		if gate.shown != productionQuestion {
			t.Fatalf("question %d", gate.shown)
		}
		gate.agree()
	}
	w.settle()
	if b = f.batch; b.items[0].state != fanSkipped || b.count(fanSuccess) != 2 {
		t.Fatalf("%v %v %v", b.items[0].state, b.items[1].state, b.items[2].state)
	}
}

func TestMergedResultsAlignTheirColumns(t *testing.T) {
	item := func(label, columns, rows string) *fanItem {
		item := &fanItem{label: label, state: fanSuccess}
		if err := json.Unmarshal([]byte(`{"columns":`+columns+`,"rows":`+rows+`}`), &item.reply.result); err != nil {
			t.Fatal(err)
		}
		return item
	}
	b := &fanBatch{items: []*fanItem{
		item("one", `["id","n","n",""]`, `[[1,2,"a",null],[9007199254740993,"0.10","b",null]]`),
		item("two", `["n","extra"]`, `[[3,true]]`), item("none", `[]`, `[]`), {label: "failed", state: fanFailed},
	}}
	m := b.merge()
	if got := strings.Join(m.columns, ","); got != "Source,id,n,n,column_4,extra" || m.sources != 2 {
		t.Fatal(got, m.sources)
	}
	if last := m.rows[2]; last[0].text != "two" || last[1].kind != nullValue || last[2].text != "3" || last[3].kind != nullValue || last[5].kind == nullValue {
		t.Fatalf("%+v", last)
	}
	if want := []string{"", "9007199254740994", "5.1", "", "", ""}; !slices.Equal(m.sums, want) || m.counts[2] != 3 {
		t.Fatalf("%q %v", m.sums, m.counts)
	}
}
