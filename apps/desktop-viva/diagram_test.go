package main

import (
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/vivaui/viva/gfx"
)

const shopDiagram = `{"loaded":3,"total":3,"diagram":{"skipped":0,"snapshot":{
	"tables":[
		{"schema":"shop","name":"orders","note":null,"columns":[{"name":"id","data_type":"int","is_primary_key":true},{"name":"buyer_id","data_type":"int"},{"name":"product_id","data_type":"int"}],
			"indexes":[],"foreignKeys":[{"name":"fk","column":"buyer_id","ref_table":"buyers","ref_column":"id"}]},
		{"schema":"shop","name":"buyers","note":"who pays","columns":[{"name":"id","data_type":"int","is_primary_key":true}],"indexes":[],"foreignKeys":[]},
		{"schema":"shop","name":"products","note":null,"columns":[{"name":"id","data_type":"bigint","is_primary_key":true}],"indexes":[],"foreignKeys":[]}],
	"relationships":[{"name":"fk","from":{"schema":"shop","table":"orders","column":"buyer_id"},"to":{"schema":"shop","table":"buyers","column":"id"},"cardinality":"MANY_TO_ONE"}]},
	"suggested":[
		{"from":{"schema":"shop","table":"orders","column":"buyer_id"},"to":{"schema":"shop","table":"buyers","column":"id"},"exact":false},
		{"from":{"schema":"shop","table":"orders","column":"product_id"},"to":{"schema":"shop","table":"products","column":"id"},"exact":false}]}}`

// shopDiagramOf is a workspace whose diagram shows three tables.
func shopDiagramOf(t *testing.T) (*workspace, *schemaDiagram) {
	t.Helper()
	w := &workspace{diagrams: &arrangementFile{path: filepath.Join(t.TempDir(), "diagrams.json"), all: map[string]arrangement{}}}
	t.Cleanup(w.background.pending.Wait)
	var update diagramUpdate
	if err := json.Unmarshal([]byte(shopDiagram), &update); err != nil {
		t.Fatal(err)
	}
	d := &w.diagram
	d.unfolded = map[string]bool{}
	d.arrangement = d.arrangement.clone()
	d.take(w, update)
	return w, d
}

func (d *schemaDiagram) summary() string {
	var said []string
	for _, r := range d.relations {
		said = append(said, r.From+"."+r.FromColumn+" "+oneOrMany(r.FromOne)+oneOrMany(r.ToOne)+" "+r.To+" "+r.kindName())
	}
	return strings.Join(said, "; ")
}

func TestADiagramShowsKeysThenWhatTheUserAndNamesSay(t *testing.T) {
	w, d := shopDiagramOf(t)
	if got := d.summary(); got != "orders.buyer_id N1 buyers Foreign key; orders.product_id N1 products Inferred · medium" {
		t.Fatal(got)
	}
	if !d.edges[1].Dashed || d.edges[0].Dashed || d.matches != 2 {
		t.Fatalf("%+v, %d matches", d.edges, d.matches)
	}
	suggested := d.relations[1]
	suggested.FromOne = true
	if problem := d.setRelation(w, suggested.ends(), suggested); problem != "" || d.relations[1].kind != modeledRelation || !d.relations[1].FromOne {
		t.Fatal(problem, d.summary())
	}
	if d.setRelation(w, "", suggested) == "" {
		t.Fatal("the same relation was added twice")
	}
	d.removeRelation(w, suggested.ends())
	if len(d.relations) != 1 {
		t.Fatal("a removed relation is suggested again:", d.summary())
	}
	d.step(w, &d.undo, &d.redo)
	d.step(w, &d.undo, &d.redo)
	if d.relations[1].kind != suggestedRelation || len(d.undo) != 0 || len(d.redo) != 2 {
		t.Fatal("after undoing both:", d.summary())
	}
}

func TestLayersHideTheirTables(t *testing.T) {
	w, d := shopDiagramOf(t)
	d.change(w, func() { d.Layers = []diagramLayer{{Name: "Goods", Tables: []string{"products"}}} })
	d.layOut()
	frame, ok := d.frame(0)
	at := d.Places["products"]
	if !ok || frame.X != at.X-layerPad || frame.Y != at.Y-layerPad-layerHead {
		t.Fatal(frame, at)
	}
	for _, other := range []string{"orders", "buyers"} {
		if p := d.Places[other]; p.X >= frame.X && p.X < frame.X+frame.Width && p.Y >= frame.Y && p.Y < frame.Y+frame.Height {
			t.Errorf("%s is in the frame of another layer", other)
		}
	}
	d.change(w, func() { d.Layers[0].Hidden = true })
	if len(d.nodes) != 2 || len(d.edges) != 1 {
		t.Fatalf("%d tables and %d relations are shown", len(d.nodes), len(d.edges))
	}
	if d.undo[len(d.undo)-1].Layers[0].Hidden {
		t.Fatal("the step of Undo changed too")
	}
}

func TestADiagramIsNarrowedByASearchAndByTheTableItIsFor(t *testing.T) {
	_, d := shopDiagramOf(t)
	shown := func() []string {
		d.arrange()
		var ids []string
		for _, i := range d.shown {
			ids = append(ids, d.tables[i].id)
		}
		return ids
	}
	d.search.SetText("BIGINT")
	if got := shown(); !slices.Equal(got, []string{"products"}) {
		t.Fatal(got)
	}
	d.search.SetText("")
	d.focus = []string{"buyers"}
	if got := shown(); !slices.Equal(got, []string{"orders", "buyers"}) {
		t.Fatal(got)
	}
	d.unfocused = true
	if got := shown(); len(got) != 3 {
		t.Fatal(got)
	}
}

func TestTablesThatAreNewGoBelowTheOthers(t *testing.T) {
	_, d := shopDiagramOf(t)
	d.Places = map[string]gfx.Point{"orders": {X: 500, Y: 700}}
	d.placeNew()
	if d.Places["orders"] != (gfx.Point{X: 500, Y: 700}) || d.Places["buyers"].Y <= 700 || d.Places["buyers"] == d.Places["products"] {
		t.Fatal(d.Places)
	}
}

func TestDiagramsAreWritten(t *testing.T) {
	_, d := shopDiagramOf(t)
	for _, want := range []string{"%% buyers: who pays", "    int id PK\n", `  orders }o--|| buyers : "buyer_id -> id"`} {
		if text := d.mermaid(); !strings.Contains(text, want) {
			t.Errorf("%q is not in %s", want, text)
		}
	}
	if svg := d.svg(); strings.Count(svg, "<path d=\"M") < 2 || !strings.Contains(svg, "stroke-dasharray") || !strings.HasSuffix(svg, "</svg>") {
		t.Error(svg)
	}
	if request := d.dbmlRequest(); len(request.Tables) != 3 || *request.Relations[0].From.Schema != "shop" || request.Relations[0].FromOne {
		t.Errorf("%+v", request.Relations)
	}
}
