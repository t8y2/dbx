package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/diagram"
)

// The graph view of a result, as GraphResultView.vue of the web client has it. Lengths are
// those of the diagram at a zoom of one.
const (
	graphCircle    = 42
	graphLabelRoom = 120 // the most the name under a node takes
	graphLabelDrop = 24  // and how far below the node it reaches
	graphLine      = 150 // about the length of an edge
	graphPad       = 24  // around a graph that is fitted into the view
	graphLeastZoom = 0.08
	graphMostZoom  = 1.5
	graphSideWidth = 288
	mostGraphNodes = 1000
	mostGraphEdges = 2000
)

var graphEdgeInk, graphNameInk, graphCaptionInk gfx.Color

var _ = themed(func(pick shades) {
	graphEdgeInk = gfx.RGB(155, 174, 179)
	graphNameInk = pick(gfx.RGB(32, 42, 49), gfx.RGB(230, 237, 240))
	graphCaptionInk = pick(gfx.RGB(82, 97, 107), gfx.RGB(194, 205, 208))
})

var graphChosenInk, graphFoundInk = gfx.RGB(23, 62, 72), gfx.RGB(230, 154, 62)

// graphChoice is a node or an edge, or nothing when it has no id.
type graphChoice struct {
	id   string
	edge bool
}

// graphView is the view of the graph of one result.
type graphView struct {
	of     *graphResult
	around graphData // what was read around nodes
	all    graphData // the graph of the result and what is around

	diagram diagram.Diagram
	// places has where each node is, by its id.
	places         map[string]gfx.Point
	hidden, pinned map[string]bool
	nodes          []graphNode // those in the diagram, and the lines between them
	edges          []graphEdge
	boxes          []diagram.Node
	lines          []diagram.Edge
	margin         float32
	size           gfx.Size // of the canvas as it is painted
	// uncentered is set until the graph is in the middle of a canvas of a known size.
	uncentered bool

	chosen graphChoice
	told   graphChoice // what the diagram was told is chosen

	search  string
	records bool
	widths  []float32 // of the columns of the records

	editing string // the property being changed, by propertyKey
	draft   string
	draftOn bool

	busy    bool
	problem string
	// revision counts the graphs that were shown, so that a late reply is dropped.
	revision int
	gate     safetyGate
}

// has reports whether a result has a graph to show.
func (v *graphView) has(current *statementResult) bool {
	return current != nil && current.Error == "" && current.Graph != nil && len(current.Graph.Nodes) > 0
}

// follow takes up the graph of the result on screen. A result with more rows of the same
// one keeps the places of its nodes and what was hidden, pinned and chosen.
func (v *graphView) follow(current *statementResult) {
	if v.of == current.Graph {
		return
	}
	more := v.of != nil
	if more {
		known := map[string]bool{}
		for _, node := range current.Graph.Nodes {
			known[node.ID] = true
		}
		more = !slices.ContainsFunc(v.of.Nodes, func(node graphNode) bool { return !known[node.ID] })
	}
	if !more {
		v.places, v.hidden, v.pinned = map[string]gfx.Point{}, map[string]bool{}, map[string]bool{}
		v.choose(graphChoice{})
		v.search = ""
		v.diagram.Reset()
	}
	v.of, v.around, v.widths = current.Graph, graphData{}, nil
	v.busy, v.problem = false, ""
	v.revision++
	v.arrange()
	keep := map[string]bool{}
	for id := range v.places {
		keep[id] = true
	}
	v.layout(keep)
}

// arrange puts the nodes and edges that are shown in the diagram.
func (v *graphView) arrange() {
	// The diagram has its choice by the place in these lists, which changes here.
	v.diagram.Unchoose()
	v.told = graphChoice{}
	v.all = v.of.graphData.merged(v.around)
	v.nodes, v.edges = v.nodes[:0:0], v.edges[:0:0]
	at := map[string]int{}
	for _, node := range v.all.Nodes {
		if !v.hidden[node.ID] && len(v.nodes) < mostGraphNodes {
			at[node.ID] = len(v.nodes)
			v.nodes = append(v.nodes, node)
		}
	}
	v.lines = v.lines[:0:0]
	for _, edge := range v.all.Edges {
		from, found := at[edge.Source]
		to, both := at[edge.Target]
		if found && both && !v.hidden[edge.ID] && len(v.edges) < mostGraphEdges {
			v.edges = append(v.edges, edge)
			v.lines = append(v.lines, diagram.Edge{From: from, To: to, Width: 2, Label: edge.Type})
		}
	}
}

