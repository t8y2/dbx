package main

import (
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/ui"
)

// The limits of the search on the servers: useQuickOpen.ts.
const (
	quickDelay       = 180 * time.Millisecond
	quickMinimum     = 2  // characters
	quickMaxSearches = 8  // databases
	quickPerDatabase = 25 // tables, and columns
	quickMaxResults  = 200
	quickMaxRecent   = 12
)

// quickOpen is the dialog that finds connections, what is in their databases, and saved
// queries.
type quickOpen struct {
	open     bool
	field    ui.Field
	category quickCategory
	source   quickSource
	content  quickContent // the category that looks into files
	scope    string       // the ID of the only connection to search, or ""

	at      int // the entry the keyboard is at
	reveal  bool
	shown   quickShown
	results []quickResult // for shown
	counts  [quickCategories]int

	remote    []quickItem
	search    int      // tells the replies of the last search from those before it
	searching int      // the replies it waits for, and one before it has asked
	rest      []target // the databases that are not searched yet
}

// quickShown is what results were made from.
type quickShown struct {
	typed         string
	scope         string
	remote        int
	source        bool
	tree, library int
}

func (w *workspace) openQuick() {
	w.quick = quickOpen{open: true, search: w.quick.search + 1}
	w.noteOpenConnections()
	w.loadLibrary() // another client may have changed it
}

func (q *quickOpen) close() { *q = quickOpen{search: q.search + 1} }

// home reports that nothing is looked for: the page of recent things is shown.
func (q *quickOpen) home() bool {
	return !q.source.on && q.category == allQuick && strings.TrimSpace(q.field.Text()) == ""
}

// update brings the results up to what is typed and what is known.
func (q *quickOpen) update(w *workspace) {
	if q.source.on {
		q.updateSource(w)
		return
	}
	shown := quickShown{typed: q.field.Text(), scope: q.scope, remote: len(q.remote), library: w.library.version}
	if w.sidebar.contents != nil {
		shown.tree = w.sidebar.contents.nextID
	}
	if shown == q.shown && q.results != nil {
		return
	}
	if shown.typed != q.shown.typed || shown.scope != q.shown.scope || q.shown.source {
		q.at, q.remote, shown.remote = 0, nil, 0
		q.askServers(w)
	}
	q.shown = shown
	items := append(w.quickItems(), q.remote...)
	if q.scope != "" {
		items = slices.DeleteFunc(items, func(item quickItem) bool { return item.ConnectionID != q.scope })
	}
	q.results = rankQuickItems(w, items, parseQuickQuery(shown.typed))
	if q.results == nil {
		q.results = []quickResult{} // made, and empty
	}
	q.counts = [quickCategories]int{allQuick: len(q.results)}
	for i := range q.results {
		q.counts[q.results[i].Kind.category()]++
	}
}

// matching are the results of the category that is chosen.
func (q *quickOpen) matching() []quickResult {
	results := q.results
	if q.category != allQuick {
		results = slices.DeleteFunc(slices.Clone(results), func(r quickResult) bool { return r.Kind.category() != q.category })
	}
	return results[:min(len(results), quickMaxResults)]
}

// term is what the servers are asked for.
func (q quickQuery) term() string {
	if q.text != "" {
		return q.text
	}
	return q.filter("comment")
}

// askServers looks for tables and columns in the databases of the connections in use,
// after a pause in typing. It opens no connection.
func (q *quickOpen) askServers(w *workspace) {
	q.search++
	q.searching, q.rest = 0, nil
	query, search := parseQuickQuery(q.field.Text()), q.search
	term := query.term()
	places := w.quickPlaces(query, q.scope)
	if len([]rune(term)) < quickMinimum || len(places) == 0 {
		return
	}
	q.searching = 1
	w.background.run(func() func() {
		time.Sleep(quickDelay)
		return func() {
			if q.search != search {
				return
			}
			q.rest = places
			q.askNext(w, term)
		}
	})
}

// askNext searches the next of the databases. There can be hundreds, so the user asks for
// each batch but the first.
func (q *quickOpen) askNext(w *workspace, term string) {
	search, places := q.search, q.rest[:min(len(q.rest), quickMaxSearches)]
	q.rest = q.rest[len(places):]
	q.searching = 2 * len(places)
	slots := make(chan struct{}, 2) // searches at once
	for _, at := range places {
		for _, method := range []string{"quick.tables", "quick.columns"} {
			w.background.run(func() func() {
				slots <- struct{}{}
				defer func() { <-slots }()
				// A server that cannot be searched has nothing to show.
				found, _ := w.core.quickSearch(method, at, term, quickPerDatabase)
				return func() {
					if q.search == search {
						q.searching--
						q.remote = append(q.remote, found...)
					}
				}
			})
		}
	}
}

// quickPlaces are the databases to search: those that the tree has of the connections in
// use, and the ones that they open with.
func (w *workspace) quickPlaces(query quickQuery, scope string) []target {
	var places []target
	add := func(at target) {
		database, connection := query.filter("database"), query.filter("connection")
		if at.Database == "" || slices.Contains(places, at) ||
			!strings.Contains(strings.ToLower(at.Database), strings.ToLower(database)) ||
			!strings.Contains(strings.ToLower(w.connectionName(at.ConnectionID)), strings.ToLower(connection)) {
			return
		}
		places = append(places, at)
	}
	inUse := func(id string) bool { return w.inUse(id) && (scope == "" || scope == id) }
	if tab := w.page(); tab != nil && inUse(tab.place().ConnectionID) {
		add(target{ConnectionID: tab.place().ConnectionID, Database: tab.place().Database})
	}
	for _, c := range w.connections {
		if inUse(c.ID) {
			add(target{ConnectionID: c.ID, Database: c.Database})
		}
	}
	if w.sidebar.contents != nil {
		for _, root := range w.sidebar.contents.roots {
			if !inUse(root.at.ConnectionID) {
				continue
			}
			for _, n := range root.children {
				add(target{ConnectionID: n.at.ConnectionID, Database: n.at.Database})
			}
		}
	}
	return places
}

