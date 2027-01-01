package main

import (
	"cmp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
)

// The intention actions of sqlIntentionActions.ts: what can be done with what the caret or
// the selection is on. Unlike the web client, names are qualified as they are written:
// adding quotes would change which column PostgreSQL or Oracle looks for.

type intentionKind uint8

const (
	expandWildcard intentionKind = iota
	qualifyIdentifier
	unqualifyIdentifier
	qualifySelection
)

// rewrite puts text in place of a range of a statement.
type rewrite struct {
	span textedit.Span
	text string
}

type intention struct {
	kind  intentionKind
	label string // of one choice among several tables
	edits []rewrite
}

var intentionLabels = [...]func() string{
	expandWildcard:      func() string { return trIn("settings.intentionExpandWildcard", "Expand * to Column List") },
	qualifyIdentifier:   func() string { return trIn("settings.intentionQualifyIdentifier", "Qualify Identifier") },
	unqualifyIdentifier: func() string { return trIn("settings.intentionUnqualifyIdentifier", "Unqualify Identifier") },
	qualifySelection:    func() string { return trIn("settings.intentionBatchQualifyIdentifiers", "Batch Qualify Identifiers") },
}

// notColumns are the words that are no column names (SQL_KEYWORDS there).
var notColumns = wordSet("select from where and or not in exists between like is null true false as on join inner left right full outer cross group by order having limit offset union all distinct case when then else end asc desc insert into values update set delete create table drop alter add column primary key foreign references default constraint unique index with recursive returning intersect except using natural lateral window over partition")

// columnNames is what a statement says about its names.
type columnNames struct {
	statementTokens
	queries     []*queryBlock
	sourceNames map[int]bool    // the tokens that name a table
	declared    map[int]bool    // the tokens that declare an alias
	tables      map[string]bool // the names and aliases of the tables
	aliases     map[string]bool // what the SELECT lists call their columns
}

func readColumnNames(databaseType, statement string, from, to int) (*columnNames, bool) {
	d := renameDialectFor(databaseType)
	if statement == "" || len(statement) > maxRenameBytes || d.lexer.requests || d.lexer.language != nil {
		return nil, false
	}
	s, ok := d.statement(statement, from, to)
	if !ok || len(s.t) == 0 {
		return nil, false
	}
	n := &columnNames{statementTokens: s, sourceNames: map[int]bool{}, declared: map[int]bool{}, tables: map[string]bool{}, aliases: map[string]bool{}}
	if n.queries, ok = s.blocks(s.commonScopes(), map[int]string{}, n.sourceNames); !ok {
		return nil, false
	}
	for _, block := range n.queries {
		for _, source := range block.sources {
			if source.alias >= 0 {
				n.declared[source.alias] = true
				n.tables[d.key(s.t[source.alias])] = true
			}
			if len(source.parts) > 0 {
				n.tables[d.key(s.t[source.parts[len(source.parts)-1]])] = true
			}
		}
	}
	for i, t := range s.t {
		if t.word == "as" && identifier(s.at(i+1)) {
			n.aliases[d.key(s.t[i+1])] = true
		}
		if t.word == "select" {
			n.listAliases(i)
		}
	}
	return n, true
}

// listAliases notes the names that a SELECT list gives without AS.
func (n *columnNames) listAliases(at int) {
	depth := n.t[at].depth
	var item []aliasToken
	for i := at + 1; i <= len(n.t); i++ {
		t := n.at(i)
		end := i == len(n.t) || t.depth < depth || t.depth == depth && (t.text == ";" || t.kind == aliasWord && projectionEnds[t.word])
		if !end && (t.depth != depth || t.text != ",") {
			if t.depth == depth {
				item = append(item, t)
			}
			continue
		}
		if label, ok := labelOf(item); ok && len(item) > 1 && item[len(item)-2].text != "." {
			n.aliases[n.dialect.key(label)] = true
		}
		if item = item[:0]; end {
			return
		}
	}
}

// column reports a token that names a column where it stands.
func (n *columnNames) column(i int) bool {
	t := n.at(i)
	if !identifier(t) || t.kind == aliasWord && notColumns[t.word] || n.sourceNames[i] || n.declared[i] {
		return false
	}
	if next := n.at(i + 1).text; next == "." || next == "(" || n.at(i-1).word == "as" {
		return false
	}
	key := n.dialect.key(t)
	return n.at(i-1).text == "." || !n.tables[key] && !n.aliases[key]
}