// layout places the nodes, of which those in fixed stay where they are to each other, and
// puts the graph in the middle of the view.
func (v *graphView) layout(fixed map[string]bool) {
	sizes, pairs := make([]gfx.Size, len(v.nodes)), make([][2]int, len(v.lines))
	still := make([]bool, len(v.nodes))
	for i, node := range v.nodes {
		sizes[i], still[i] = gfx.Size{Width: graphCircle, Height: graphCircle}, fixed[node.ID]
	}
	for i, line := range v.lines {
		pairs[i] = [2]int{line.From, line.To}
	}
	var start []gfx.Point
	if len(v.places) > 0 {
		start = v.startPlaces()
	}
	for i, place := range diagram.Spread(start, sizes, pairs, still, graphLine) {
		v.places[v.nodes[i].ID] = place
	}
	v.center()
}

// startPlaces are where the nodes are, and for a new one a place beside one it is joined to.
func (v *graphView) startPlaces() []gfx.Point {
	places := make([]gfx.Point, len(v.nodes))
	known := make([]bool, len(v.nodes))
	for i, node := range v.nodes {
		places[i], known[i] = v.places[node.ID]
	}
	for i := range places {
		if known[i] {
			continue
		}
		for _, line := range v.lines {
			other := line.From
			if other == i {
				other = line.To
			} else if line.To != i {
				continue
			}
			if known[other] {
				// Not all of them on one spot, or they would not part.
				places[i] = gfx.Point{X: places[other].X + float32(i%7-3)*20, Y: places[other].Y + float32(i%5+1)*20}
				break
			}
		}
	}
	return places
}

// center fits the graph into the canvas with the same room on both sides: the diagram
// starts at its upper left corner.
func (v *graphView) center() {
	if v.uncentered = v.size.Width <= 0 || v.size.Height <= 0 || len(v.nodes) == 0; v.uncentered {
		return
	}
	const side = (graphLabelRoom - graphCircle) / 2
	low := v.places[v.nodes[0].ID]
	high := low
	for _, node := range v.nodes {
		p := v.places[node.ID]
		low = gfx.Point{X: min(low.X, p.X), Y: min(low.Y, p.Y)}
		high = gfx.Point{X: max(high.X, p.X), Y: max(high.Y, p.Y)}
	}
	width, height := high.X-low.X+graphCircle+2*side, high.Y-low.Y+graphCircle+graphLabelDrop
	zoom := max(min((v.size.Width-2*graphPad)/width, (v.size.Height-2*graphPad)/height, 1.3), graphLeastZoom)
	left, top := max((v.size.Width/zoom-width)/2, 0), max((v.size.Height/zoom-height)/2, 0)
	shift := gfx.Point{X: left + side - low.X, Y: top - low.Y}
	for id, p := range v.places {
		v.places[id] = gfx.Point{X: p.X + shift.X, Y: p.Y + shift.Y}
	}
	// The diagram is as large as its circles and this margin, which makes Fit come to zoom.
	v.margin = min(left+side, top+graphLabelDrop)
	v.diagram.Fit()
}

// choose chooses a node or an edge and leaves what was being changed.
func (v *graphView) choose(choice graphChoice) {
	if v.chosen != choice {
		v.chosen, v.editing, v.problem = choice, "", ""
	}
}

