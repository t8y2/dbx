package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/diagram"
)

// The parts of a snapshot of dbx_core::docs that a diagram shows.
type diagramTable struct {
	Schema      string          `json:"schema"`
	Name        string          `json:"name"`
	Comment     string          `json:"note"`
	Columns     []diagramColumn `json:"columns"`
	Indexes     []tableIndex    `json:"indexes"`
	ForeignKeys []struct {
		Name      string `json:"name"`
		Column    string `json:"column"`
		RefTable  string `json:"ref_table"`
		RefColumn string `json:"ref_column"`
	} `json:"foreignKeys"`
	id    string         // its name, with the schema where there are several
	waits *waitingChange // what the next sync does to it, or nil
}

type diagramColumn struct {
	Name     string `json:"name"`
	DataType string `json:"data_type"`
	Key      bool   `json:"is_primary_key"`
	Nullable bool   `json:"is_nullable"`
	Comment  string `json:"comment"`

	added, dropped bool // by the change that waits
}

type diagramField struct {
	Schema *string `json:"schema"`
	Table  string  `json:"table"`
	Column string  `json:"column"`
}

type diagramUpdate struct {
	Loaded  int `json:"loaded"`
	Total   int `json:"total"`
	Diagram *struct {
		Snapshot  json.RawMessage `json:"snapshot"`
		Suggested []struct {
			From  diagramField `json:"from"`
			To    diagramField `json:"to"`
			Exact bool         `json:"exact"`
		} `json:"suggested"`
		Skipped int `json:"skipped"`
	} `json:"diagram"`
}

type relationKind uint8

const (
	keyRelation       relationKind = iota // a foreign key
	modeledRelation                       // the user said so
	suggestedRelation                     // names say so
)

// diagramRelation joins a column of one table to that of another. One tells that a row has
// at most one on that side.
type diagramRelation struct {
	kind  relationKind
	exact bool // of a suggestion: the column is named after the whole name of the table

	Name       string `json:"name"`
	From       string `json:"sourceTable"`
	FromColumn string `json:"sourceColumn"`
	To         string `json:"targetTable"`
	ToColumn   string `json:"targetColumn"`
	FromOne    bool   `json:"sourceOne"`
	ToOne      bool   `json:"targetOne"`
}

// ends is what makes a relation the same as another, whoever said it.
func (r diagramRelation) ends() string {
	return strings.Join([]string{r.From, r.FromColumn, r.To, r.ToColumn}, "\x00")
}

func oneOrMany(one bool) string {
	if one {
		return "1"
	}
	return "N"
}

func (r diagramRelation) cardinality() string {
	return trf("Source %s · Target %s", tr(oneOrMany(r.FromOne)), tr(oneOrMany(r.ToOne)))
}

// diagramLayer is a group of tables that is framed, and hidden as one.
type diagramLayer struct {
	Name   string   `json:"name"`
	Color  int      `json:"color"` // in layerColors
	Tables []string `json:"tables"`
	Hidden bool     `json:"hidden"`
	Folded bool     `json:"folded"`
	Locked bool     `json:"locked"` // Auto Layout leaves its tables as they are to each other
}

// arrangement is what the user made of a diagram. It is kept between runs, and a step of
// Undo is one of them.
type arrangement struct {
	Places  map[string]gfx.Point `json:"places"`
	Modeled []diagramRelation    `json:"modeled"`
	Ignored []string             `json:"ignored"` // the ends of suggestions
	Layers  []diagramLayer       `json:"layers"`
	Waiting []waitingChange      `json:"waiting,omitempty"`
}

func (a arrangement) clone() arrangement {
	a.Places, a.Modeled, a.Ignored, a.Layers = maps.Clone(a.Places), slices.Clone(a.Modeled), slices.Clone(a.Ignored), slices.Clone(a.Layers)
	a.Waiting = slices.Clone(a.Waiting)
	for i := range a.Layers {
		a.Layers[i].Tables = slices.Clone(a.Layers[i].Tables)
	}
	if a.Places == nil {
		a.Places = map[string]gfx.Point{}
	}
	return a
}

// arrangementFile keeps the arrangements of all diagrams.
type arrangementFile struct {
	path  string
	all   map[string]arrangement // the UI thread's
	mutex sync.Mutex
	data  []byte // the newest to write
}

