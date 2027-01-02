package main

import (
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// indexSearch is what a page of documents has more for an index of Elasticsearch: a search
// in all fields, the fields of the index, and where its pages begin.
type indexSearch struct {
	field   ui.Field
	text    string // that is searched for
	mapping []mongoField
	// cursors begin the pages after the first. A page is only found from the one before it.
	cursors []string
	rules   indexRules
	// The keys and indexes of a table of DynamoDB, and the name of the index it is read by.
	table  *dynamoTable
	chosen string
}

// elasticDocuments is a page of an index; see Page in elastic_documents.rs.
type elasticDocuments struct {
	mongoDocuments
	Cursors   []string     `json:"cursors"`
	Restarted bool         `json:"restarted"`
	Mapping   []mongoField `json:"mapping"`
	Table     *dynamoTable `json:"table"`
}

// elastic reports whether the documents are those of an index.
func (p *documentsPage) elastic() bool { return p.store() == elasticStore }

// method is the name of a method of the core for the server the documents are on.
func (p *documentsPage) method(name string) string {
	if p.mongo() {
		return "mongo." + name
	}
	return "elastic." + name
}

// forgetPages lets go of where the pages begin, which the server keeps its data for.
func (p *documentsPage) forgetPages() {
	cursors := p.index.cursors
	p.index.cursors = nil
	if len(cursors) == 0 || !p.elastic() {
		return
	}
	w, request := p.workspace, map[string]string{"connectionId": p.at.ConnectionID, "database": p.at.Database, "cursor": cursors[len(cursors)-1]}
	w.background.run(func() func() {
		_ = w.core.call("elastic.release", request, new(any)) // it goes by itself after a while
		return func() {}
	})
}

// fetchIndex is the work that reads a page of an index. It begins at the nearest page before
// it that is known, and the last page there is stands for those after it.
func (p *documentsPage) fetchIndex(query mongoQuery, page resultPage) func() (*mongoDocuments, resultPage, error) {
	number := page.Offset / page.Size
	if query != p.query || page.Size != p.page.Size || number == 0 {
		p.forgetPages()
	}
	if !p.walks() {
		p.index.cursors = pageStarts(number, page.Size)
	}
	known := min(number, len(p.index.cursors))
	before := slices.Clone(p.index.cursors[:known])
	request := struct {
		target
		Name string `json:"name"`
		mongoQuery
		Limit  int     `json:"limit"`
		Cursor *string `json:"cursor"`
		Before int     `json:"before"`
		Steps  int     `json:"steps"`
		Fields bool    `json:"fields"`
	}{p.object.target, p.object.Name, query, page.Size, nil, known, number - known, p.index.mapping == nil && p.index.table == nil || number == 0}
	if known > 0 {
		request.Cursor = &before[known-1]
	}
	core := p.workspace.core
	return func() (*mongoDocuments, resultPage, error) {
		var reply elasticDocuments
		if err := core.call("elastic.page", request, &reply); err != nil {
			return nil, page, err
		}
		if reply.Restarted {
			before = nil
		}
		cursors := append(before, reply.Cursors...)
		page.Offset = min(number, len(cursors)) * page.Size
		reply.mongoDocuments.cursors, reply.mongoDocuments.mapping = cursors, reply.Mapping
		reply.mongoDocuments.table = reply.Table
		return &reply.mongoDocuments, page, nil
	}
}

// takeIndex keeps what came with a page of an index, and gives the columns their types.
func (p *documentsPage) takeIndex(documents *mongoDocuments) {
	p.index.cursors = documents.cursors
	if documents.mapping != nil {
		p.index.mapping = documents.mapping
	}
	if documents.table != nil {
		p.index.table = documents.table
	}
	if !p.elastic() && p.store() != solrStore { // the others have no types
		return
	}
	types := p.fieldTypes()
	documents.Types = make([]string, len(documents.Columns))
	for i, column := range documents.Columns {
		documents.Types[i] = types[column]
		if column == "_id" || column == "_routing" || column == "_type" {
			if documents.Types[i] = "keyword"; !p.elastic() {
				documents.Types[i] = "string"
			}
		}
	}
}

func (p *documentsPage) fieldTypes() map[string]string {
	types := map[string]string{}
	for _, field := range p.index.mapping {
		types[field.Name] = field.Type
	}
	return types
}

// countIndex counts the documents when the server only told that there are more than it
// looked at.
func (p *documentsPage) countIndex() {
	shown, result := p.shown, p.rows.results.current()
	if !p.elastic() || result == nil || result.counted {
		return
	}
	p.count(func(total int, err error) {
		if err == nil && p.shown == shown && result == p.rows.results.current() { // what is known is still true otherwise
			result.total, result.counted = total, true
		}
	})
}

// searchText reads the documents that have a text in any field.
func (p *documentsPage) searchText(text string) {
	p.index.text = strings.TrimSpace(text)
	p.index.field.SetText(p.index.text)
	p.apply()
}

func (p *documentsPage) declareSearch() {
	index, busy := &p.index, p.rows.results.loading
	const label = "Search index (supports wildcards)"
	ui.Row().FillWidth().Height(41).Shrink(0).PadX(12).Gap(6).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		sent := ui.TextField(&index.field, tr(label), tr(label)).Basis(0).Grow(1).MinWidth(0).MaxWidth(448).Height(28).FontSize(12).Submitted()
		small := func(label string, icon gfx.Icon, line bool) bool {
			button := ui.ButtonBase(tr(label)).Size(28, 28).Shrink(0).Radius(6).Center().Disabled(busy).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(label))
			if line {
				button.Border(1, hairline).Background(raised)
			}
			return button.Children(func() { ui.Icon(icon).Size(14, 14).Color(faint(ink, !busy)) }).Clicked()
		}
		sent = small("Search index", lucide.Search, true) || sent && !busy
		clearing := (index.field.Text() != "" || index.text != "") && small("Clear index search", lucide.X, false)
		switch {
		case clearing:
			ui.After(func() { p.searchText("") })
		case sent:
			ui.After(func() { p.searchText(index.field.Text()) })
		}
	})
}

