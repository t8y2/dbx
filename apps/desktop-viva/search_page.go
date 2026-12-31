package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const searchKind tabKind = "database-search"

type searchScope string

const (
	searchData      searchScope = "data"
	searchStructure searchScope = "structure"
)

const defaultSearchLimit = 20

// searchState is what the user chose, which comes back with the tab.
type searchState struct {
	Keyword string      `json:"keyword"`
	Scope   searchScope `json:"searchScope"`
	Limit   string      `json:"perTableLimit"` // as typed
	// Objects are the tables and views to search, or none for all tables.
	Objects []tableName `json:"selectedObjects,omitempty"`
}

// searchTab looks for a text in all tables of a database or a schema.
type searchTab struct {
	tabHead
	at        target
	searches  searchState
	structure bool // names and comments can be searched too
	choice    tableChoice
	focus     bool // the keyword is to have the keyboard

	run     int // tells the replies of the last search from those of one before it
	running bool
	scope   searchScope // of the last search
	failure string
	tables  []searchTable
	done    int // tables searched
	listed  bool
	hits    []searchHit
	failed  []searchFailure
	list    ui.ListState
}

type tableName struct {
	Schema string `json:"schema"`
	Name   string `json:"name"`
}

// searchTable is a table or a view that can be searched.
type searchTable struct {
	tableName
	Kind    objectKind `json:"kind"`
	Comment string     `json:"comment"`
}

func (t tableName) String() string { return strings.TrimPrefix(t.Schema+"."+t.Name, ".") }

// searchHit is a row that has the text, or a table or column named or described with it.
type searchHit struct {
	Columns   []string `json:"columns"`
	Preview   string   `json:"preview"`
	Condition string   `json:"condition"` // selects the row in its table

	table tableName
	kind  objectKind
}

type searchFailure struct{ table, message string }

// openSearch shows the search of a database or a schema, which has one tab.
func (w *workspace) openSearch(at target) {
	for _, page := range w.tabs {
		if tab, ok := page.(*searchTab); ok && tab.at == at {
			w.activate(tab)
			return
		}
	}
	w.insertTab(len(w.tabs), w.newSearch(at, searchState{Scope: searchData, Limit: strconv.Itoa(defaultSearchLimit)}))
}

func (w *workspace) newSearch(at target, state searchState) *searchTab {
	w.nextTab++
	tab := &searchTab{tabHead: tabHead{workspace: w, id: w.nextTab}, at: at, searches: state}
	w.background.run(func() func() {
		var structure bool
		if w.core.call("search.structure", at, &structure) != nil {
			return func() {} // searching tells what is wrong
		}
		return func() { tab.structure = structure }
	})
	return tab
}

func (w *workspace) reopenSearch(saved savedTab) *searchTab {
	var state searchState
	_ = json.Unmarshal(saved.State, &state) // an empty form is as good
	state.Scope = cmp.Or(state.Scope, searchData)
	return w.newSearch(saved.place(), state)
}

func (*searchTab) kind() tabKind                   { return searchKind }
func (tab *searchTab) place() target               { return tab.at }
func (tab *searchTab) icon() (gfx.Icon, gfx.Color) { return lucide.Search, queryIconColor }
func (tab *searchTab) closed()                     { tab.stop() }
func (tab *searchTab) scopeName(parts string) string {
	return strings.TrimSuffix(tab.at.Database+parts+tab.at.Schema, parts)
}

func (tab *searchTab) takeKeyboard() bool {
	tab.focus = true
	return true
}

func (tab *searchTab) baseTitle() string {
	if tab.title != "" || !tab.workspace.panes.layout.FullTabTitles {
		return cmp.Or(tab.title, tr("Search Database"))
	}
	return tr("Search Database") + "@" + tab.scopeName(".")
}

func (tab *searchTab) facts() [][2]string {
	return [][2]string{{"Title:", tab.title}, {"Connection:", tab.workspace.connectionName(tab.at.ConnectionID)}, {"Database:", tab.at.Database}, {"Schema:", tab.at.Schema}}
}

func (tab *searchTab) snapshot() savedTab {
	state, _ := json.Marshal(tab.searches)
	return savedTab{State: state}
}

// limit is how many rows of a table, or results of the structure, are looked for.
func (tab *searchTab) limit() int {
	limit, err := strconv.Atoi(strings.TrimSpace(tab.searches.Limit))
	if err != nil || limit == 0 {
		limit = defaultSearchLimit
	}
	return min(max(limit, 1), 500)
}

func (tab *searchTab) start() {
	term := strings.TrimSpace(tab.searches.Keyword)
	if tab.running || term == "" {
		return
	}
	tab.run++
	tab.choice.open = false
	tab.running, tab.scope, tab.failure = true, tab.searches.Scope, ""
	tab.tables, tab.done, tab.listed = nil, 0, false
	tab.hits, tab.failed, tab.list = nil, nil, ui.ListState{}
	if tab.scope == searchStructure && len(tab.searches.Objects) == 0 {
		tab.findStructure(term)
		return
	}
	w, run := tab.workspace, tab.run
	w.background.run(func() func() {
		tables, err := w.core.searchTables(tab.at, len(tab.searches.Objects) > 0)
		return func() {
			if tab.run != run {
				return
			}
			tab.tables, tab.listed = tab.searches.chosen(tables), true
			if err != nil {
				tab.running, tab.failure = false, err.Error()
				return
			}
			limit := tab.limit()
			if tab.scope == searchStructure {
				limit = tab.structureLimit()
			}
			tab.findInNext(term, limit)
		}
	})
}