// takeChoice takes the choice the user made in the diagram since it was declared.
func (v *graphView) takeChoice() {
	var now graphChoice
	if node, ok := v.diagram.Chosen(); ok && node < len(v.nodes) {
		now = graphChoice{v.nodes[node].ID, false}
	} else if edge, ok := v.diagram.ChosenEdge(); ok && edge < len(v.edges) {
		now = graphChoice{v.edges[edge].ID, true}
	}
	if now != v.told {
		v.told = now
		v.choose(now)
	}
}

// tellChoice chooses in the diagram what is chosen here, among what it shows now.
func (v *graphView) tellChoice() {
	node := slices.IndexFunc(v.nodes, func(n graphNode) bool { return !v.chosen.edge && n.ID == v.chosen.id })
	edge := slices.IndexFunc(v.edges, func(e graphEdge) bool { return v.chosen.edge && e.ID == v.chosen.id })
	switch {
	case node >= 0:
		v.diagram.Choose(node)
	case edge >= 0:
		v.diagram.ChooseEdge(edge)
	default:
		v.diagram.Unchoose()
		v.told = graphChoice{}
		return
	}
	v.told = v.chosen
}

// focus chooses a node or an edge and brings it into view.
func (v *graphView) focus(choice graphChoice) {
	v.choose(choice)
	id := choice.id
	if choice.edge {
		if at := slices.IndexFunc(v.edges, func(e graphEdge) bool { return e.ID == id }); at >= 0 {
			id = v.edges[at].Source
		}
	}
	if node := slices.IndexFunc(v.nodes, func(n graphNode) bool { return n.ID == id }); node >= 0 {
		if v.diagram.Zoom() < 0.8 {
			v.diagram.ZoomTo(0.8)
		}
		v.diagram.Reveal(node)
	}
}

// found reports whether the search names a node.
func (v *graphView) found(node graphNode) bool {
	text := strings.ToLower(strings.TrimSpace(v.search))
	return text != "" && (strings.Contains(strings.ToLower(node.title()), text) || strings.Contains(strings.ToLower(node.ID), text))
}

// counts is how many nodes and edges are shown, and of how many.
func (v *graphView) counts() string {
	count := func(shown, all int) string {
		if all > shown {
			return strconv.Itoa(shown) + "/" + strconv.Itoa(all)
		}
		return strconv.Itoa(shown)
	}
	return fmt.Sprintf("%s %s · %s %s", count(len(v.nodes), len(v.all.Nodes)), tr("nodes"), count(len(v.edges), len(v.all.Edges)), tr("edges"))
}

func (p *resultPane) declareGraph(current *statementResult) {
	v := &p.graph
	v.follow(current)
	v.takeChoice()
	ui.Column().Fill().Background(paper).Children(func() {
		v.declareBar(p)
		rule()
		ui.Row().FillWidth().Basis(0).Grow(1).Children(func() {
			ui.Column().Basis(0).Grow(1).FillHeight().Children(func() {
				v.declareCanvas(p, current)
				if v.records {
					rule()
					v.declareRecords()
				}
			})
			ui.Row().Width(1).FillHeight().Background(hairline)
			v.declareSide(p, current)
		})
	})
	v.gate.declare()
}

func graphButton(label string, icon gfx.Icon) ui.Box {
	return ui.ButtonBase(tr(label)).Size(28, 28).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(accent)).
		Tooltip(tr(label)).Children(func() { ui.Icon(icon).Size(16, 16).Color(ink) })
}

func (v *graphView) declareBar(p *resultPane) {
	ui.Row().FillWidth().Height(35).Shrink(0).PadX(8).Gap(4).Items(ui.Center).Children(func() {
		ui.TextField(&v.search, tr("Search graph"), tr("Search graph")).Icon(lucide.Search).Width(208).Height(28).FontSize(14)
		ui.Text(v.counts()).FontSize(12).Color(mutedInk).Shrink(0)
		if graphButton("Zoom in", lucide.ZoomIn).Clicked() {
			v.diagram.ZoomTo(v.diagram.Zoom() * 1.2)
		}
		if graphButton("Zoom out", lucide.ZoomOut).Clicked() {
			v.diagram.ZoomTo(v.diagram.Zoom() / 1.2)
		}
		if graphButton("Fit graph", lucide.Maximize2).Clicked() {
			v.center()
		}
		if graphButton("Run layout", lucide.RotateCcw).Clicked() {
			v.layout(v.pinned)
		}
		records := graphButton("Records", lucide.Focus)
		if v.records {
			records.Background(accent)
		}
		if records.Clicked() {
			v.records = !v.records
		}
		if graphButton("Export PNG", lucide.Download).Clicked() {
			w, canvas := p.tab.workspace, ui.Canvas()
			ui.After(func() { v.export(w, canvas) })
		}
	})
}