func newArrangementFile(stateDir string) (*arrangementFile, error) {
	f := &arrangementFile{path: filepath.Join(stateDir, "viva-diagrams.json"), all: map[string]arrangement{}}
	data, err := os.ReadFile(f.path)
	if errors.Is(err, fs.ErrNotExist) {
		return f, nil
	}
	if err == nil {
		err = json.Unmarshal(data, &f.all)
	}
	return f, err
}

// put stores an arrangement. Two writes at once store the newer one twice, never the older
// one last.
func (f *arrangementFile) put(w *workspace, key string, a arrangement) {
	f.all[key] = a.clone()
	data, err := json.Marshal(f.all)
	if err != nil {
		w.report(err)
		return
	}
	f.mutex.Lock()
	f.data = data
	f.mutex.Unlock()
	w.background.run(func() func() {
		f.mutex.Lock()
		defer f.mutex.Unlock()
		err := os.WriteFile(f.path, f.data, 0o600)
		return func() { w.report(err) }
	})
}

// The measures of a card, in a diagram at a zoom of one: diagram-constants.ts.
const (
	tableWidth, cardHead, cardRow, cardComment, cardFoot = 360, 44, 24, 16, 12
	foldedColumns                                        = 10
	diagramAcross, diagramDown, diagramMargin            = 80, 60, 40
	layerPad, layerHead                                  = 20, 40
)

// schemaDiagram shows the tables of a schema as cards joined by their relations. It follows
// SchemaDiagramDialog.vue.
type schemaDiagram struct {
	open, full bool
	place      placeFields
	schemas    []string // those shown of the ones in place, in their order
	focus      []string // the tables it was opened for
	unfocused  bool     // the others are shown too

	load                   int // tells the reply of the last read from one it replaced
	loading                bool
	loaded, total, skipped int
	failure                string
	stop                   context.CancelFunc

	snapshot  json.RawMessage
	facts     diagramFacts
	several   bool // the tables are of more than one schema
	tables    []diagramTable
	keys      []diagramRelation // the foreign keys
	suggested []diagramRelation
	arrangement
	undo, redo []arrangement
	moving     bool // since the last step of Undo

	search, searched ui.Field
	unfolded         map[string]bool // cards with all their columns
	view             diagram.Diagram
	engineering      bool // the Engineering view is shown, which is plan
	plan             engineeringPlan
	sheet            *ui.ScrollState // of the plan

	// What is shown, from all of the above: arrange works it out.
	shown     []int // of tables
	relations []diagramRelation
	nodes     []diagram.Node
	edges     []diagram.Edge
	matches   int // suggestions the user has not turned down

	opening  string // the table whose rows are to be opened
	panels   diagramPanels
	edit     diagramEdit
	sync     diagramSync
	question resultDialog
	reveal   [2]string // the schema and the name of a table to show once it is read
}

// key is what the arrangement is kept under.
func (d *schemaDiagram) key() string {
	at, schemas := d.place.at, strings.Join(d.schemas, ",")
	if len(d.schemas) > 1 && len(d.schemas) == len(d.place.schemas) {
		schemas = "" // however many there are the next time
	}
	return strings.Join([]string{at.ConnectionID, at.Database, schemas}, "\x00")
}

// openDiagram opens the diagram of a database or a schema, or of what tables are related to.
func (w *workspace) openDiagram(at target, tables []string) {
	d := &w.diagram
	d.close()
	*d = schemaDiagram{open: true, focus: tables, place: placeFields{at: at, loads: d.place.loads}, load: d.load, panels: diagramPanels{layers: true}, engineering: d.engineering}
	d.place.load(w, func() { d.choosePlace(w) })
}

func (d *schemaDiagram) close() {
	d.open = false
	d.load++
	if d.stop != nil {
		d.stop()
		d.stop = nil
	}
}

// choosePlace takes the usual schema where none is chosen, and reads the diagram.
func (d *schemaDiagram) choosePlace(w *workspace) {
	d.schemas = nil
	if schemas := d.place.schemas; len(schemas) > 0 {
		usual := schemas[0]
		if slices.Contains(schemas, "public") {
			usual = "public"
		}
		d.schemas = []string{cmp.Or(d.place.at.Schema, usual)}
	}
	d.read(w)
}