// requestFor is the request a change of a document is, as it is shown before it is sent.
func (p *documentsPage) requestFor(method, id string) string {
	path := method + " /" + p.object.Name + "/_doc"
	if id != "" {
		path += "/" + url.PathEscape(id)
	}
	return path
}

// indexRule is DocumentFilterRule of the web client for an index, whose code makes the query.
type indexRule struct {
	ID     string `json:"id"`
	Field  string `json:"fieldName"`
	Clause string `json:"elasticsearchClause"`
	Query  string `json:"elasticsearchQueryType"`
	Value  string `json:"rawValue"`
}

var boolClauses = []string{"filter", "must", "should", "must_not"}

// queryName is what a kind of query is called in the builder.
func queryName(query string) string {
	if compare, ok := map[string]string{"range_gt": "range >", "range_gte": "range >=", "range_lt": "range <", "range_lte": "range <="}[query]; ok {
		return compare
	}
	return query
}

// indexRules is the builder of the filter of an index. Its rules are added to what is typed,
// which stays as it is.
type indexRules struct {
	open    bool
	rules   []*indexRule
	lists   lists
	made    int
	focus   string // the rule whose value takes the keyboard next
	applied string // the query they make, in JSON
	count   int    // of the rules in it
}

// restore has the search of a session again.
func (i *indexSearch) restore(state documentsState) {
	i.text = state.Search
	i.field.SetText(state.Search)
	i.chosen = state.Index
	i.rules.rules, i.rules.applied, i.rules.made = state.Rules, state.Applied, len(state.Rules)
	if state.Applied != "" {
		i.rules.count = len(state.Rules)
	}
}

func (b *indexRules) add(field mongoPath) {
	b.made++
	rule := &indexRule{ID: strconv.Itoa(b.made), Clause: boolClauses[0]}
	rule.take(field)
	b.rules = append(b.rules, rule)
}

// take changes the field of a rule, and the kind of its query to one the field has.
func (r *indexRule) take(field mongoPath) {
	r.Field = field.Path
	if !slices.Contains(field.Queries, r.Query) && len(field.Queries) > 0 {
		r.Query = field.Queries[0]
	}
	if r.Query == "exists" {
		r.Value = ""
	}
}