func (v *graphView) declareCanvas(p *resultPane, current *statementResult) {
	area := ui.Column().FillWidth().Basis(0).Grow(1).Draw(func(d *ui.DrawContext) {
		if size := (gfx.Size{Width: d.Rect.Width, Height: d.Rect.Height}); size != v.size {
			v.size = size
			v.center()
			d.Canvas.RequestFrame()
		}
	})
	area.Children(func() {
		v.boxes = v.boxes[:0:0]
		for _, node := range v.nodes {
			at := v.places[node.ID]
			v.boxes = append(v.boxes, diagram.Node{Bounds: gfx.Rect{X: at.X, Y: at.Y, Width: graphCircle, Height: graphCircle}, Label: node.title()})
		}
		v.tellChoice()
		v.diagram.View(diagram.Spec{
			Label: tr("Graph"), Nodes: v.boxes, Edges: v.lines, Free: true, Straight: true, TurnLabels: true, Margin: v.margin,
			MinZoom: graphLeastZoom, MaxZoom: graphMostZoom,
			EdgeColor: graphEdgeInk, ChosenColor: graphChosenInk, LabelColor: graphCaptionInk, BadgeFill: paper,
			Node: func(i int, zoom float32, box ui.Box) {
				node := v.nodes[i]
				line, width := paper, float32(2)
				switch {
				case v.found(node):
					line, width = graphFoundInk, 5
				case !v.chosen.edge && v.chosen.id == node.ID:
					line, width = graphChosenInk, 4
				}
				box.Radius(graphCircle/2*zoom).Background(node.color()).Border(width*zoom, line)
			},
			Content: func(i int, zoom float32) {
				const side = (graphLabelRoom - graphCircle) / 2
				ui.Row().Absolute().Left(-side * zoom).Top((graphCircle + 4) * zoom).Width(graphLabelRoom * zoom).Justify(ui.Center).Children(func() {
					ui.Row().MaxWidth(graphLabelRoom * zoom).PadX(2 * zoom).Radius(2).Background(paper.WithAlpha(0.86)).Children(func() {
						ui.Text(v.nodes[i].title()).FontSize(11 * zoom).Weight(gfx.WeightSemibold).Color(graphNameInk).Ellipsis()
					})
				})
			},
			Move: func(i int, to gfx.Point) {
				if id := v.nodes[i].ID; !v.pinned[id] {
					v.places[id] = to
				}
			},
			// It is an event, outside the paint that ui.After waits for.
			Open: func(i int) { v.expand(p, current, v.nodes[i]) },
		}).Fill()
	})
}

// graphElement is the node or edge the side of the view is about.
type graphElement struct {
	title, about string
	properties   []graphProp
	node         *graphNode
	edge         *graphEdge
}

func (v *graphView) element() (graphElement, bool) {
	if v.chosen.edge {
		for i, edge := range v.all.Edges {
			if edge.ID == v.chosen.id {
				return graphElement{title: edge.Type, about: edge.Source + " → " + edge.Target, properties: edge.Properties, edge: &v.all.Edges[i]}, true
			}
		}
		return graphElement{}, false
	}
	for i, node := range v.all.Nodes {
		if node.ID != v.chosen.id {
			continue
		}
		about := strings.Join(node.Labels, ", ")
		if about == "" && node.VID != nil {
			about = node.VID.Value
		} else if about == "" {
			about = node.ID
		}
		return graphElement{title: node.title(), about: about, properties: node.Properties, node: &v.all.Nodes[i]}, true
	}
	return graphElement{}, false
}

