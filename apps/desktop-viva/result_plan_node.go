package main

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui/diagram"
)

// planNode is an operation of a plan. What is not known is empty.
type planNode struct {
	Title         string      `json:"title"`
	Type          string      `json:"nodeType"`
	Relation      string      `json:"relation"`
	Index         string      `json:"index"`
	Cost          string      `json:"cost"`
	Rows          string      `json:"rows"`
	EstimatedTime string      `json:"estimatedTime"`
	Details       []string    `json:"details"`
	Children      []*planNode `json:"children"`
}

// planDetail is a line of a node's details. The name may be empty.
type planDetail struct{ name, text string }

func (n *planNode) details() []planDetail {
	var details []planDetail
	if n.EstimatedTime != "" {
		details = append(details, planDetail{"Estimated time", trf("%s µs", n.EstimatedTime)})
	}
	for _, line := range n.Details {
		name, text, named := strings.Cut(line, ":")
		if !named {
			name, text = "", line
		}
		if d := (planDetail{strings.TrimSpace(name), strings.TrimSpace(text)}); d != (planDetail{}) {
			details = append(details, d)
		}
	}
	return details
}

func (n *planNode) detail(name string) string {
	for _, d := range n.details() {
		if d.name == name {
			return d.text
		}
	}
	return ""
}

// planRow is a node in a list of all of them.
type planRow struct {
	*planNode
	depth int
}

func flattenPlan(rows []planRow, nodes []*planNode, depth int) []planRow {
	for _, node := range nodes {
		rows = flattenPlan(append(rows, planRow{node, depth}), node.Children, depth+1)
	}
	return rows
}

// cells are what planColumns has of the node.
func (n *planNode) cells() []string {
	var details []string
	for _, d := range n.details() {
		if d.name != "" {
			d.text = d.name + ": " + d.text
		}
		details = append(details, d.text)
	}
	cells := []string{n.Title, n.Relation, n.Index, n.Cost, n.Rows, strings.Join(details, "; ")}
	for i, cell := range cells {
		if cell == "" {
			cells[i] = "-"
		}
	}
	return cells
}

// planKind is what a node does, which gives it its icon and color.
type planKind uint8

const (
	otherWork planKind = iota
	resultWork
	sortWork
	joinWork
	tableScan
	indexScan
	rowLookup
	storeWork
	groupWork
	exchangeWork
	changeWork
)

// planKinds are tried in this order, because the names overlap: "Merge Join" is a join and
// "Merge" changes data, "SORT AGGREGATE" groups. They follow planCanvas.ts.
var planKinds = []struct {
	name *regexp.Regexp
	kind planKind
}{
	// MySQL's ways to read a table are words that mean little elsewhere.
	{regexp.MustCompile(`^(?:eq_ref|const|system)$`), rowLookup},
	{regexp.MustCompile(`^(?:ref|range|index|index_merge|ref_or_null|fulltext)$`), indexScan},
	{regexp.MustCompile(`^all$`), tableScan},
	{regexp.MustCompile(`(?:key|rid|row|rowid|heap)\s+lookup|table access by .*rowid`), rowLookup},
	{regexp.MustCompile(`hash join|hash match|merge join|nested loops?|nest loop|hash2|cartesian`), joinWork},
	{regexp.MustCompile(`aggregate|group by|grouping_operation|hagr\d*|sagr\d*|\bagg\b`), groupWork},
	{regexp.MustCompile(`sort|ordering_operation`), sortWork},
	{regexp.MustCompile(`gather|parallelism|px send|px receive|px block|exchange|repartition|distribute`), exchangeWork},
	{regexp.MustCompile(`^(?:insert|update|delete|replace)\b|^merge$|modifytable|table (?:insert|update|delete|merge)|clustered index (?:insert|update|delete|merge)|load table|\bdml\b`), changeWork},
	{regexp.MustCompile(`materiali[sz]|spool|\bhash\b|\bcte\b|temp table transformation|worktable`), storeWork},
	{regexp.MustCompile(`clustered index scan|seq scan|sequential scan|table scan|table access full|table access storage full|cscn\d*`), tableScan},
	{regexp.MustCompile(`index.*(?:scan|seek)|bitmap heap scan|ssek\d*|csek\d*|bmsk\d*`), indexScan},
	{regexp.MustCompile(`result|^select\b|select statement|limit|query_block|nset\d*|prjt\d*|union|\btop\b`), resultWork},
}

func planKindOf(name string) planKind {
	name = strings.ToLower(strings.TrimSpace(name))
	for _, rule := range planKinds {
		if rule.name.MatchString(name) {
			return rule.kind
		}
	}
	return otherWork
}

var planNumber = regexp.MustCompile(`(?i)^([+-]?[\d,]*\.?\d+(?:e[+-]?\d+)?)\s*(?:([kmgt])\b)?`)

