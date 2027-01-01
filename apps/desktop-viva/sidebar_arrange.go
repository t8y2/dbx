package main

import (
	"bytes"
	"encoding/json"
	"net/url"
	"slices"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The user can pin what is in a connection, and put its databases, and the tables and other
// objects of a schema, in groups. Both only
// change how the tree shows, and are stored as the web client does (pinnedItems.ts and
// tableVGroup.ts).

// databaseGroups are the groups of the databases of a connection, or of the objects of a
// kind in a schema. An entry that is no group is the name of one.
type databaseGroups struct {
	connectionLayout
	hidden bool
	nodes  map[string]*treeNode // of the groups, by their ID
}

type storedMember struct {
	Type     string         `json:"type"`
	ID       string         `json:"id,omitempty"`
	Name     string         `json:"name,omitempty"`
	RowType  string         `json:"rowType,omitempty"`
	Children []storedMember `json:"children,omitempty"`
}

type storedDatabaseGroups struct {
	Enabled *bool             `json:"enabled,omitempty"`
	Version int               `json:"version"`
	Groups  []connectionGroup `json:"groups"`
	Order   []storedMember    `json:"order"`
}

const memberEntry = "table" // whatever it is that is in a group

func (stored storedDatabaseGroups) groups() *databaseGroups {
	var read func(members []storedMember) []layoutEntry
	read = func(members []storedMember) []layoutEntry {
		var entries []layoutEntry
		for _, member := range members {
			if member.Type == groupEntry {
				entries = append(entries, layoutEntry{groupEntry, member.ID, read(member.Children)})
			} else {
				entries = append(entries, layoutEntry{Type: connectionEntry, ID: member.Name})
			}
		}
		return entries
	}
	layout := connectionLayout{stored.Groups, read(stored.Order)}
	return &databaseGroups{connectionLayout: layout, hidden: stored.Enabled != nil && !*stored.Enabled}
}

func (g *databaseGroups) stored(rowType string) storedDatabaseGroups {
	var write func(entries []layoutEntry) []storedMember
	write = func(entries []layoutEntry) []storedMember {
		members := []storedMember{}
		for _, entry := range entries {
			if entry.Type == groupEntry {
				members = append(members, storedMember{Type: groupEntry, ID: entry.ID, Children: write(entry.Children)})
			} else {
				members = append(members, storedMember{Type: memberEntry, Name: entry.ID, RowType: rowType})
			}
		}
		return members
	}
	enabled := !g.hidden
	return storedDatabaseGroups{&enabled, 1, append([]connectionGroup{}, g.Groups...), write(g.Order)}
}

// groupScope names what is put in groups together: the databases of a connection, or the
// objects of one kind in a schema.
type groupScope struct {
	at target // only the connection for databases
	of objectKind
}

// groupedKinds are the kinds of objects that go into groups, with what the web client calls
// them in the key of their groups. Tables came first and have no name in it.
var groupedKinds = map[objectKind]string{
	tableKind: "", viewKind: "views", materializedViewKind: "materialized_views", procedureKind: "procedures", functionKind: "functions",
	triggerKind: "triggers", sequenceKind: "sequences", eventKind: "events", synonymKind: "synonyms", packageKind: "packages", typeObjectKind: "types",
}

// key is what the groups are stored under.
func (g groupScope) key() string {
	if g.of == "" {
		return strings.Join([]string{g.at.ConnectionID, "database-vgroups", "", ""}, "\x00")
	}
	key := strings.Join([]string{g.at.ConnectionID, "", "", g.at.Database, g.at.Schema}, "\x00")
	if kind := groupedKinds[g.of]; kind != "" {
		key += "\x00" + kind
	}
	return key
}

// scopeOf is what the groups are for that are in a node, or that a node is in.
func (n *treeNode) scopeOf() (groupScope, bool) {
	switch n.kind {
	case connectionNode, databaseNode:
		return groupScope{at: target{ConnectionID: n.at.ConnectionID}}, true
	case databaseGroupNode:
		if n.of == "" {
			return groupScope{at: target{ConnectionID: n.at.ConnectionID}}, true
		}
		return groupScope{n.at, n.of}, true
	case groupNode:
		_, ok := groupedKinds[n.of]
		return groupScope{n.at, n.of}, ok
	case objectNode: // a partition is no member: it is below its table
		_, ok := groupedKinds[n.of]
		return groupScope{n.at, n.of}, ok && n.parent != nil && n.parent.kind == groupNode
	}
	return groupScope{}, false
}

// member is the name of a node in the groups.
func (n *treeNode) member() string {
	if n.kind == databaseNode {
		return n.at.Database
	}
	return n.label
}

// treeArrangement is how the user arranged what is in the connections.
type treeArrangement struct {
	groups   map[string]*databaseGroups // by the keys of their scopes
	pins     map[pinned]int             // the place of each among what is pinned
	pinsOf   []string                   // what pins were made of
	form     *databaseGroupForm
	deleting *treeNode
}

func (w *workspace) loadDatabaseGroups() error {
	var stored map[string]storedDatabaseGroups
	if err := w.core.call("groups.databases", struct{}{}, &stored); err != nil {
		return err
	}
	w.sidebar.takeDatabaseGroups(stored)
	return nil
}

func (s *sidebar) takeDatabaseGroups(stored map[string]storedDatabaseGroups) {
	a := &s.arrangement
	a.groups = map[string]*databaseGroups{}
	for key, groups := range stored {
		a.groups[key] = groups.groups()
	}
	s.stale = true
}

// pinned names something in a connection that can be pinned.
type pinned struct {
	connection, database, schema, catalog, kind, name, signature string
}

const pinMark = ":pin:v2:"

func readPin(key string) (pinned, bool) {
	connection, payload, found := strings.Cut(key, pinMark)
	text, err := url.PathUnescape(payload)
	var parts []string
	if !found || err != nil || json.Unmarshal([]byte(text), &parts) != nil || len(parts) != 7 {
		return pinned{}, false
	}
	return pinned{connection, parts[0], parts[1], parts[2], parts[3], parts[4], parts[5]}, true
}

// key is the pin as it is stored. The web client also has its name for the row in it,
// which it does not compare.
func (p pinned) key() string {
	var payload bytes.Buffer
	encoder := json.NewEncoder(&payload)
	encoder.SetEscapeHTML(false)
	row := p.connection + ":" + p.database
	if p.name != p.database {
		row += ":" + p.name
	}
	_ = encoder.Encode([]string{p.database, p.schema, p.catalog, p.kind, p.name, p.signature, row}) // texts always have one
	text := strings.TrimSuffix(payload.String(), "\n")
	return p.connection + pinMark + strings.ReplaceAll(url.QueryEscape(text), "+", "%20")
}

// pin is what the node is called when it is pinned.
func (s *sidebar) pinOf(n *treeNode) (pinned, bool) {
	mongo := s.isMongo(n)
	pin := pinned{connection: n.at.ConnectionID, database: n.at.Database, schema: n.at.Schema, name: n.label}
	switch {
	case n.kind == databaseNode && mongo:
		pin.kind = "mongo-db"
	case n.kind == databaseNode && n.vectors:
		pin.kind = "vector-database"
	case n.kind == databaseNode:
		pin.kind = "database"
	case n.kind == gridFSNode:
		pin.kind = "mongo-gridfs"
	case n.kind == schemaNode:
		pin.kind = "schema"
	case n.kind == objectNode:
		pin.kind = map[objectKind]string{
			collectionKind: "mongo-collection", tableKind: "table", viewKind: "view", materializedViewKind: "materialized_view",
		}[n.of]
		pin.name, pin.signature = n.object.Name, n.object.Signature
		if n.object.isSearchIndex() {
			pin.kind = "elasticsearch-index"
		}
		if n.object.isItems() {
			pin.kind = "dynamodb-table"
		}
		if n.object.holdsVectors() {
			pin.kind, pin.signature = "vector-collection", ""
		}
	}
	return pin, pin.kind != ""
}

func (s *sidebar) isPinned(n *treeNode) bool {
	pin, ok := s.pinOf(n)
	_, found := s.pins()[pin]
	return ok && found
}

func (s *sidebar) pins() map[pinned]int {
	a := &s.arrangement
	if a.pins == nil || !slices.Equal(a.pinsOf, s.groups.pins) {
		a.pins, a.pinsOf = map[pinned]int{}, slices.Clone(s.groups.pins)
		for i, key := range a.pinsOf {
			if pin, ok := readPin(key); ok {
				a.pins[pin] = i
			}
		}
	}
	return a.pins
}

func (s *sidebar) togglePin(n *treeNode) {
	pin, _ := s.pinOf(n)
	if !s.isPinned(n) {
		s.pin(true, pin.key())
		return
	}
	var keys []string // one of the web client can have another name for the row
	for _, key := range s.groups.pins {
		if other, ok := readPin(key); ok && other == pin {
			keys = append(keys, key)
		}
	}
	s.pin(false, keys...)
}

// below are the rows in a node: databases in their groups, and what is pinned first.
func (s *sidebar) below(n *treeNode) []*treeNode {
	if n.kind == connectionNode && speaksElastic(s.workspace.databaseType(n.at)) {
		return s.indicesBelow(n)
	}
	return s.pinnedFirst(n)
}

func (s *sidebar) pinnedFirst(n *treeNode) []*treeNode {
	if n.kind == connectionNode || n.kind == groupNode {
		if scope, ok := n.scopeOf(); ok {
			if g := s.arrangement.groups[scope.key()]; g != nil && !g.hidden && len(g.Groups)+len(g.Order) > 0 {
				return s.grouped(g, scope, n.children)
			}
		}
	}
	pins := s.pins()
	if len(pins) == 0 || n.kind == connectionGroupNode || n.kind == databaseGroupNode {
		return n.children
	}
	rank := func(child *treeNode) int {
		if child.standard && child.kind == databaseNode && len(n.children) > 0 && n.children[0] == child {
			return -1 - len(pins) // the default database is there already, where the user wants that
		}
		if pin, ok := s.pinOf(child); ok {
			if place, found := pins[pin]; found {
				return place - len(pins)
			}
		}
		return 0
	}
	if !slices.ContainsFunc(n.children, func(child *treeNode) bool { return rank(child) < 0 }) {
		return n.children
	}
	rows := slices.Clone(n.children)
	slices.SortStableFunc(rows, func(a, b *treeNode) int { return rank(a) - rank(b) })
	return rows
}

// grouped puts nodes in their groups. Databases that are in none stay where they are; in a
// list of objects the groups come first.
func (s *sidebar) grouped(g *databaseGroups, scope groupScope, nodes []*treeNode) []*treeNode {
	members := map[string]*treeNode{}
	first := -1
	for i, node := range nodes {
		if node.kind == databaseNode || node.kind == objectNode {
			members[node.member()] = node
			if first < 0 {
				first = i
			}
		}
	}
	if g.nodes == nil {
		g.nodes = map[string]*treeNode{}
	}
	var level func(entries []layoutEntry, top bool) []*treeNode
	level = func(entries []layoutEntry, top bool) []*treeNode {
		var rows []*treeNode
		for _, entry := range entries {
			if group := g.group(entry.ID); entry.Type == groupEntry && group != nil {
				node := g.nodes[entry.ID]
				if node == nil {
					node = &treeNode{kind: databaseGroupNode, of: scope.of, group: entry.ID, loaded: true, at: scope.at}
					s.contents.number([]*treeNode{node})
					g.nodes[entry.ID] = node
				}
				node.label, node.expanded, node.children = group.Name, !group.Collapsed, level(entry.Children, false)
				rows = append(rows, node)
			} else if node := members[entry.ID]; node != nil && !(top && scope.of != "") {
				rows = append(rows, node)
				delete(members, entry.ID)
			}
		}
		return rows
	}
	arranged := level(g.Order, true)
	rows := slices.Clone(nodes[:max(first, 0)])
	rows = append(rows, arranged...)
	for _, node := range nodes[max(first, 0):] {
		if node.kind != databaseNode && node.kind != objectNode || members[node.member()] == node {
			rows = append(rows, node)
		}
	}
	return rows
}

// revealDatabase unfolds the groups a database is in.
func (s *sidebar) revealDatabase(at target) {
	if g := s.arrangement.groups[groupScope{at: target{ConnectionID: at.ConnectionID}}.key()]; g != nil && at.Database != "" {
		g.reveal(at.Database)
	}
}

// revealObject unfolds the groups an object is in.
func (s *sidebar) revealObject(n *treeNode) {
	if scope, ok := n.scopeOf(); ok {
		if g := s.arrangement.groups[scope.key()]; g != nil {
			g.reveal(n.member())
		}
	}
}

// regrouped shows a change of groups and stores it.
func (s *sidebar) regrouped(scope groupScope) {
	s.stale = true
	rowType := "database"
	if scope.of != "" {
		rowType = strings.ToLower(string(scope.of))
	} else if s.workspace.databaseType(scope.at) == "mongodb" {
		rowType = "mongo-db"
	}
	request := map[string]any{"scope": scope.key(), "layout": s.groupsIn(scope).stored(rowType)}
	s.workspace.background.run(func() func() {
		err := s.workspace.core.call("groups.saveDatabases", request, new(any))
		return func() { s.workspace.report(err) }
	})
}

// regroups reports whether a database or an object can be dragged to a place: in a group, or
// on what the groups are in to take it out of one. Databases have an order of their own, so
// they go before and after others too.
func (s *sidebar) regroups(source, target *treeNode, where ui.TreeDrop) bool {
	if source == target || source.kind != databaseNode && source.kind != objectNode || s.search.query != "" {
		return false
	}
	scope, ok := source.scopeOf()
	if over, known := target.scopeOf(); !ok || !known || over != scope {
		return false
	}
	g := s.arrangement.groups[scope.key()]
	if g == nil || g.hidden || len(g.Groups) == 0 {
		return false
	}
	switch target.kind {
	case databaseGroupNode:
		return where == ui.TreeDropInside || scope.of == ""
	case connectionNode, groupNode:
		return where == ui.TreeDropInside
	case databaseNode:
		return where != ui.TreeDropInside
	}
	return false
}

// regroup moves a row that was let go where regroups allows it.
func (s *sidebar) regroup(source, target *treeNode, where ui.TreeDrop) {
	scope, _ := source.scopeOf()
	g, name, beside := s.groupsIn(scope), source.member(), target.member()
	switch {
	case target.kind == databaseGroupNode && where == ui.TreeDropInside:
		g.put(name, target.group)
	case target.kind == connectionNode || target.kind == groupNode:
		g.put(name, "")
	default:
		if target.kind == databaseGroupNode {
			beside = target.group
		}
		g.put(name, "") // which also takes in one that was in no group; one beside it has no place
		g.move(name, beside, places[where])
	}
	s.regrouped(scope)
}

func (s *sidebar) groupsIn(scope groupScope) *databaseGroups {
	a, key := &s.arrangement, scope.key()
	if a.groups == nil {
		a.groups = map[string]*databaseGroups{}
	}
	if a.groups[key] == nil {
		a.groups[key] = &databaseGroups{}
	}
	return a.groups[key]
}

// pinItem pins a node or unpins it.
func (s *sidebar) pinItem(menu *ui.MenuItems, n *treeNode) {
	label := "Pin"
	if s.isPinned(n) {
		label = "Unpin"
	}
	if menu.Item(tr(label)).Icon(lucide.Pin).Clicked() {
		ui.After(func() { s.togglePin(n) })
	}
}

// moveItem moves a database or an object to a group, and with an object all that are chosen
// with it.
func (s *sidebar) moveItem(menu *ui.MenuItems, n *treeNode) {
	if _, ok := n.scopeOf(); !ok {
		return
	}
	menu.Sub(trIn("connectionGroup.moveToGroup", "Move to Group"), func(moves *ui.MenuItems) {
		moves.RowHeight(24)
		moves.FontSize(13)
		s.moveEntries(moves, n, "")
	}).Icon(lucide.FolderInput)
}

// moveEntries are the groups moveItem offers, named after prefix where the menu has no
// submenu of their own.
func (s *sidebar) moveEntries(moves *ui.MenuItems, n *treeNode, prefix string) {
	scope, ok := n.scopeOf()
	if !ok {
		return
	}
	nodes := s.sameKind(n, func(other *treeNode) bool { of, ok := other.scopeOf(); return ok && of == scope })
	names := make([]string, len(nodes))
	for i, node := range nodes {
		names[i] = node.member()
	}
	g := s.arrangement.groups[scope.key()]
	if g != nil {
		into := func(group string) {
			ui.After(func() {
				for _, name := range names {
					g.put(name, group)
				}
				s.regrouped(scope)
			})
		}
		for _, path := range g.paths() {
			inside := g.connections(path.id)
			all := !slices.ContainsFunc(names, func(name string) bool { return !slices.Contains(inside, name) })
			if moves.Item(prefix + strings.Join(path.names, " / ")).Icon(lucide.FolderOpen).Disabled(all).Clicked() {
				into(path.id)
			}
		}
		grouped := slices.ContainsFunc(names, func(name string) bool { _, _, in := g.find(name); return in != "" })
		if grouped && moves.Item(prefix+tr("Remove from Group")).Icon(lucide.FolderInput).Clicked() {
			into("")
		}
		if len(g.Groups) > 0 {
			moves.Separator()
		}
	}
	if moves.Item(prefix + tr("New Group and Move In")).Icon(lucide.FolderPlus).Clicked() {
		ui.After(func() {
			s.arrangement.form = &databaseGroupForm{scope: scope, title: "New Group and Move In", members: names}
		})
	}
}

// groupsItems are for the node the groups are in.
func (s *sidebar) groupsItems(menu *ui.MenuItems, n *treeNode) {
	scope, ok := n.scopeOf()
	if !ok {
		return
	}
	if menu.Item(tr("New Group")).Icon(lucide.FolderPlus).Clicked() {
		ui.After(func() { s.arrangement.form = &databaseGroupForm{scope: scope, title: "New Group"} })
	}
	g := s.arrangement.groups[scope.key()]
	if g == nil || len(g.Groups)+len(g.Order) == 0 {
		return
	}
	label := "Hide Groups"
	if g.hidden {
		label = "Show Groups"
	}
	if menu.Item(tr(label)).Icon(lucide.FolderInput).Clicked() {
		ui.After(func() { g.hidden = !g.hidden; s.regrouped(scope) })
	}
}

func (s *sidebar) declareDatabaseGroupMenu(row ui.Box, n *treeNode) {
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		if s.selected != n {
			s.selected = n
			ui.Canvas().RequestFrame()
		}
		menu.RowHeight(24)
		menu.FontSize(13)
		scope, _ := n.scopeOf()
		form := databaseGroupForm{scope: scope, group: n.group}
		if menu.Item(tr("New Subgroup")).Icon(lucide.FolderPlus).Clicked() {
			form.title = "New Subgroup"
			ui.After(func() { s.arrangement.form = &form })
		}
		if menu.Item(tr("Rename Group")).Icon(lucide.Pencil).Keys(0, "f2").Clicked() {
			ui.After(func() { s.renameDatabaseGroup(n) })
		}
		if menu.Item(tr("Delete Group")).Icon(lucide.Trash2).Keys(0, "delete").Destructive().Clicked() {
			ui.After(func() { s.arrangement.deleting = n })
		}
	})
}