// reads are the tables of the innermost query around token i that has any, each as the
// name the query calls it.
func (n *columnNames) reads(i int) []aliasToken {
	var around []*queryBlock
	for _, block := range n.queries {
		if block.start <= i && i < block.end {
			around = append(around, block)
		}
	}
	slices.SortStableFunc(around, func(a, b *queryBlock) int { return cmp.Or(b.start-a.start, a.end-b.end) })
	for _, block := range around {
		var tables []aliasToken
		for _, source := range block.sources {
			switch {
			case source.function || source.subquery || len(source.parts) == 0:
			case source.alias >= 0:
				tables = append(tables, n.t[source.alias])
			default:
				tables = append(tables, n.t[source.parts[len(source.parts)-1]])
			}
		}
		if len(tables) > 0 {
			return tables
		}
	}
	return nil
}

// qualifiers are the names that a column is written after elsewhere in the statement.
func (n *columnNames) qualifiers(column string) map[string]bool {
	found := map[string]bool{}
	for i := 0; i+2 < len(n.t); i++ {
		if identifier(n.t[i]) && n.t[i+1].text == "." && identifier(n.t[i+2]) && n.dialect.key(n.t[i+2]) == column && !n.sourceNames[i] {
			found[n.dialect.key(n.t[i])] = true
		}
	}
	return found
}

// tableOf is the table of the column at token i: the only one the query reads, or else the
// only one the statement writes this column after.
func (n *columnNames) tableOf(i int, tables []aliasToken) (aliasToken, bool) {
	if len(tables) == 1 {
		return tables[0], true
	}
	if used := n.qualifiers(n.dialect.key(n.t[i])); len(used) == 1 {
		for _, table := range tables {
			if used[n.dialect.key(table)] {
				return table, true
			}
		}
	}
	return aliasToken{}, false
}

func qualifiedBy(t, table aliasToken) rewrite {
	return rewrite{textedit.Span{Start: t.start, End: t.end}, table.text + "." + t.text}
}

// nameIntentions are what can be done with the names at the caret, from == to, or in the
// selection. The edits are places of the statement.
func nameIntentions(databaseType, statement string, from, to int) []intention {
	n, ok := readColumnNames(databaseType, statement, from, to)
	if !ok {
		return nil
	}
	if from < to {
		batch := intention{kind: qualifySelection}
		for i, t := range n.t {
			if t.start < from || t.end > to || !n.column(i) || n.at(i-1).text == "." {
				continue
			}
			if table, found := n.tableOf(i, n.reads(i)); found {
				batch.edits = append(batch.edits, qualifiedBy(t, table))
			}
		}
		if len(batch.edits) == 0 {
			return nil
		}
		return []intention{batch}
	}
	at := slices.IndexFunc(n.t, func(t aliasToken) bool { return identifier(t) && t.start <= from && from <= t.end })
	if at < 0 || !n.column(at) {
		return nil
	}
	t := n.t[at]
	if n.at(at-1).text == "." {
		start := at
		for n.at(start-1).text == "." && identifier(n.at(start-2)) {
			start -= 2
		}
		// Without its table a name that several have would be ambiguous.
		if start == at || len(n.qualifiers(n.dialect.key(t))) > 1 {
			return nil
		}
		return []intention{{kind: unqualifyIdentifier, edits: []rewrite{{textedit.Span{Start: n.t[start].start, End: t.end}, t.text}}}}
	}
	tables := n.reads(at)
	if table, found := n.tableOf(at, tables); found {
		return []intention{{kind: qualifyIdentifier, edits: []rewrite{qualifiedBy(t, table)}}}
	}
	var choices []intention
	for _, table := range tables {
		choices = append(choices, intention{kind: qualifyIdentifier, label: table.text + "." + t.text, edits: []rewrite{qualifiedBy(t, table)}})
	}
	return choices
}

// intentionPopup lists the intentions at the caret (QueryEditorIntentionPopup.vue).
type intentionPopup struct {
	open    bool
	choices []intention
	chosen  int
	start   int // of the statement in the script
	text    string
	caret   textedit.Range
	tab     *queryTab
	area    gfx.Rect
}