// readPlanNumber reads a cost or a count as databases write them: 1,234 or 96M or
// 0.29..1830.12, of which the total counts. NaN is no number.
func readPlanNumber(text string) float64 {
	if at := strings.LastIndex(text, ".."); at >= 0 {
		text = text[at+2:]
	}
	parts := planNumber.FindStringSubmatch(strings.TrimSpace(text))
	if parts == nil {
		return math.NaN()
	}
	number, err := strconv.ParseFloat(strings.ReplaceAll(parts[1], ",", ""), 64)
	if err != nil {
		return math.NaN()
	}
	return number * map[string]float64{"": 1, "k": 1e3, "m": 1e6, "g": 1e9, "t": 1e12}[strings.ToLower(parts[2])]
}

// shortRows writes a count in few letters: 950, 1.2K, 3M.
func shortRows(rows float64) string {
	switch {
	case math.IsNaN(rows):
		return "—"
	case math.Abs(math.Round(rows)) < 1e3:
		return strconv.Itoa(int(math.Round(rows)))
	}
	short := func(n float64) string { return strings.TrimSuffix(strconv.FormatFloat(n, 'f', 1, 64), ".0") }
	// The unit is chosen after rounding, so that 999,950 is 1M and not 1000K.
	if thousands := math.Round(rows/100) / 10; math.Abs(thousands) < 1e3 {
		return fmt.Sprintf("%sK", short(thousands))
	}
	return fmt.Sprintf("%sM", short(rows/1e6))
}

// planPlace is a node as the diagram shows it. What is not known is NaN.
type planPlace struct {
	*planNode
	kind         planKind
	share        float64 // of the cost of the whole plan, without the nodes under it
	rows, actual float64
}

// off is by how much the measured rows are not what was expected, when it is twice or more.
func (p *planPlace) off() string {
	if ratio := p.actual / p.rows; ratio >= 2 && !math.IsInf(ratio, 0) || ratio <= 0.5 {
		return "×" + strconv.FormatFloat(ratio, 'f', 1, 64)
	}
	return ""
}

type planLayout struct {
	places []planPlace
	nodes  []diagram.Node
	edges  []diagram.Edge
}

// The size of a node of the diagram, and the room between them.
const (
	planNodeWidth, planNodeHeight = 212, 76
	planGapX, planGapY            = 84, 26
	planMargin                    = 36
)

// layPlan puts what a node reads from to its right, and the node in the middle of it.
func layPlan(roots []*planNode) planLayout {
	var l planLayout
	leaves, total := float32(0), 0.0
	var place func(node *planNode, depth, parent int) int
	place = func(node *planNode, depth, parent int) int {
		at := len(l.places)
		rows, actual := readPlanNumber(node.Rows), readPlanNumber(node.detail("Actual Rows"))
		l.places = append(l.places, planPlace{planNode: node, kind: planKindOf(node.Type), share: math.NaN(), rows: rows, actual: actual})
		l.nodes = append(l.nodes, diagram.Node{Label: node.Title, Bounds: gfx.Rect{X: planMargin + float32(depth)*(planNodeWidth+planGapX), Width: planNodeWidth, Height: planNodeHeight}})
		if parent >= 0 {
			width := 1.6
			if !math.IsNaN(rows) {
				width = min(8, 1.6+math.Log10(max(0, rows)+1)*1.05)
			}
			l.edges = append(l.edges, diagram.Edge{From: parent, To: at, Width: float32(width), Label: shortRows(rows)})
		}
		cost := readPlanNumber(node.Cost)
		first, last := 0, 0
		for i, child := range node.Children {
			// The cost of a node includes those under it.
			if under := readPlanNumber(child.Cost); !math.IsNaN(under) {
				cost -= under
			}
			if last = place(child, depth+1, at); i == 0 {
				first = last
			}
		}
		if len(node.Children) == 0 {
			l.nodes[at].Bounds.Y = planMargin + leaves
			leaves += planNodeHeight + planGapY
		} else {
			l.nodes[at].Bounds.Y = (l.nodes[first].Bounds.Y + l.nodes[last].Bounds.Y) / 2
		}
		if !math.IsNaN(cost) {
			l.places[at].share = max(0, cost)
			total += max(0, cost)
		}
		return at
	}
	for _, root := range roots {
		place(root, 0, -1)
	}
	for i := range l.places {
		l.places[i].share /= total // NaN when nothing has a cost
	}
	return l
}

// hottest is the node with the largest share of the cost.
func (l *planLayout) hottest() int {
	best := 0
	for i := range l.places {
		if share := l.places[i].share; share > l.places[best].share || math.IsNaN(l.places[best].share) && !math.IsNaN(share) {
			best = i
		}
	}
	return best
}

func sharePercent(share float64) string {
	if math.IsNaN(share) {
		return ""
	}
	return strconv.FormatFloat(share*100, 'f', 1, 64) + "%"
}