// execution names the statement on the table that is searched, to stop it.
func (tab *searchTab) execution() string {
	return fmt.Sprintf("database-search-%d-%d-%d", tab.id, tab.run, tab.done)
}

// findInNext searches the tables that are left, one after the other.
func (tab *searchTab) findInNext(term string, limit int) {
	if tab.done == len(tab.tables) {
		tab.running = false
		return
	}
	w, run, table := tab.workspace, tab.run, tab.tables[tab.done]
	at := tab.at
	at.Schema = table.Schema
	if tab.scope == searchStructure {
		tab.findInStructure(at, table, term, limit)
		return
	}
	params := struct {
		target
		Table     string `json:"table"`
		Term      string `json:"term"`
		Limit     int    `json:"limit"`
		Execution string `json:"execution"`
	}{at, table.Name, term, limit, tab.execution()}
	w.background.run(func() func() {
		var hits []searchHit
		err := w.core.call("search.table", params, &hits)
		return func() {
			if tab.run != run {
				return
			}
			if err != nil {
				tab.failed = append(tab.failed, searchFailure{table.String(), err.Error()})
			}
			for _, hit := range hits {
				hit.table, hit.kind = table.tableName, table.Kind
				tab.hits = append(tab.hits, hit)
			}
			tab.done++
			tab.findInNext(term, limit)
		}
	})
}

// structureLimit is how many names and comments are looked for: ten times what the field
// says, as in the web client.
func (tab *searchTab) structureLimit() int { return min(tab.limit()*10, 5000) }

func (core *coreSession) searchTables(at target, views bool) ([]searchTable, error) {
	var tables []searchTable
	err := core.call("search.tables", struct {
		target
		Views bool `json:"views"`
	}{at, views}, &tables)
	return tables, err
}

// findInStructure looks at the names and comments of one table, and goes on with the next.
func (tab *searchTab) findInStructure(at target, table searchTable, term string, limit int) {
	w, run := tab.workspace, tab.run
	w.background.run(func() func() {
		var columns []tableColumn
		err := w.core.call("tree.columns", objectRequest{target: at, Name: table.Name, Kind: table.Kind}, &columns)
		return func() {
			if tab.run != run {
				return
			}
			if err != nil {
				tab.failed = append(tab.failed, searchFailure{table.String(), err.Error()})
			}
			for _, hit := range table.structureHits(columns, term) {
				if len(tab.hits) < limit {
					tab.hits = append(tab.hits, hit)
				}
			}
			tab.done++
			tab.findInNext(term, limit)
		}
	})
}

func (t searchTable) structureHits(columns []tableColumn, term string) (hits []searchHit) {
	item := quickItem{Kind: quickObjectKinds[t.Kind], ObjectKind: quickObjectKinds[t.Kind], Schema: t.Schema, Object: t.Name, Comment: t.Comment}
	if hit := structureHit(item, term); hit.Preview != "" {
		hits = append(hits, hit)
	}
	item.Kind = quickColumn
	for _, column := range columns {
		item.Name, item.Comment = column.Name, column.Comment
		if hit := structureHit(item, term); hit.Preview != "" {
			hits = append(hits, hit)
		}
	}
	return hits
}

func (tab *searchTab) findStructure(term string) {
	w, run, at := tab.workspace, tab.run, tab.at
	limit := tab.structureLimit()
	w.background.run(func() func() {
		found, err := w.core.quickSearch("quick.columns", at, term, limit)
		return func() {
			if tab.run != run {
				return
			}
			tab.running = false
			if err != nil {
				tab.failure = err.Error()
			}
			for _, item := range found {
				tab.hits = append(tab.hits, structureHit(item, term))
			}
		}
	})
}

// structureHit shows the name and the comment where they have the term.
func structureHit(item quickItem, term string) searchHit {
	hit := searchHit{table: tableName{item.Schema, item.Object}, kind: tableKind}
	kind := item.Kind
	if kind == quickColumn {
		kind = item.ObjectKind
	}
	for object, quick := range quickObjectKinds {
		if quick == kind {
			hit.kind = object
		}
	}
	var preview []string
	has := func(text string) bool { return strings.Contains(strings.ToLower(text), strings.ToLower(term)) }
	if item.Kind == quickColumn {
		hit.Columns = []string{item.Name}
		if has(item.Name) {
			preview = append(preview, item.Name)
		}
	}
	if has(item.Comment) {
		comment := []rune(strings.Join(strings.Fields(item.Comment), " "))
		if len(comment) > 90 {
			comment = append(comment[:90], []rune("...")...)
		}
		preview = append(preview, string(comment))
	}
	hit.Preview = strings.Join(preview, " · ")
	return hit
}

// stop keeps what was found and ends the statement that is running.
func (tab *searchTab) stop() {
	if !tab.running {
		return
	}
	execution := tab.execution()
	tab.run++
	tab.running = false
	if tab.scope == searchStructure || !tab.listed {
		return
	}
	w := tab.workspace
	w.background.run(func() func() {
		var stopped bool
		// The statement may be done, which stops it as well.
		_ = w.core.call("search.stop", map[string]string{"execution": execution}, &stopped)
		return func() {}
	})
}

// openHit shows the row that was found, or the table.
func (tab *searchTab) openHit(hit searchHit) {
	at, side := tab.at, &tab.workspace.sidebar
	at.Schema = hit.table.Schema
	object := treeObject{Name: hit.table.Name, Kind: hit.kind, Schema: at.Schema}
	n := &treeNode{kind: objectNode, of: hit.kind, label: hit.table.Name, at: at, object: object}
	if hit.Condition == "" {
		side.openData(n, false)
	} else {
		side.keepOpened(n, tab.workspace.openTable(n.request(), hit.Condition))
	}
}