func (d *schemaDiagram) read(w *workspace) {
	if d.load++; d.stop != nil {
		d.stop()
	}
	d.tables, d.keys, d.suggested, d.snapshot, d.failure = nil, nil, nil, nil, ""
	d.facts = diagramFacts{}
	d.undo, d.redo, d.unfolded = nil, nil, map[string]bool{}
	d.loaded, d.total, d.loading = 0, 0, false
	d.arrangement = w.diagrams.all[d.key()].clone()
	d.arrange()
	at := d.place.at
	if at.ConnectionID == "" || at.Database == "" || len(d.place.schemas) > 0 && len(d.schemas) == 0 {
		return
	}
	request := struct {
		target
		Schemas []string `json:"schemas,omitempty"`
	}{at, d.schemas}
	if len(d.schemas) == len(d.place.schemas) {
		request.Schemas = nil
	}
	d.loading = true
	load := d.load
	ctx, stop := context.WithCancel(context.Background())
	d.stop = stop
	hear := func(updates []diagramUpdate) {
		for _, update := range updates {
			if d.loaded, d.total = update.Loaded, update.Total; update.Diagram != nil {
				d.take(w, update)
			}
		}
	}
	w.background.run(func() func() {
		news := followTask(ctx, w.core.call, "diagram.read", request, func(updates []diagramUpdate) {
			w.background.post(func() {
				if d.load == load {
					hear(updates)
				}
			})
		})
		stop()
		return func() {
			if d.load != load {
				return
			}
			hear(news.Updates)
			if d.loading, d.stop = false, nil; news.State == taskFailed {
				d.failure = news.Error
			}
		}
	})
}

// take shows what was read.
func (d *schemaDiagram) take(w *workspace, update diagramUpdate) {
	var snapshot struct {
		Tables        []diagramTable `json:"tables"`
		Relationships []struct {
			Name        string       `json:"name"`
			From        diagramField `json:"from"`
			To          diagramField `json:"to"`
			Cardinality string       `json:"cardinality"`
		} `json:"relationships"`
	}
	if err := json.Unmarshal(update.Diagram.Snapshot, &snapshot); err != nil {
		w.report(err)
		return
	}
	d.snapshot, d.skipped = update.Diagram.Snapshot, update.Diagram.Skipped
	fact := func(kind relationKind, title string, from, to diagramField, fromOne bool) relationFact {
		schema := func(field diagramField) string {
			if field.Schema == nil {
				return ""
			}
			return *field.Schema
		}
		return relationFact{diagramRelation{
			kind: kind, Name: title, From: from.Table, FromColumn: from.Column, To: to.Table, ToColumn: to.Column, FromOne: fromOne, ToOne: true,
		}, schema(from), schema(to)}
	}
	d.facts = diagramFacts{tables: snapshot.Tables}
	for _, key := range snapshot.Relationships {
		d.facts.keys = append(d.facts.keys, fact(keyRelation, key.Name, key.From, key.To, key.Cardinality == "ONE_TO_ONE"))
	}
	for _, one := range update.Diagram.Suggested {
		found := fact(suggestedRelation, "", one.From, one.To, false)
		found.relation.exact = one.Exact
		d.facts.suggested = append(d.facts.suggested, found)
	}
	d.compose()
	for i := range d.Modeled {
		d.Modeled[i].kind = modeledRelation
	}
	d.arrange()
	if len(d.Places) == 0 {
		d.layOut()
	} else {
		d.placeNew()
	}
	if d.view.Reset(); d.reveal[1] != "" {
		d.show(d.reveal[0], d.reveal[1])
		d.reveal = [2]string{}
	}
	if d.skipped > 0 {
		w.toaster.Show(trf("Skipped metadata for %d tables that failed to load", d.skipped), "", ui.ToastWarning)
	}
}

func (d *schemaDiagram) table(id string) *diagramTable {
	for i := range d.tables {
		if d.tables[i].id == id {
			return &d.tables[i]
		}
	}
	return nil
}

func (t *diagramTable) has(column string) bool {
	for _, c := range t.Columns {
		if c.Name == column {
			return true
		}
	}
	return false
}

// matches reports whether a search finds the table: by its name, a column or a key.
func (t *diagramTable) matches(query string) bool {
	found := func(text string) bool { return strings.Contains(strings.ToLower(text), query) }
	if found(t.id) || found(t.Schema) {
		return true
	}
	for _, column := range t.Columns {
		if found(column.Name) || found(column.DataType) {
			return true
		}
	}
	for _, key := range t.ForeignKeys {
		if found(key.Name) || found(key.RefTable) || found(key.RefColumn) {
			return true
		}
	}
	return false
}