func (s *sidebar) renameDatabaseGroup(n *treeNode) {
	scope, _ := n.scopeOf()
	s.arrangement.form = &databaseGroupForm{scope: scope, group: n.group, title: "Rename Group", name: n.label, renames: true}
}

func (s *sidebar) toggleDatabaseGroup(n *treeNode) {
	scope, _ := n.scopeOf()
	g := s.groupsIn(scope)
	if n.expanded {
		g.collapse(n.group, true)
	} else {
		g.group(n.group).Collapsed = false
	}
	s.regrouped(scope)
}

// databaseGroupForm asks for the name of a group.
type databaseGroupForm struct {
	scope   groupScope
	group   string   // it is in, or that is renamed
	members []string // go into it
	title   string
	name    string
	renames bool
}

func (s *sidebar) declareDatabaseGroupForm() {
	s.declareDatabaseGroupDeletion()
	form := s.arrangement.form
	if form == nil {
		return
	}
	ui.Key("database group")
	action := "New Group"
	if form.renames {
		action = "Rename"
	}
	cancel, confirmed := false, false
	name := strings.TrimSpace(form.name)
	dismissed, closed := dialog{title: tr(form.title), width: 400}.declare(func() {
		confirmed = lineField(&form.name, "Group name", tr("Group name")).AutoFocus().Submitted()
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		confirmed = enabled(textButton(tr(action), primaryButton, nil), name != "").Clicked() || confirmed
	})
	if confirmed && name != "" {
		s.arrangement.form = nil
		ui.After(func() { s.finishDatabaseGroup(form, name) })
	} else if cancel || dismissed || closed {
		s.arrangement.form = nil
	}
}

