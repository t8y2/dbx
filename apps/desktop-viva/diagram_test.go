package main

import (
	"encoding/json"
	"image"
	"image/color"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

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
	d.change(w, func() { d.Layers[0].Tables, d.Layers[0].Locked = []string{"products", "buyers"}, true })
	d.Places["products"], d.Places["buyers"] = gfx.Point{X: 400, Y: 900}, gfx.Point{X: 1000, Y: 1000}
	d.arrange()
	d.layOut()
	if a, b := d.Places["products"], d.Places["buyers"]; b.X-a.X != 600 || b.Y-a.Y != 100 || a.Y > 800 {
		t.Fatal("the tables of a locked layer moved apart, or it stayed far away:", a, b)
	}
	frame, _ = d.frame(0)
	d.moveLayer(0, gfx.Point{X: frame.X + 30, Y: frame.Y + 10})
	if moved, _ := d.frame(0); moved.X != frame.X+30 || moved.Y != frame.Y+10 || moved.Width != frame.Width {
		t.Fatal(frame, moved)
	}
	d.moving = false
	d.change(w, func() { d.Layers[0].Tables, d.Layers[0].Hidden = []string{"products"}, true })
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

func TestAPictureHasTheShapesInPlace(t *testing.T) {
	s := &pictureSheet{picture: image.NewRGBA(image.Rect(0, 0, 80, 80)), scale: 2}
	s.box(gfx.Rect{Width: 40, Height: 40}, 0, sheetWhite, gfx.Color{})
	s.box(gfx.Rect{X: 5, Y: 5, Width: 20, Height: 20}, 6, sheetBlue, gfx.Color{})
	s.line([]gfx.Point{{X: 30, Y: 5}, {X: 30, Y: 30}, {X: 5, Y: 30}}, 2, sheetInk, false, "")
	s.line([]gfx.Point{{X: 2, Y: 36}, {X: 38, Y: 36}}, 2, sheetInk, true, "")
	at := func(x, y int) color.RGBA { return s.picture.RGBAAt(x, y) }
	white, blue, black := rgba(sheetWhite), rgba(sheetBlue), rgba(sheetInk)
	for _, c := range []struct {
		what string
		got  color.RGBA
		want color.RGBA
	}{
		{"the middle of the box", at(30, 30), blue}, {"its cut corner", at(10, 10), white}, {"beside it", at(8, 30), white},
		{"down the line", at(60, 40), black}, {"its corner", at(61, 61), black}, {"its end", at(12, 60), black}, {"after its end", at(6, 60), white},
		{"a dash", at(6, 72), black}, {"a gap", at(18, 72), white},
	} {
		if c.got != c.want {
			t.Errorf("%s is %v, want %v", c.what, c.got, c.want)
		}
	}
}

func TestReadingADiagramAgainKeepsNothingOfTheOldOne(t *testing.T) {
	w, d := shopDiagramOf(t)
	d.view.Choose(2)
	d.read(w) // without a connection there is nothing to read
	if len(d.nodes) != 0 || d.selected() {
		t.Fatalf("%d tables are shown, one is chosen: %v", len(d.nodes), d.selected())
	}
	d.view.ChooseEdge(0)
	d.arrange()
	if d.selected() {
		t.Fatal("a relation is chosen that is not there")
	}
}

func TestADoubleClickOpensTheRowsOfATable(t *testing.T) {
	w, d := shopDiagramOf(t)
	w.core = (&recordedCore{}).session(t) // which knows nothing about the table
	d.open, d.place.at, d.place.shown = true, target{ConnectionID: "m", Database: "shop"}, target{ConnectionID: "m", Database: "shop"}
	canvas := &gfx.Canvas{}
	driver := openWindow(t, w, canvas)
	for range 3 { // the diagram fits itself into the window
		if err := driver.Advance(200 * time.Millisecond); err != nil {
			t.Fatal(err)
		}
	}
	for _, hit := range canvas.Hits() {
		if hit.Label == "orders" && hit.Bounds.Height > 40 {
			if err := driver.DoubleClick(hit.Bounds.X+30, hit.Bounds.Y+10); err != nil {
				t.Fatal(err)
			}
			if err := driver.Paint(); err != nil {
				t.Fatal(err)
			}
			w.settle()
			if d.open || len(w.tabs) != 1 || w.tabs[0].(*queryTab).table.object.Name != "orders" {
				t.Fatalf("the diagram is open: %v, %d tabs are", d.open, len(w.tabs))
			}
			return
		}
	}
	t.Fatal("the table is not shown")
}

// Its server does not answer, so that reading it again and editing a table fail as well.
func TestRandomPressesOnADiagram(t *testing.T) {
	library := os.Getenv("DBX_VIVA_LIBRARY")
	if library == "" {
		t.Skip("DBX_VIVA_LIBRARY names no library")
	}
	before := []bool{onMac, ownTitlebar}
	defer func() { onMac, ownTitlebar = before[0], before[1] }()
	defer applyTheme(false)
	defer func(p preferences) { prefs = p }(prefs)
	given := json.RawMessage(`{"id": "m", "name": "Shop", "db_type": "mysql", "host": "127.0.0.1", "port": 1, "username": "", "password": ""}`)
	for seed := range uint64(60) {
		alive := pressAtRandom(t, library, seed, []json.RawMessage{given}, func(w *workspace) {
			w.connections = []connection{{ID: "m", Name: "Shop", DatabaseType: "mysql"}}
			var update diagramUpdate
			if err := json.Unmarshal([]byte(shopDiagram), &update); err != nil {
				t.Fatal(err)
			}
			at := target{ConnectionID: "m", Database: "shop"}
			w.diagram = schemaDiagram{open: true, place: placeFields{at: at, shown: at, databases: []string{"shop"}}, unfolded: map[string]bool{}, engineering: seed%3 == 0, panels: diagramPanels{layers: true, model: seed%2 == 0}}
			d := &w.diagram
			d.arrangement = arrangement{Layers: []diagramLayer{{Name: "Layer 1", Tables: []string{"products"}}}}.clone()
			d.take(w, update)
		})
		if !alive {
			return
		}
	}
}