// layerOf is the place of the layer a table is in, or -1.
func (d *schemaDiagram) layerOf(id string) int {
	return slices.IndexFunc(d.Layers, func(layer diagramLayer) bool { return slices.Contains(layer.Tables, id) })
}

// arrange works out what is shown.
func (d *schemaDiagram) arrange() {
	chosen, chosenEnds := "", ""
	if node, ok := d.view.Chosen(); ok && node < len(d.nodes) { // the tables may be gone already
		chosen = d.nodes[node].Label
	}
	if edge, ok := d.view.ChosenEdge(); ok && edge < len(d.relations) {
		chosenEnds = d.relations[edge].ends()
	}
	// A foreign key is not said again by the user or by names.
	var all []diagramRelation
	said := map[string]bool{}
	d.matches = 0
	for _, relation := range d.suggested {
		if !slices.Contains(d.Ignored, relation.ends()) {
			d.matches++
		}
	}
	for _, relation := range slices.Concat(d.keys, d.Modeled, d.suggested) {
		from, to := d.table(relation.From), d.table(relation.To)
		if said[relation.ends()] || from == nil || to == nil || !from.has(relation.FromColumn) || !to.has(relation.ToColumn) || from.goes() || to.goes() ||
			relation.kind == suggestedRelation && slices.Contains(d.Ignored, relation.ends()) {
			continue
		}
		said[relation.ends()] = true
		all = append(all, relation)
	}
	query := strings.ToLower(strings.TrimSpace(d.search.Text()))
	near := map[string]bool{}
	for _, id := range d.focused() {
		near[id] = true
		for _, key := range d.keys {
			if key.From == id || key.To == id {
				near[key.From], near[key.To] = true, true
			}
		}
	}
	d.shown, d.nodes, d.edges, d.relations = nil, nil, nil, nil
	places := map[string]int{}
	for i := range d.tables {
		table := &d.tables[i]
		if layer := d.layerOf(table.id); !table.matches(query) || layer >= 0 && d.Layers[layer].Hidden || len(near) > 0 && !d.unfocused && !near[table.id] {
			continue
		}
		at := d.Places[table.id]
		places[table.id] = len(d.nodes)
		d.shown = append(d.shown, i)
		d.nodes = append(d.nodes, diagram.Node{Label: table.id, Bounds: gfx.Rect{X: at.X, Y: at.Y, Width: tableWidth, Height: d.cardHeight(table)}})
	}
	for _, relation := range all {
		from, ok := places[relation.From]
		to, both := places[relation.To]
		if !ok || !both {
			continue
		}
		edge := diagram.Edge{
			From: from, To: to, Width: 1.6, Start: oneOrMany(relation.FromOne), End: oneOrMany(relation.ToOne),
			FromAt: d.rowOf(relation.From, relation.FromColumn), ToAt: d.rowOf(relation.To, relation.ToColumn),
		}
		switch relation.kind {
		case keyRelation:
			edge.Color = primaryInk.WithAlpha(0.55)
		case modeledRelation:
			edge.Color = primaryInk.WithAlpha(0.7)
		default:
			edge.Color, edge.Dashed = mutedInk.WithAlpha(mutedInk.Alpha*0.45), true
		}
		d.relations, d.edges = append(d.relations, relation), append(d.edges, edge)
	}
	d.view.Unchoose()
	if node, ok := places[chosen]; ok && chosen != "" {
		d.view.Choose(node)
	} else if edge := slices.IndexFunc(d.relations, func(r diagramRelation) bool { return r.ends() == chosenEnds }); edge >= 0 {
		d.view.ChooseEdge(edge)
	}
	if d.engineering {
		d.plan = d.engineer()
	}
}

// focused are the tables it was opened for that are there.
func (d *schemaDiagram) focused() []string {
	var ids []string
	for i := range d.tables {
		if slices.Contains(d.focus, d.tables[i].Name) {
			ids = append(ids, d.tables[i].id)
		}
	}
	return ids
}

// visibleColumns is how many columns the card of a table shows.
func (d *schemaDiagram) visibleColumns(table *diagramTable) int {
	if d.unfolded[table.id] {
		return len(table.Columns)
	}
	return min(len(table.Columns), foldedColumns)
}