func (s *sidebar) finishDatabaseGroup(form *databaseGroupForm, name string) {
	g := s.groupsIn(form.scope)
	if form.renames {
		if group := g.group(form.group); group != nil {
			group.Name = name
		}
	} else {
		id := g.create(name, form.group)
		g.hidden = false
		for _, name := range form.members {
			g.put(name, id)
		}
		if root := s.connectionRoot(form.scope.at.ConnectionID); root != nil && form.scope.of == "" {
			root.expanded = root.expanded || root.loaded
		}
	}
	s.regrouped(form.scope)
}

func (s *sidebar) declareDatabaseGroupDeletion() {
	n := s.arrangement.deleting
	if n == nil {
		return
	}
	cancelID := dialogPart("delete database group", "cancel")
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: tr("Delete Group"), icon: &lucide.TriangleAlert, danger: true, width: 440, focus: cancelID}.declare(func() {
		ui.Column().FillWidth().PadY(16).Children(func() {
			ui.Wrap(trf(`Delete group "%s"? Its members return to the object list; the database is untouched.`, n.label)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		confirmed = textButton(tr("Delete Group"), dangerButton, nil).Clicked()
	})
	if confirmed {
		ui.After(func() {
			scope, _ := n.scopeOf()
			s.groupsIn(scope).dissolve(n.group)
			s.regrouped(scope)
			s.workspace.toast("Group deleted")
		})
	}
	if confirmed || cancel || dismissed || closed {
		s.arrangement.deleting = nil
	}
}

// declarePin marks a row that is pinned.
func (s *sidebar) declarePin(n *treeNode) {
	if !s.isPinned(n) {
		return
	}
	ui.Slot().Size(12, 12).Shrink(0).Draw(func(d *ui.DrawContext) {
		d.Canvas.DrawIcon(lucide.PinBody, d.Rect, primaryInk)
		d.Canvas.DrawIcon(lucide.Pin, d.Rect, primaryInk)
	})
}

// defaultItem makes a database the one its connection opens, or none.
func (s *sidebar) defaultItem(menu *ui.MenuItems, n *treeNode) {
	label, database := "Set as Default Database", &n.at.Database
	if n.standard {
		label, database = "Clear Default Database", nil
	}
	if menu.Item(tr(label)).Icon(lucide.Database).Clicked() {
		ui.After(func() { s.setDefaultDatabase(n.at.ConnectionID, database) })
	}
}

func (s *sidebar) setDefaultDatabase(connectionID string, database *string) {
	w := s.workspace
	w.background.run(func() func() {
		var changed connection
		err := w.core.call("connections.setDatabase", map[string]any{"id": connectionID, "database": database}, &changed)
		return func() {
			if err != nil {
				w.toaster.Show(trf("Failed to save connection: %s", err.Error()), "", ui.ToastError)
				return
			}
			s.contents.accept(changed)
			w.putConnection(changed)
			if root := s.connectionRoot(connectionID); root != nil && root.loaded {
				s.contents.refresh(root)
			}
			s.stale = true
		}
	})
}
