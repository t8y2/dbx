package main

import (
	"math"
	"slices"
	"testing"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"
)

func TestThePlanIsLaidOutFromItsRoot(t *testing.T) {
	scan := func(name, cost, rows string) *planNode {
		return &planNode{Title: name, Type: "Seq Scan", Cost: cost, Rows: rows}
	}
	join := &planNode{Title: "Hash Join", Type: "Hash Join", Cost: "1.00..100", Rows: "10", Details: []string{"Join: Inner", "Actual Rows: 40"}, Children: []*planNode{scan("a", "0..60", "1,500"), scan("b", "0..30", "")}}
	l := layPlan([]*planNode{join})
	if len(l.places) != 3 || len(l.edges) != 2 {
		t.Fatalf("%d nodes, %d lines", len(l.places), len(l.edges))
	}
	if y := l.nodes[0].Bounds.Y; y != (l.nodes[1].Bounds.Y+l.nodes[2].Bounds.Y)/2 || l.nodes[1].Bounds.X <= l.nodes[0].Bounds.X {
		t.Errorf("the nodes are at %+v", l.nodes)
	}
	if shares := []string{sharePercent(l.places[0].share), sharePercent(l.places[1].share)}; !slices.Equal(shares, []string{"10.0%", "60.0%"}) || l.hottest() != 1 {
		t.Errorf("the shares are %v, and %d is the hottest", shares, l.hottest())
	}
	if l.places[0].off() != "×4.0" || l.places[1].off() != "" || l.edges[0].Label != "1.5K" || l.edges[1].Label != "—" {
		t.Errorf("rows are off by %q, and the lines say %q and %q", l.places[0].off(), l.edges[0].Label, l.edges[1].Label)
	}
	if free := layPlan([]*planNode{{Type: "ALL"}}); sharePercent(free.places[0].share) != "" {
		t.Error("a node has a share of no cost")
	}
}

func TestTheNameOfAnOperationTellsItsKind(t *testing.T) {
	for name, kind := range map[string]planKind{
		"Seq Scan": tableScan, "ALL": tableScan, "ref": indexScan, "Bitmap Heap Scan": indexScan, "Merge Join": joinWork, "Merge": changeWork,
		"SORT AGGREGATE": groupWork, "Sort": sortWork, "Hash": storeWork, "Gather Merge": exchangeWork, "Limit": resultWork, "Function": otherWork, "Clustered Index Scan": tableScan,
	} {
		if found := planKindOf(name); found != kind {
			t.Errorf("%s is %d, want %d", name, found, kind)
		}
	}
}

func TestPlanNumbersAreReadAndShortened(t *testing.T) {
	for text, want := range map[string]float64{"0.29..1830.12": 1830.12, "1,234": 1234, "96M": 96e6, "148 (0)": 148, "1e3": 1000} {
		if found := readPlanNumber(text); found != want {
			t.Errorf("%q is %v, want %v", text, found, want)
		}
	}
	if !math.IsNaN(readPlanNumber("-")) {
		t.Error("a dash is a number")
	}
	for rows, want := range map[float64]string{0: "0", 999: "999", 1200: "1.2K", 999950: "1M", 3e6: "3M"} {
		if short := shortRows(rows); short != want {
			t.Errorf("%v is %s, want %s", rows, short, want)
		}
	}
}

func TestEveryViewOfAPlanIsDrawn(t *testing.T) {
	w := testWorkspace()
	tab := w.openQuery("", target{ConnectionID: "a"}, "")
	plan := &tab.results.plan
	tab.results.view = explainPlan
	plan.database = "postgres"
	plan.take(planReply{Raw: "{\n  \"a\": 1\n}", JSON: true, Table: &queryResult{Columns: []string{"id", "type"}, Rows: [][]value{{{}, {}}, {{}, {}}}}, Nodes: []*planNode{
		{Title: "Join", Type: "Hash Join", Cost: "0..2", Rows: "4", Details: []string{"Join: Inner", "Actual Rows: 9"}, Children: []*planNode{{Title: "a", Type: "Seq Scan"}, {Title: "b", Type: "Odd"}}},
	}})
	page := ui.NewPage(ui.PageConfig{Theme: &controls, View: func() { tab.results.declare(tab) }})
	driver, err := app.NewDriver(desktop.Configure(page, app.Config{Width: 900, Height: 500}), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer driver.Close()
	for _, view := range []planView{planCanvas, planTree, planSummary, planRaw, planTable} {
		plan.view = view
		for range 2 {
			if err := driver.Paint(); err != nil {
				t.Fatalf("%s: %v", view, err)
			}
		}
	}
}

func TestAPlanThatIsOnlyTextIsDrawn(t *testing.T) {
	w := testWorkspace()
	tab := w.openQuery("", target{ConnectionID: "a"}, "")
	tab.results.view = explainPlan
	plan := &tab.results.plan
	plan.database = "duckdb"
	plan.take(planReply{Raw: "PROJECTION"})
	page := ui.NewPage(ui.PageConfig{Theme: &controls, View: func() { tab.results.declare(tab) }})
	driver, err := app.NewDriver(desktop.Configure(page, app.Config{Width: 900, Height: 500}), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer driver.Close()
	for _, view := range []planView{planCanvas, planTree, planSummary, planRaw} {
		plan.view = view
		if err := driver.Paint(); err != nil {
			t.Fatalf("%v: %v", view, err)
		}
	}
}

func TestAPlanThatRunsTheStatementIsAskedAbout(t *testing.T) {
	core := &recordedCore{replies: map[string]string{
		"explain.sql": `{"sql":"EXPLAIN (ANALYZE) SELECT nextval('s')"}`, "editor.questions": `{"dangerous":true}`,
		"explain.run": `{"raw":"[]","json":true,"nodes":[{"title":"Result","nodeType":"Result"}]}`,
	}}
	w := testWorkspace()
	w.core = core.session(t)
	tab := w.openQuery("", target{ConnectionID: "a"}, "")
	ran := func() int {
		count := 0
		for _, call := range core.calls {
			if call.method == "explain.run" {
				count++
			}
		}
		return count
	}
	tab.explain(tab.at, "select nextval('s')", false)
	w.settle()
	if ran() != 1 || tab.results.view != explainPlan || tab.results.plan.view != planCanvas || tab.busy {
		t.Fatalf("the plan was read %d times and shows %q", ran(), tab.results.plan.view)
	}
	tab.explain(tab.at, "select nextval('s')", true)
	w.settle()
	if ran() != 1 || tab.editor.safety.shown != dangerQuestion {
		t.Error("a measured plan was read without asking")
	}
	tab.editor.safety.agree()
	w.settle()
	if ran() != 2 || !tab.results.plan.measured {
		t.Error("the plan was not read after the answer")
	}
	core.replies["explain.sql"] = `{"reason":"unsafe"}`
	tab.explain(tab.at, "delete from t", true)
	w.settle()
	if ran() != 2 {
		t.Error("a plan the core refuses was read")
	}
}