func (d *schemaDiagram) cardHeight(table *diagramTable) float32 {
	height := float32(cardHead + cardFoot)
	if table.Comment != "" {
		height += cardComment
	}
	for _, column := range table.Columns[:d.visibleColumns(table)] {
		if height += cardRow; column.Comment != "" {
			height += cardComment
		}
	}
	if len(table.Columns) > foldedColumns {
		height += cardRow
	}
	return height
}

// rowOf is how far down its card the middle of a column is, or zero for one that is folded
// away.
func (d *schemaDiagram) rowOf(id, column string) float32 {
	table := d.table(id)
	at := float32(cardHead)
	if table.Comment != "" {
		at += cardComment
	}
	for _, c := range table.Columns[:d.visibleColumns(table)] {
		if c.Name == column {
			return at + cardRow/2
		}
		if at += cardRow; c.Comment != "" {
			at += cardComment
		}
	}
	return 0
}

// change makes a step of Undo of what edit does to the arrangement, and keeps it.
func (d *schemaDiagram) change(w *workspace, edit func()) {
	d.undo, d.redo = append(d.undo, d.arrangement.clone()), nil
	edit()
	d.settle(w)
}

func (d *schemaDiagram) settle(w *workspace) {
	d.compose()
	d.arrange()
	w.diagrams.put(w, d.key(), d.arrangement)
}

func (d *schemaDiagram) step(w *workspace, from, to *[]arrangement) {
	last := len(*from) - 1
	if last < 0 {
		return
	}
	*to = append(*to, d.arrangement.clone())
	d.arrangement, *from = (*from)[last], (*from)[:last]
	d.settle(w)
	d.placeNew() // a table whose draft came back
}

// layOut places the tables that are shown so that their relations are short, those of a
// layer together.
func (d *schemaDiagram) layOut() {
	// Each layer is laid out by itself and then placed as one box among the other tables.
	type box struct {
		layer   int
		tables  []int // places in shown
		offsets []gfx.Point
		size    gfx.Size
	}
	var boxes []box
	boxOf := make([]int, len(d.shown))
	byLayer := map[int]int{}
	for i, at := range d.shown {
		layer := d.layerOf(d.tables[at].id)
		place, ok := byLayer[layer]
		if layer < 0 || !ok {
			place = len(boxes)
			boxes = append(boxes, box{layer: layer})
			byLayer[layer] = place
		}
		boxOf[i] = place
		boxes[place].tables = append(boxes[place].tables, i)
	}
	size := func(node int) gfx.Size {
		return gfx.Size{Width: d.nodes[node].Bounds.Width, Height: d.nodes[node].Bounds.Height}
	}
	gaps := diagram.Gaps{Across: diagramAcross, Down: diagramDown}
	for b := range boxes {
		one := &boxes[b]
		if one.layer < 0 {
			one.offsets, one.size = []gfx.Point{{}}, size(one.tables[0])
			continue
		}
		var sizes []gfx.Size
		var edges [][2]int
		for _, node := range one.tables {
			sizes = append(sizes, size(node))
		}
		for _, edge := range d.edges {
			if from, to := slices.Index(one.tables, edge.From), slices.Index(one.tables, edge.To); from >= 0 && to >= 0 {
				edges = append(edges, [2]int{from, to})
			}
		}
		gaps.Width = float32(3 * (tableWidth + diagramAcross))
		if one.offsets = diagram.Layout(sizes, edges, gaps); d.Layers[one.layer].Locked {
			frame, _ := d.frame(one.layer)
			for i, node := range one.tables {
				one.offsets[i] = gfx.Point{X: d.nodes[node].Bounds.X - frame.X - layerPad, Y: d.nodes[node].Bounds.Y - frame.Y - layerPad - layerHead}
			}
		}
		for i := range one.offsets {
			one.offsets[i].X += layerPad
			one.offsets[i].Y += layerPad + layerHead
			one.size.Width = max(one.size.Width, one.offsets[i].X+sizes[i].Width+layerPad)
			one.size.Height = max(one.size.Height, one.offsets[i].Y+sizes[i].Height+layerPad)
		}
	}
	sizes := make([]gfx.Size, len(boxes))
	for b := range boxes {
		sizes[b] = boxes[b].size
	}
	var edges [][2]int
	for _, edge := range d.edges {
		if from, to := boxOf[edge.From], boxOf[edge.To]; from != to {
			edges = append(edges, [2]int{from, to})
		}
	}
	// Rows of tables without relations are about as wide as a screen is to its height.
	across := 4
	for across*across < 2*len(boxes) {
		across++
	}
	gaps.Margin, gaps.Width = diagramMargin, float32(across*(tableWidth+diagramAcross))
	for b, at := range diagram.Layout(sizes, edges, gaps) {
		for i, node := range boxes[b].tables {
			d.Places[d.nodes[node].Label] = gfx.Point{X: at.X + boxes[b].offsets[i].X, Y: at.Y + boxes[b].offsets[i].Y}
		}
	}
	d.arrange()
}

