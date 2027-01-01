package main

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf16"

	"github.com/vivaui/viva/gfx"
)

// The nodes and edges of a result of a graph database, as graphResult.ts of the web client
// has them.
type graphData struct {
	Nodes []graphNode `json:"nodes"`
	Edges []graphEdge `json:"edges"`
	Cells []graphCell `json:"cells"`
}

// graphResult is the graph of one result: its rows as the database has them, and where its
// columns are in the grid, which has the properties of nodes in columns of their own.
type graphResult struct {
	graphData
	Columns []string      `json:"columns"`
	Rows    [][]value     `json:"rows"`
	Grid    []*int        `json:"grid"`
	Spread  []graphSpread `json:"spread"`
}

type graphSpread struct {
	Source int    `json:"source"`
	Name   string `json:"name"`
	Column int    `json:"column"`
}

type graphVid struct {
	Type  string `json:"type"`
	Value string `json:"value"`
}

type graphProp struct {
	Owner string `json:"owner"` // the tag of NebulaGraph
	Name  string `json:"name"`
	Type  string `json:"type"`
	Value any    `json:"value"` // a text, a boolean or nil
}

type graphNode struct {
	ID         string      `json:"id"`
	VID        *graphVid   `json:"vid"`
	Labels     []string    `json:"labels"`
	Properties []graphProp `json:"properties"`
}

type graphEdge struct {
	ID         string      `json:"id"`
	VID        *graphVid   `json:"vid"`
	Source     string      `json:"source"`
	Target     string      `json:"target"`
	SourceVID  *graphVid   `json:"sourceVid"`
	TargetVID  *graphVid   `json:"targetVid"`
	Type       string      `json:"type"`
	Rank       *string     `json:"rank"`
	Properties []graphProp `json:"properties"`
}

// graphCell is a cell of the result with nodes or edges in it.
type graphCell struct {
	Row    int               `json:"row"`
	Column int               `json:"column"`
	Nodes  []string          `json:"nodes"`
	Edges  []string          `json:"edges"`
	Kind   string            `json:"kind"`
	Parts  []json.RawMessage `json:"parts"` // of its text, which the core writes again
}

// element is what a click on the cell is about: a node or an edge.
func (c graphCell) element() graphChoice {
	switch {
	case c.Kind == "edge" && len(c.Edges) > 0:
		return graphChoice{c.Edges[0], true}
	case len(c.Nodes) > 0:
		return graphChoice{c.Nodes[0], false}
	case len(c.Edges) > 0:
		return graphChoice{c.Edges[0], true}
	}
	return graphChoice{}
}

func mergeProperties(known, more []graphProp) []graphProp {
	// The core reads these lists again, which takes an empty one but no null.
	merged := append([]graphProp{}, known...)
	for _, property := range more {
		at := slices.IndexFunc(merged, func(other graphProp) bool { return other.Owner == property.Owner && other.Name == property.Name })
		if at < 0 {
			merged = append(merged, property)
		} else {
			merged[at] = property
		}
	}
	return merged
}

// merged is a graph with what was read around its nodes, as mergeGraphResults does.
func (g graphData) merged(more graphData) graphData {
	result := graphData{Nodes: slices.Clone(g.Nodes), Edges: slices.Clone(g.Edges), Cells: g.Cells}
	nodes, edges := map[string]int{}, map[string]int{}
	for i, node := range result.Nodes {
		nodes[node.ID] = i
	}
	for i, edge := range result.Edges {
		edges[edge.ID] = i
	}
	for _, node := range more.Nodes {
		at, ok := nodes[node.ID]
		if !ok {
			nodes[node.ID] = len(result.Nodes)
			result.Nodes = append(result.Nodes, node)
			continue
		}
		known := &result.Nodes[at]
		if node.VID != nil {
			known.VID = node.VID
		}
		labels := append([]string{}, known.Labels...)
		for _, label := range node.Labels {
			if !slices.Contains(labels, label) {
				labels = append(labels, label)
			}
		}
		known.Labels, known.Properties = labels, mergeProperties(known.Properties, node.Properties)
	}
	for _, edge := range more.Edges {
		at, ok := edges[edge.ID]
		if !ok {
			edges[edge.ID] = len(result.Edges)
			result.Edges = append(result.Edges, edge)
			continue
		}
		known := &result.Edges[at]
		known.Properties = mergeProperties(known.Properties, edge.Properties)
	}
	return result
}

