package main

import (
	"encoding/json"
	"image"
	"image/color"
	"math"
	"testing"

	"github.com/vivaui/viva/gfx"
)

func TestGraphNodesAreNamedAndColoredAsInTheWebClient(t *testing.T) {
	node := graphNode{ID: "n1", VID: &graphVid{Value: "v1"}, Labels: []string{"Person"}, Properties: []graphProp{{Name: "Name", Value: "Ada"}}}
	if node.title() != "Ada" {
		t.Errorf("title %q", node.title())
	}
	node.Properties = nil
	if node.title() != "v1" {
		t.Errorf("title without a name %q", node.title())
	}
	// Person is #a478ba and Project #d07855 in the web client.
	if node.color() != graphPalette[3] {
		t.Errorf("color of Person %v", node.color())
	}
	node.Labels = []string{"Project"}
	if node.color() != graphPalette[1] {
		t.Errorf("color of Project %v", node.color())
	}
}

func TestGraphMergeKeepsWhatIsKnown(t *testing.T) {
	known := graphData{Nodes: []graphNode{{ID: "a", Labels: []string{"P"}, Properties: []graphProp{{Name: "age", Value: "1"}}}}, Cells: []graphCell{{Row: 1}}}
	more := graphData{
		Nodes: []graphNode{{ID: "a", Labels: []string{"P", "Q"}, Properties: []graphProp{{Name: "age", Value: "2"}}}, {ID: "b"}},
		Edges: []graphEdge{{ID: "e", Source: "a", Target: "b"}},
	}
	merged := known.merged(more)
	if len(merged.Nodes) != 2 || len(merged.Edges) != 1 || len(merged.Cells) != 1 {
		t.Fatalf("merged %+v", merged)
	}
	if node := merged.Nodes[0]; len(node.Labels) != 2 || node.Properties[0].Value != "2" {
		t.Errorf("node %+v", node)
	}
	if len(known.Nodes[0].Labels) != 1 || known.Nodes[0].Properties[0].Value != "1" {
		t.Error("the graph of the result changed")
	}
}

func TestGraphUpdateWritesEveryCellOfTheProperty(t *testing.T) {
	var g graphResult
	reply := `{"nodes":[{"id":"a","labels":[],"properties":[{"owner":"","name":"age","type":"int","value":"36"}]}],"edges":[],
		"cells":[{"row":0,"column":0,"nodes":["a"],"edges":[],"kind":"vertex","parts":[]}],
		"columns":["a","n"],"rows":[["(old)",1]],"grid":[null,0],"spread":[{"source":0,"name":"age","column":1}]}`
	if err := json.Unmarshal([]byte(reply), &g); err != nil {
		t.Fatal(err)
	}
	rows := [][]value{{{kind: numberValue, text: "1"}, {kind: numberValue, text: "36"}}}
	text := "(new)"
	g.update("a", graphProp{Name: "age", Type: "int", Value: "37"}, g.Cells, []*string{&text}, rows)
	if g.Nodes[0].Properties[0].Value != "37" || g.Rows[0][0].text != "(new)" {
		t.Errorf("graph %+v %+v", g.Nodes, g.Rows)
	}
	if rows[0][1] != (value{kind: numberValue, text: "37"}) || rows[0][0].text != "1" {
		t.Errorf("rows %+v", rows)
	}
}

func TestGraphViewKeepsTheChoiceWhenNodesGo(t *testing.T) {
	view := graphView{}
	result := &statementResult{statementRun: statementRun{Graph: &graphResult{graphData: graphData{
		Nodes: []graphNode{{ID: "a"}, {ID: "b"}}, Edges: []graphEdge{{ID: "e", Source: "a", Target: "b"}},
	}}}}
	view.follow(result)
	view.diagram.Choose(0) // as a click does
	view.takeChoice()
	if view.chosen != (graphChoice{id: "a"}) {
		t.Fatalf("chosen %+v", view.chosen)
	}
	view.hidden[view.chosen.id] = true
	view.choose(graphChoice{})
	view.arrange()
	view.takeChoice()
	view.tellChoice()
	if view.chosen != (graphChoice{}) || len(view.nodes) != 1 || len(view.edges) != 0 {
		t.Errorf("after hiding: chosen %+v, %d nodes, %d edges", view.chosen, len(view.nodes), len(view.edges))
	}
}

func TestGraphViewKeepsPlacesForMoreRows(t *testing.T) {
	view := graphView{}
	first := &graphResult{graphData: graphData{Nodes: []graphNode{{ID: "a"}}}}
	view.follow(&statementResult{statementRun: statementRun{Graph: first}})
	view.places["a"], view.pinned["a"] = gfx.Point{X: 7, Y: 9}, true
	more := &graphResult{graphData: graphData{Nodes: []graphNode{{ID: "a"}, {ID: "b"}}}}
	view.follow(&statementResult{statementRun: statementRun{Graph: more}})
	if !view.pinned["a"] || len(view.places) != 2 {
		t.Errorf("more rows: %+v %+v", view.pinned, view.places)
	}
	other := &graphResult{graphData: graphData{Nodes: []graphNode{{ID: "c"}}}}
	view.follow(&statementResult{statementRun: statementRun{Graph: other}})
	if view.pinned["a"] || len(view.places) != 1 {
		t.Errorf("another graph: %+v %+v", view.pinned, view.places)
	}
}

func TestTurnedPicture(t *testing.T) {
	// A line of five pixels, white at its start, turned a quarter clockwise runs down.
	from := image.NewRGBA(image.Rect(0, 0, 5, 1))
	from.Set(0, 0, color.White)
	sheet := &pictureSheet{scale: 1, picture: image.NewRGBA(image.Rect(0, 0, 11, 11))}
	sheet.turned(from, gfx.Point{X: 5.5, Y: 5.5}, math.Pi/2)
	if top, bottom := sheet.picture.RGBAAt(5, 3), sheet.picture.RGBAAt(5, 7); top.A < 250 || bottom.A > 5 {
		t.Fatalf("the top is %v and the bottom %v", top, bottom)
	}
}
