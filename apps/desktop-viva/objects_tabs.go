package main

import (
	"cmp"
	"encoding/json"

	"github.com/vivaui/viva/gfx"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const (
	objectsKind   tabKind = "objects"
	databasesKind tabKind = "databases"
	usersKind     tabKind = "users"
	sessionsKind  tabKind = "processlist"
	dashboardKind tabKind = "postgres-dashboard"
	traceKind     tabKind = "sqlserver-trace"
)

// serverPage is what the tabs have in common that list something of a server.
type serverPage struct {
	tabHead
	at    target
	asked bool // for what it lists, which waits until the tab is seen after a restart
}

func (p *serverPage) place() target { return p.at }

func (p *serverPage) facts() [][2]string {
	return [][2]string{{"Connection:", p.workspace.connectionName(p.at.ConnectionID)}, {"Database:", p.at.Database}, {"Schema:", p.at.Schema}}
}

func (w *workspace) serverPage(at target) serverPage {
	w.nextTab++
	return serverPage{tabHead: tabHead{workspace: w, id: w.nextTab}, at: at}
}

// showPage shows the tab of the kind that is for the same place, or opens the one that
// make returns.
func showPage[P tabPage](w *workspace, at target, make func() P) P {
	for _, tab := range w.tabs {
		if page, ok := tab.(P); ok && page.place() == at {
			w.activate(page)
			return page
		}
	}
	page := make()
	w.insertTab(len(w.tabs), page)
	return page
}

func (*objectsPage) kind() tabKind   { return objectsKind }
func (*databasesPage) kind() tabKind { return databasesKind }
func (*usersPage) kind() tabKind     { return usersKind }
func (*sessionsPage) kind() tabKind  { return sessionsKind }
func (*dashboardPage) kind() tabKind { return dashboardKind }

func (p *objectsPage) baseTitle() string {
	return cmp.Or(p.title, p.event.name, p.at.Schema, p.at.Database)
}
func (p *databasesPage) baseTitle() string { return cmp.Or(p.title, tr("Databases")) }
func (p *usersPage) baseTitle() string     { return cmp.Or(p.title, tr("Users & Privileges")) }
func (p *sessionsPage) baseTitle() string {
	return cmp.Or(p.title, p.workspace.connectionName(p.at.ConnectionID)+" - "+tr("Process List"))
}
func (p *dashboardPage) baseTitle() string {
	return cmp.Or(p.title, p.workspace.connectionName(p.at.ConnectionID)+" - "+tr("Server Dashboard"))
}

func (p *objectsPage) focusSearch()   { p.searching = true }
func (p *databasesPage) focusSearch() { p.searching = true }
func (p *usersPage) focusSearch()     { p.searching = true }
func (p *sessionsPage) focusSearch()  { p.searching = true }

func (p *objectsPage) takeKeyboard() bool   { p.searching = true; return true }
func (p *databasesPage) takeKeyboard() bool { p.searching = true; return true }
func (p *usersPage) takeKeyboard() bool     { p.searching = true; return true }
func (p *sessionsPage) takeKeyboard() bool  { p.searching = true; return true }

// The source shown beside the objects can be changed there.

func (p *objectsPage) drafted() bool {
	return p.event.changed() || p.panel.open && !p.panel.isType && p.panel.editor.changed()
}

func (p *objectsPage) unsaved() bool { return p.drafted() }

func (p *objectsPage) save(done func(bool)) { p.saveDrafts(done) }

func (p *objectsPage) saveDrafts(done func(bool)) {
	if !p.drafted() {
		done(true)
		return
	}
	if p.event.changed() {
		p.event.save(done)
		return
	}
	p.panel.editor.save(done)
}

func (p *objectsPage) discardDrafts() {
	if p.event.changed() {
		p.event.draft = p.event.stored
	} else if p.drafted() {
		p.panel.editor.setText(p.panel.editor.stored)
	}
}

// objectsState is what the user chose, which comes back with the tab.
type objectsState struct {
	Kind   objectKind `json:"filter"`
	Chosen bool       `json:"filterChosen"`
}

func (p *objectsPage) snapshot() savedTab {
	state, _ := json.Marshal(objectsState{p.view.kind, p.kindChosen})
	return savedTab{State: state}
}

// reopenPage makes a tab again that lists something of a server.
func (w *workspace) reopenPage(saved savedTab) tabPage {
	switch saved.Kind {
	case databasesKind:
		return newDatabasesPage(w, saved.place())
	case usersKind:
		return newUsersPage(w, saved.place())
	case dashboardKind:
		return newDashboardPage(w, saved.place())
	case traceKind:
		return newTracePage(w, saved.place())
	case sessionsKind:
		state := sessionsState{Column: -1, Descending: true}
		_ = json.Unmarshal(saved.State, &state) // the usual order is as good
		return newSessionsPage(w, saved.place(), state)
	}
	var state objectsState
	_ = json.Unmarshal(saved.State, &state) // all objects are as good
	page := newObjectsPage(w, saved.place())
	page.view.kind, page.kindChosen = state.Kind, state.Chosen
	return page
}

// pageKinds are the icons and names of the kinds, where no tab is there to tell.
var pageKinds = map[tabKind]struct {
	icon  *gfx.Icon
	label string
}{
	objectsKind: {&lucide.TableProperties, "Browse Objects"}, databasesKind: {&lucide.Database, "Browse Databases"},
	usersKind: {&lucide.Users, "Users & Privileges"}, sessionsKind: {&lucide.Activity, "Process List"}, dashboardKind: {&lucide.Gauge, "Server Dashboard"},
	traceKind:          {&lucide.Activity, "Activity Trace"},
	redisDashboardKind: {&lucide.Info, "Instance Info"}, nacosDashboardKind: {&lucide.Gauge, "Server Dashboard"},
	consulKind: {&lucide.KeyRound, "Consul"}, consulOverviewKind: {&lucide.Gauge, "Cluster overview"},
	nacosAccessKind: {&lucide.ShieldCheck, "Users & Roles"},
	solrKind:        {&lucide.Gauge, "Solr Admin"},
	hbaseKind:       {&lucide.Table, "HBase"},
	meiliKind:       {&lucide.Table, "Meilisearch"}, meiliSysKind: {&lucide.Gauge, "System management"},
	pluginKind:        {&lucide.Puzzle, "Plugin"},
	filesKind:         {&lucide.FolderOpen, "Files"},
	mqKind:            {&lucide.Inbox, "Message queue"},
	mqttKind:          {&lucide.RadioTower, "MQTT Console"},
	etcdDashboardKind: {&lucide.Gauge, "etcd Dashboard"}, etcdUsersKind: {&lucide.ShieldCheck, "Access control"},
}

// sourceState is the object of a tab that edits the source of one.
type sourceState struct {
	Object   objectRequest `json:"objectSource"`
	Label    string        `json:"label"`
	Editable bool          `json:"editable"`
	Draft    bool          `json:"draft,omitempty"`
}

func (s *sourceTab) state() json.RawMessage {
	state, _ := json.Marshal(sourceState{s.object, s.label, s.editable, s.draft})
	return state
}

// reopenSource makes a source tab of a query tab if that is what it was.
func (tab *queryTab) reopenSource(saved json.RawMessage) {
	var state sourceState
	if json.Unmarshal(saved, &state) == nil && state.Object.Name != "" {
		tab.source = &sourceTab{workspace: tab.workspace, object: state.Object, label: state.Label, editable: state.Editable, draft: state.Draft}
	}
}