func (p *mongoPaths) find(name string) mongoPath {
	if i := slices.IndexFunc(p.all, func(path mongoPath) bool { return path.Path == name }); i >= 0 {
		return p.all[i]
	}
	return mongoPath{Path: name}
}

func (b *indexRules) apply(p *documentsPage) {
	w, rules := p.workspace, []indexRule{}
	for _, rule := range b.rules {
		rules = append(rules, *rule)
	}
	w.background.run(func() func() {
		var made struct {
			Rules string `json:"rules"`
			Count int    `json:"count"`
		}
		err := w.core.call("elastic.rules", map[string]any{"rules": rules}, &made)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			b.open, b.applied, b.count = false, made.Rules, made.Count
			p.filters = true
			p.apply()
		}
	})
}

// clear drops the rules with what was typed.
func (b *indexRules) clear(p *documentsPage) {
	b.rules, b.applied, b.count, b.open = nil, "", 0, false
	p.find.set("{}")
	p.apply()
}

func (b *indexRules) declare(p *documentsPage) {
	paths := &p.builders.paths
	first := func() mongoPath { return paths.find(p.builders.first()) }
	button := builderButton("Filter", lucide.Funnel, b.count, false).Disabled(p.shown == nil)
	if button.Clicked() {
		if b.open = !b.open; b.open && len(b.rules) == 0 {
			b.add(first())
		}
	}
	b.lists.font = 12
	ui.Popover(button, &b.open, ui.PopoverSpec{Width: 680, Align: ui.Start, Offset: 4, Padding: 12, Instant: true}, func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			builderHeading("Filter", "Clear Filter", func() { b.clear(p) })
			ui.Column().FillWidth().Gap(8).Children(func() {
				for _, rule := range slices.Clone(b.rules) {
					ui.Key(rule.ID)
					if b.declareRule(p, rule) {
						b.rules = slices.DeleteFunc(b.rules, func(other *indexRule) bool { return other == rule })
						ui.Canvas().RequestFrame()
					}
				}
			})
			added, reset, applied := builderFooter("Add rule", "Reset rules", "Apply Filter", len(b.rules) > 0)
			if added {
				b.add(first())
			}
			if reset {
				b.rules = nil
				b.add(first())
			}
			if applied {
				ui.After(func() { b.apply(p) })
			}
		})
	})
}

// declareRule reports that the rule is to be removed.
func (b *indexRules) declareRule(p *documentsPage, rule *indexRule) (removed bool) {
	paths := &p.builders.paths
	field := paths.find(rule.Field)
	pick := func(part, label, text string, width float32, choices []string, name func(string) string, chosen string, take func(string)) {
		b.lists.choice(part+rule.ID, label, text, "", width, true, ui.PopoverSpec{Width: width, Align: ui.Start, Padding: 4}, func() {
			for _, choice := range choices {
				ui.Key(choice)
				if b.lists.listItem(name(choice), ink, choice == chosen) {
					take(choice)
				}
			}
		})
	}
	ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
		pick("clause", "Clause", rule.Clause, 115, boolClauses, itself, rule.Clause, func(clause string) { rule.Clause = clause })
		paths.choice(&b.lists, "field"+rule.ID, rule.Field, "Column", 183, true, func(path string) {
			rule.take(paths.find(path))
			b.focus = rule.ID
		})
		pick("query", "Comparison", queryName(rule.Query), 153, field.Queries, queryName, rule.Query, func(query string) {
			if rule.Query, b.focus = query, rule.ID; query == "exists" {
				rule.Value = ""
			}
		})
		ui.Row().Basis(0).Grow(1).MinWidth(0).Items(ui.Center).Children(func() {
			if rule.Query == "exists" {
				ui.Text(tr("No value needed")).FontSize(12).Color(mutedInk).PadX(4).Ellipsis()
				return
			}
			value := ui.TextField(&rule.Value, tr("Value"), tr("Value")).Basis(0).Grow(1).MinWidth(0).Height(builderControl).FontSize(12)
			if b.focus == rule.ID {
				b.focus = ""
				value.RequestFocus()
			}
			if value.Submitted() {
				ui.After(func() { b.apply(p) })
			}
		})
		removed = builderIcon("Remove", lucide.X, len(b.rules) > 1).Clicked()
	})
	return removed
}