// rows are the numbers of the rows a node or an edge is in, as many as the side has room for.
func (v *graphView) rows(id string) string {
	var rows []string
	for _, cell := range v.of.Cells {
		if len(rows) < 50 && (slices.Contains(cell.Nodes, id) || slices.Contains(cell.Edges, id)) {
			rows = append(rows, strconv.Itoa(cell.Row+1))
		}
	}
	return strings.Join(rows, ", ")
}

func (v *graphView) declareSide(p *resultPane, current *statementResult) {
	ui.Scroll().Width(graphSideWidth).Shrink(0).FillHeight().Children(func() {
		ui.Column().FillWidth().Children(func() {
			element, ok := v.element()
			if ok {
				v.declareElement(p, current, element)
			} else {
				ui.Row().FillWidth().Height(96).Items(ui.Center).Justify(ui.Center).Children(func() {
					ui.Text(v.counts()).FontSize(12).Color(mutedInk)
				})
			}
			if v.problem != "" {
				ui.Row().FillWidth().PadX(12).PadY(8).Children(func() {
					ui.Wrap(v.problem).FontSize(12).Color(danger).FillWidth()
				})
			}
			if len(v.hidden) > 0 {
				rule()
				ui.Row().FillWidth().PadX(8).PadY(4).Children(func() {
					show := ui.ButtonBase(tr("Show hidden elements")).Height(28).PadX(8).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(accent)).
						Children(func() {
							ui.Text(tr("Show hidden elements")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
						})
					if show.Clicked() {
						clear(v.hidden)
						v.arrange()
						v.center()
					}
				})
			}
		})
	})
}

// shownBefore are the nodes that have a place.
func (v *graphView) shownBefore() map[string]bool {
	placed := map[string]bool{}
	for id := range v.places {
		placed[id] = true
	}
	return placed
}

func (v *graphView) declareElement(p *resultPane, current *statementResult, element graphElement) {
	ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Start).Children(func() {
		ui.Column().Basis(0).Grow(1).Children(func() {
			ui.Text(element.title).FontSize(14).LineHeight(20).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
			ui.Text(element.about).FontSize(11).Color(mutedInk).Ellipsis()
		})
		closes := ui.ButtonBase(tr("Clear selection")).Size(24, 24).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(accent)).
			Tooltip(tr("Clear selection")).Children(func() { ui.Icon(lucide.X).Size(14, 14).Color(ink) })
		if closes.Clicked() {
			v.choose(graphChoice{})
		}
	})
	rule()
	ui.Row().FillWidth().PadX(8).PadY(4).Gap(4).Items(ui.Center).Children(func() {
		if element.node != nil {
			full := v.busy || len(v.nodes) >= mostGraphNodes
			expand := ui.ButtonBase(tr("Expand")).Height(28).PadX(8).Gap(4).Radius(6).Items(ui.Center).Disabled(full).
				Hover(ui.Look{}.Background(accent)).Children(func() {
				ui.Icon(lucide.Network).Size(14, 14).Color(faint(ink, !full))
				ui.Text(tr("Expand")).FontSize(12).Weight(gfx.WeightMedium).Color(faint(ink, !full))
			})
			if expand.Clicked() {
				v.expand(p, current, *element.node)
			}
			if graphButton("Pin or unpin", lucide.Pin).Clicked() {
				v.pinned[element.node.ID] = !v.pinned[element.node.ID]
			}
		}
		if graphButton("Hide", lucide.EyeOff).Clicked() {
			v.hidden[v.chosen.id] = true
			v.choose(graphChoice{})
			v.arrange()
			v.center()
		}
	})
	rule()
	ui.Row().FillWidth().PadX(12).PadY(8).Children(func() {
		ui.Text(tr("Properties")).FontSize(11).Weight(gfx.WeightMedium).Color(mutedInk)
	})
	for i, property := range element.properties {
		ui.KeyInt(i)
		v.declareProperty(p, current, element, property)
	}
	if rows := v.rows(v.chosen.id); rows != "" {
		ui.Row().FillWidth().PadX(12).PadY(8).Children(func() {
			ui.Wrap(tr("Records") + ": " + rows).FontSize(11).Color(mutedInk).FillWidth()
		})
	}
}