// placeNew places tables that were not there when the user arranged the others, below them.
func (d *schemaDiagram) placeNew() {
	bottom, x := float32(0), float32(diagramMargin)
	var missing []*diagramTable
	for i := range d.tables {
		if at, ok := d.Places[d.tables[i].id]; ok {
			bottom = max(bottom, at.Y+d.cardHeight(&d.tables[i]))
		} else {
			missing = append(missing, &d.tables[i])
		}
	}
	y, tallest := bottom+diagramDown, float32(0)
	for i, table := range missing {
		if i > 0 && i%5 == 0 {
			x, y, tallest = diagramMargin, y+tallest+diagramDown, 0
		}
		d.Places[table.id] = gfx.Point{X: x, Y: y}
		x, tallest = x+tableWidth+diagramAcross, max(tallest, d.cardHeight(table))
	}
	d.arrange()
}

// frame is the box around the tables of a layer that are shown, and false when none is.
func (d *schemaDiagram) frame(layer int) (gfx.Rect, bool) {
	found := false
	var left, top, right, bottom float32
	for _, node := range d.nodes {
		if d.layerOf(node.Label) != layer {
			continue
		}
		r := node.Bounds
		if !found {
			left, top, right, bottom = r.X, r.Y, r.X+r.Width, r.Y+r.Height
		}
		found = true
		left, top, right, bottom = min(left, r.X), min(top, r.Y), max(right, r.X+r.Width), max(bottom, r.Y+r.Height)
	}
	left, top = left-layerPad, top-layerPad-layerHead
	return gfx.Rect{X: left, Y: top, Width: right + layerPad - left, Height: bottom + layerPad - top}, found
}

// startMove makes a drag one step of Undo.
func (d *schemaDiagram) startMove() {
	if !d.moving {
		d.moving = true
		d.undo, d.redo = append(d.undo, d.arrangement.clone()), nil
	}
}

// moveLayer is a drag of the frame of a layer, which takes its tables along.
func (d *schemaDiagram) moveLayer(layer int, to gfx.Point) {
	d.startMove()
	frame, _ := d.frame(layer)
	for node := range d.nodes {
		if d.layerOf(d.nodes[node].Label) == layer {
			at := d.nodes[node].Bounds
			d.moveTo(node, gfx.Point{X: at.X + to.X - frame.X, Y: at.Y + to.Y - frame.Y})
		}
	}
}

// moveTo is a drag of a card.
func (d *schemaDiagram) moveTo(node int, to gfx.Point) {
	d.startMove()
	d.Places[d.nodes[node].Label] = to
	d.nodes[node].Bounds.X, d.nodes[node].Bounds.Y = to.X, to.Y
}

// setRelation puts a relation of the user in place of the one with the ends before, or adds
// it. It returns what is wrong with it.
func (d *schemaDiagram) setRelation(w *workspace, before string, relation diagramRelation) string {
	switch {
	case d.table(relation.From) == nil || d.table(relation.To) == nil || relation.FromColumn == "" || relation.ToColumn == "":
		return "Select both source and target columns"
	case relation.From == relation.To && relation.FromColumn == relation.ToColumn:
		return "A relationship cannot target the same column"
	case relation.ends() != before && slices.ContainsFunc(d.Modeled, func(r diagramRelation) bool { return r.ends() == relation.ends() }):
		return "This relationship already exists"
	}
	relation.kind = modeledRelation
	relation.Name = cmp.Or(strings.TrimSpace(relation.Name), strings.Join([]string{relation.From, relation.FromColumn, relation.To, relation.ToColumn}, "_"))
	d.change(w, func() {
		if at := slices.IndexFunc(d.Modeled, func(r diagramRelation) bool { return r.ends() == before }); at >= 0 {
			d.Modeled[at] = relation
		} else {
			d.Modeled = append(d.Modeled, relation)
		}
	})
	return ""
}