// title is what a node is called: its name or title, or else its id.
func (n graphNode) title() string {
	for _, property := range n.Properties {
		switch strings.ToLower(property.Name) {
		case "name", "title", "label":
			if text, ok := property.Value.(string); ok {
				return text
			}
		}
	}
	if n.VID != nil {
		return n.VID.Value
	}
	return n.ID
}

var graphPalette = []gfx.Color{
	gfx.RGB(40, 144, 167), gfx.RGB(208, 120, 85), gfx.RGB(108, 157, 102), gfx.RGB(164, 120, 186),
	gfx.RGB(204, 154, 68), gfx.RGB(83, 129, 187), gfx.RGB(181, 105, 137), gfx.RGB(119, 153, 135),
}

// color is the color of the first label, the same in both clients.
func (n graphNode) color() gfx.Color {
	label := "vertex"
	if len(n.Labels) > 0 {
		label = n.Labels[0]
	}
	hash := int32(0)
	for _, r := range label { // as charCodeAt reads it: the first unit of each rune
		hash = hash*31 + int32(utf16.Encode([]rune{r})[0])
	}
	at := int64(hash)
	return graphPalette[max(at, -at)%int64(len(graphPalette))]
}

// propertyKey tells the properties of a node or an edge apart.
func propertyKey(p graphProp) string { return p.Owner + "\x00" + p.Name }

// set takes the value a property of a node or an edge has now.
func (g *graphData) set(id string, property graphProp) {
	set := func(properties []graphProp) {
		for i := range properties {
			if propertyKey(properties[i]) == propertyKey(property) {
				properties[i].Value = property.Value
			}
		}
	}
	for i := range g.Nodes {
		if g.Nodes[i].ID == id {
			set(g.Nodes[i].Properties)
		}
	}
	for i := range g.Edges {
		if g.Edges[i].ID == id {
			set(g.Edges[i].Properties)
		}
	}
}

// update takes the new value in the graph of the result and in its cells, which the core
// has written again: texts has one for each of cells, or none where it does not know it.
// rows are those of the grid.
func (g *graphResult) update(id string, property graphProp, cells []graphCell, texts []*string, rows [][]value) {
	g.set(id, property)
	put := func(table [][]value, row, column int, v value) {
		if row < len(table) && column < len(table[row]) {
			table[row][column] = v
		}
	}
	for i, cell := range cells {
		if i < len(texts) && texts[i] != nil {
			text := value{kind: textValue, text: *texts[i]}
			put(g.Rows, cell.Row, cell.Column, text)
			if column := g.Grid[cell.Column]; column != nil {
				put(rows, cell.Row, *column, text)
			}
		}
		if cell.Kind != "vertex" || !slices.Contains(cell.Nodes, id) {
			continue
		}
		for _, spread := range g.Spread {
			if spread.Source != cell.Column || spread.Name != property.Name || cell.Row >= len(rows) || spread.Column >= len(rows[cell.Row]) {
				continue
			}
			// A value stays what the cell had, which is how the grid writes it.
			next := value{kind: textValue}
			if old := rows[cell.Row][spread.Column].kind; old == numberValue || old == boolValue {
				next.kind = old
			}
			if property.Value != nil {
				next.text = fmt.Sprint(property.Value)
			}
			put(rows, cell.Row, spread.Column, next)
		}
	}
}