// editable reports whether a property can be changed.
func (p *resultPane) editableProperty(current *statementResult, property graphProp) bool {
	kinds := []string{"string", "bool", "int", "float"}
	return property.Value != nil && slices.Contains(kinds, property.Type) && !p.tab.workspace.readOnlyNow(current.at.ConnectionID)
}

func (v *graphView) declareProperty(p *resultPane, current *statementResult, element graphElement, property graphProp) {
	name := property.Name
	if property.Owner != "" {
		name = property.Owner + "." + name
	}
	ui.Column().FillWidth().PadX(12).PadY(8).Gap(4).Children(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Justify(ui.Between).Children(func() {
			ui.Text(name).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Basis(0).Grow(1)
			ui.Text(property.Type).FontSize(10).Color(mutedInk).Shrink(0)
		})
		if v.editing == propertyKey(property) {
			v.declareDraft(p, current, element, property)
			return
		}
		text := "NULL"
		if property.Value != nil {
			text = fmt.Sprint(property.Value)
		}
		enabled := !v.busy && p.editableProperty(current, property)
		button := ui.ButtonBase(text).FillWidth().Radius(4).Disabled(!enabled).Children(func() {
			ui.Wrap(text).FontSize(12).Color(ink).FillWidth()
		})
		if enabled {
			button.Hover(ui.Look{}.Background(accent))
		}
		if button.Clicked() {
			v.editing, v.problem = propertyKey(property), ""
			v.draft = text
			v.draftOn, _ = property.Value.(bool)
		}
	})
	rule()
}

func (v *graphView) declareDraft(p *resultPane, current *statementResult, element graphElement, property graphProp) {
	save := false
	if property.Type == "bool" {
		ui.Checkbox(&v.draftOn, strconv.FormatBool(v.draftOn)).Disabled(v.busy)
	} else {
		field := ui.TextField(&v.draft, property.Name, "", ui.SelectAllOnFocus()).FillWidth().Height(28).FontSize(12).AutoFocus().Disabled(v.busy)
		save = field.Submitted()
	}
	ui.Row().FillWidth().Gap(4).Justify(ui.End).Children(func() {
		small := func(label string, icon gfx.Icon) ui.Box {
			return ui.ButtonBase(tr(label)).Size(24, 24).Radius(6).Center().Hover(ui.Look{}.Background(accent)).Tooltip(tr(label)).
				Children(func() { ui.Icon(icon).Size(14, 14).Color(ink) })
		}
		if small("Cancel", lucide.X).Clicked() {
			v.editing = ""
		}
		if small("Save", lucide.Save).Disabled(v.busy).Clicked() {
			save = true
		}
	})
	if save && !v.busy {
		next := any(v.draft)
		if property.Type == "bool" {
			next = v.draftOn
		}
		v.save(p, current, element, property, next)
	}
}

// graphChange is the request to change a property, with the cells of the result its node or
// edge is in, which the core writes again.
type graphChange struct {
	target
	Node     *graphNode       `json:"node,omitempty"`
	Edge     *graphEdge       `json:"edge,omitempty"`
	Property graphProp        `json:"property"`
	Value    any              `json:"value"`
	Cells    []graphCellParts `json:"cells"`
}

type graphCellParts struct {
	Parts []json.RawMessage `json:"parts"`
	Nodes []graphNode       `json:"nodes"`
	Edges []graphEdge       `json:"edges"`
}