// quickSearch asks the core for the tables or the columns with term in them.
func (core *coreSession) quickSearch(method string, at target, term string, limit int) ([]quickItem, error) {
	var found []struct {
		Schema, Table, Column, Comment string
		Kind                           objectKind
	}
	params := struct {
		target
		Term  string `json:"term"`
		Limit int    `json:"limit"`
	}{at, term, limit}
	if err := core.call(method, params, &found); err != nil {
		return nil, err
	}
	items := make([]quickItem, len(found))
	for i, f := range found {
		items[i] = quickItem{
			Kind: quickObjectKinds[f.Kind], Name: f.Table, ConnectionID: at.ConnectionID, Database: at.Database, Schema: f.Schema,
			Object: f.Table, Comment: f.Comment, Remote: true,
		}
		if f.Column != "" {
			items[i].ObjectKind, items[i].Kind, items[i].Name = items[i].Kind, quickColumn, f.Column
		}
	}
	return items, nil
}

// quickHome is what the page without a search lists: connections, and what was opened
// lately or is around the user.
func (w *workspace) quickHome(scope string) []quickItem {
	known := w.quickItems()
	var home []quickItem
	seen := map[string]bool{}
	add := func(item quickItem) {
		if key := item.key(); !seen[key] && (scope == "" || item.ConnectionID == scope) {
			seen[key] = true
			home = append(home, item)
		}
	}
	for _, c := range w.connections {
		add(quickItem{Kind: quickConnection, Name: c.Name, ConnectionID: c.ID})
	}
	for _, recent := range w.panes.layout.QuickRecent {
		saved := recent.Kind == quickSaved
		gone := saved && w.library.file(recent.FileID) == nil || !saved && w.connection(recent.ConnectionID) == nil
		if recent.Kind == quickCommand {
			plugin := w.plugins.plugin(recent.Plugin)
			gone = plugin == nil || plugin.contribution("command", recent.Command) == nil
		}
		if recent.Kind == quickWorkbench {
			plugin := w.plugins.plugin(recent.Plugin)
			gone = plugin == nil || plugin.contribution("workbench", recent.Contribution) == nil
		}
		if !gone && recent.Kind != quickConnection {
			add(recent)
		}
	}
	files := 0
	for _, item := range known {
		if item.Kind == quickSaved && files < 8 {
			files++
			add(item)
		}
	}
	if page := w.page(); page != nil {
		near := 0
		for _, item := range known {
			if item.Kind != quickConnection && item.Kind != quickSaved && item.Kind.category() != quickCommands && item.ConnectionID == page.place().ConnectionID && near < 8 {
				near++
				add(item)
			}
		}
	}
	return home
}

// openQuickItem goes to an item and remembers it for the next time. other takes the second
// way there, which is the primary key with Enter.
func (w *workspace) openQuickItem(item quickItem, other bool) {
	w.quick.close()
	if item.Kind == quickProcedure && item.Remote {
		item.Comment = "" // a part of its source, which is not to be kept
	}
	recent := slices.DeleteFunc(slices.Clone(w.panes.layout.QuickRecent), func(other quickItem) bool { return other.key() == item.key() })
	recent = slices.Insert(recent, 0, item)
	w.keepLayout(func(l *layout) { l.QuickRecent = recent[:min(len(recent), quickMaxRecent)] })

	switch item.Kind {
	case quickCommand:
		w.runs(item.Plugin, item.Command)
	case quickWorkbench:
		w.openPluginView("", pluginPlace{Plugin: item.Plugin, Contribution: item.Contribution, Context: map[string]any{"workbenchId": randomID()}, Title: item.Name}, false)
	case quickSaved:
		if file := w.library.file(item.FileID); file != nil {
			w.openSaved(*file, false)
		}
	case quickConnection, quickDatabase, quickSchema:
		w.sidebar.reveal(w, item.place())
	default:
		kind, name := item.Kind, item.Name
		if kind == quickColumn {
			kind, name = item.ObjectKind, item.Object
		}
		of := tableKind
		for object, quick := range quickObjectKinds {
			if quick == kind {
				of = object
			}
		}
		n := &treeNode{kind: objectNode, of: of, label: name, at: item.place(), object: treeObject{Name: name, Kind: of, Schema: item.Schema, Signature: item.Signature}}
		// A column leads to its place in the structure, and a table to its rows.
		structure := w.changesTables(n.at) && (item.Kind == quickColumn && !other || (item.Kind == quickTable || item.Kind == quickView) && other)
		if structure {
			w.openStructure(n.request())
			if tab := w.tab(); item.Kind == quickColumn && tab != nil && tab.table != nil && tab.table.structure != nil {
				tab.table.structure.locateColumn(item.Name)
			}
		} else if of.opensData() {
			w.sidebar.openData(n, false)
		} else if of.hasSource() {
			w.sidebar.openSource(n)
		} else {
			w.sidebar.reveal(w, n.at)
		}
	}
}