func (e *sqlEditor) showIntentions() {
	if e.shell() || e.tab.speaksRedis() || takesRequests(e.tab.databaseType()) {
		return
	}
	found, ok := e.statement()
	if !ok {
		return
	}
	selection := e.selection()
	statement := e.text()[found.Start:found.End]
	from, to := selection.Start-found.Start, selection.End-found.Start
	var choices []intention
	if star, _ := starAt(e.text(), e.dialect.tokenize(e.text()), found, selection.Start); from == to && star >= 0 && selection.Start >= star && selection.Start <= star+1 {
		choices = []intention{{kind: expandWildcard}}
	} else if from >= 0 && to <= len(statement) {
		choices = nameIntentions(e.tab.databaseType(), statement, from, to)
	}
	if len(choices) == 0 {
		return
	}
	e.closeCompletion()
	e.intentions = intentionPopup{open: true, choices: choices, start: found.Start, text: e.text(), caret: e.doc().Selection(), tab: e.tab}
}

// intentionKey moves through the list and takes from it while it is open.
func (e *sqlEditor) intentionKey(event gfx.KeyEvent) bool {
	p := &e.intentions
	if !p.open || event.Modifiers != 0 {
		return false
	}
	switch event.Key {
	case gfx.KeyEscape:
		p.open = false
	case gfx.KeyUp:
		p.chosen = (p.chosen + len(p.choices) - 1) % len(p.choices)
	case gfx.KeyDown:
		p.chosen = (p.chosen + 1) % len(p.choices)
	case gfx.KeyEnter, gfx.KeyTab:
		e.takeIntention(p.chosen)
	default:
		return false
	}
	return true
}

// takeIntention does what a choice says, as one step that can be undone.
func (e *sqlEditor) takeIntention(i int) {
	p := &e.intentions
	if !p.open || p.tab != e.tab || p.text != e.text() || i >= len(p.choices) {
		return
	}
	p.open, e.focus = false, true
	choice := p.choices[i]
	if choice.kind == expandWildcard {
		e.expandStar()
		return
	}
	doc := e.doc()
	edits := make([]textedit.Replacement, len(choice.edits))
	for i, edit := range choice.edits {
		edits[i] = textedit.Replacement{Range: textedit.Range{Start: doc.RuneIndex(p.start + edit.span.Start), End: doc.RuneIndex(p.start + edit.span.End)}, Text: edit.text}
	}
	if doc.ReplaceRanges(edits) == nil {
		e.view.Code.Reveal(e.caret())
	}
}

func (e *sqlEditor) declareIntentions() {
	p := &e.intentions
	// The keyboard going elsewhere is a press outside.
	left := ui.Canvas().Focused() != e.area && !ui.CurrentPage().PointerOver(p.area)
	if p.open && (p.tab != e.tab || p.text != e.text() || p.caret != e.doc().Selection() || left) {
		p.open = false
	}
	if !p.open {
		return
	}
	anchor, shown := e.view.Code.OffsetBounds(e.caret())
	if !shown {
		p.open = false
		return
	}
	anchor.Height = prefs.codeTextBottom()
	width := float32(220)
	for _, choice := range p.choices {
		width = max(width, min(ui.Canvas().TextWidth(cmp.Or(choice.label, intentionLabels[choice.kind]()), 13)+52, 360))
	}
	ui.Key("intentions")
	overlay := ui.Overlay(ui.OverlaySpec{Band: ui.LayerPaneChrome, Bounds: gfx.Rect{Width: width, Height: float32(len(p.choices))*32 + 10}})
	overlay.Below(anchor, 4, ui.Start).Children(func() {
		ui.Column().Fill().PadY(4).Background(raised).Radius(8).Border(1, hairline).Shadow(gfx.ShadowLG).Draw(func(d *ui.DrawContext) { p.area = d.Rect }).Children(func() {
			for i, choice := range p.choices {
				ui.KeyInt(i)
				label := strings.TrimSpace(cmp.Or(choice.label, intentionLabels[choice.kind]()))
				row := ui.ButtonBase(label).FillWidth().Height(32).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted))
				if i == p.chosen {
					row.Background(muted)
				}
				row.Children(func() {
					ui.Icon(intentionIcon).Size(14, 14).Color(amberStrong)
					ui.Text(label).FontSize(13).Color(ink).Ellipsis()
				})
				if row.Clicked() {
					ui.After(func() { e.takeIntention(i) })
				}
			}
		})
	})
}