// change is the request to set a property to a value, and the cells it is about.
func (v *graphView) change(at target, element graphElement, property graphProp, next any) (graphChange, []graphCell) {
	request := graphChange{target: at, Node: element.node, Edge: element.edge, Property: property, Value: next, Cells: []graphCellParts{}}
	var cells []graphCell
	id := v.chosen.id
	for _, cell := range v.of.Cells {
		if !slices.Contains(cell.Nodes, id) && !slices.Contains(cell.Edges, id) {
			continue
		}
		parts := graphCellParts{Parts: cell.Parts, Nodes: []graphNode{}, Edges: []graphEdge{}}
		for _, node := range v.all.Nodes {
			if slices.Contains(cell.Nodes, node.ID) {
				parts.Nodes = append(parts.Nodes, node)
			}
		}
		for _, edge := range v.all.Edges {
			if slices.Contains(cell.Edges, edge.ID) {
				parts.Edges = append(parts.Edges, edge)
			}
		}
		request.Cells, cells = append(request.Cells, parts), append(cells, cell)
	}
	return request, cells
}

// save asks whether the property may be written, and writes it.
func (v *graphView) save(p *resultPane, current *statementResult, element graphElement, property graphProp, next any) {
	w, revision, id := p.tab.workspace, v.revision, v.chosen.id
	request, cells := v.change(current.at, element, property, next)
	v.busy, v.problem = true, ""
	write := func() {
		w.background.run(func() func() {
			var reply struct {
				Value any       `json:"value"`
				Cells []*string `json:"cells"`
			}
			err := w.core.call("graph.changeProperty", request, &reply)
			return func() {
				if v.revision != revision {
					return
				}
				if v.busy = false; err != nil {
					v.problem = said(err.Error())
					return
				}
				stored := property
				stored.Value = reply.Value
				v.of.update(id, stored, cells, reply.Cells, current.grid.set.result.Rows)
				v.around.set(id, stored)
				current.grid.set.version++
				v.widths = nil
				v.arrange()
				if v.editing == propertyKey(property) && v.chosen.id == id {
					v.editing = ""
				}
			}
		})
	}
	w.background.run(func() func() {
		var plan struct {
			SQL string `json:"sql"`
		}
		err := w.core.call("graph.planProperty", request, &plan)
		return func() {
			if v.revision != revision {
				return
			}
			if err != nil {
				v.busy, v.problem = false, said(err.Error())
				return
			}
			// askAgain, because ask gives the editor the keyboard when the user agrees.
			v.gate.askAgain(p.tab, current.at, plan.SQL, write)
			// Saving a value is an agreement of its own; production and read-only are asked
			// about all the same, as in the web client.
			v.gate.source, v.gate.confirmed = "Graph", true
			v.gate.cancelled = func() { v.busy = false }
		}
	})
}

// expand reads what is around a node and adds it to the graph.
func (v *graphView) expand(p *resultPane, current *statementResult, node graphNode) {
	if v.busy || len(v.nodes) >= mostGraphNodes {
		return
	}
	w, revision := p.tab.workspace, v.revision
	request := struct {
		target
		Node graphNode `json:"node"`
	}{current.at, node}
	v.busy, v.problem = true, ""
	w.background.run(func() func() {
		var around graphData
		err := w.core.call("graph.expand", request, &around)
		return func() {
			if v.revision != revision {
				return
			}
			if v.busy = false; err != nil {
				v.problem = said(err.Error())
				return
			}
			around.Cells = nil // its rows are not those of the result
			placed := v.shownBefore()
			v.around = v.around.merged(around)
			v.arrange()
			v.layout(placed)
		}
	})
}

// export saves the graph as the web client does, at twice its size.
func (v *graphView) export(w *workspace, canvas *gfx.Canvas) {
	path, err := app.SaveFile(app.SaveFileOptions{
		SuggestedName: "dbx-graph.png", DefaultExtension: "png", Filters: []app.FileFilter{{Name: "PNG", Pattern: "*.png"}},
	})
	if errors.Is(err, app.ErrCanceled) {
		return
	}
	if err != nil {
		w.report(err)
		return
	}
	picture, err := v.picture(canvas, w.look.dark)
	w.background.run(func() func() {
		if err == nil {
			err = writePicture(path, picture)
		}
		return func() {
			if err != nil {
				w.report(err)
			}
		}
	})
}
