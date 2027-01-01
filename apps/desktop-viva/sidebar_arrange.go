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

// The user can pin what is in a connection, and put its databases in groups. Both only
// change how the tree shows, and are stored as the web client does (pinnedItems.ts and
// tableVGroup.ts).

// databaseGroups are the groups of the databases of a connection. An entry that is no
// group is the name of a database.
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

// databaseGroupsKey is the key the groups of a connection are stored under.
func databaseGroupsKey(connectionID string) string {
	return strings.Join([]string{connectionID, "database-vgroups", "", ""}, "\x00")
}

// treeArrangement is how the user arranged what is in the connections.
type treeArrangement struct {
	databases map[string]*databaseGroups // by the ID of the connection
	pins      map[pinned]int             // the place of each among what is pinned
	pinsOf    []string                   // what pins were made of
	form      *databaseGroupForm
	deleting  *treeNode
}

func (w *workspace) loadDatabaseGroups() error {
	var stored map[string]storedDatabaseGroups
	if err := w.core.call("groups.databases", struct{}{}, &stored); err != nil {
		return err
	}
	a := &w.sidebar.arrangement
	a.databases = map[string]*databaseGroups{}
	for key, groups := range stored {
		if id, _, _ := strings.Cut(key, "\x00"); key == databaseGroupsKey(id) {
			a.databases[id] = groups.groups()
		}
	}
	w.sidebar.stale = true
	return nil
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
	if n.kind == connectionNode {
		if g := s.arrangement.databases[n.at.ConnectionID]; g != nil && !g.hidden && len(g.Groups)+len(g.Order) > 0 {
			return s.grouped(g, n.children)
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

// grouped puts the databases among nodes in their groups. The others stay where they are.
func (s *sidebar) grouped(g *databaseGroups, nodes []*treeNode) []*treeNode {
	databases := map[string]*treeNode{}
	first := -1
	for i, node := range nodes {
		if node.kind == databaseNode {
			databases[node.at.Database] = node
			if first < 0 {
				first = i
			}
		}
	}
	at := target{}
	if len(nodes) > 0 {
		at.ConnectionID = nodes[0].at.ConnectionID
	}
	if g.nodes == nil {
		g.nodes = map[string]*treeNode{}
	}
	var level func(entries []layoutEntry) []*treeNode
	level = func(entries []layoutEntry) []*treeNode {
		var rows []*treeNode
		for _, entry := range entries {
			if group := g.group(entry.ID); entry.Type == groupEntry && group != nil {
				node := g.nodes[entry.ID]
				if node == nil {
					node = &treeNode{kind: databaseGroupNode, group: entry.ID, loaded: true, at: at}
					s.contents.number([]*treeNode{node})
					g.nodes[entry.ID] = node
				}
				node.label, node.expanded, node.children = group.Name, !group.Collapsed, level(entry.Children)
				rows = append(rows, node)
			} else if node := databases[entry.ID]; node != nil {
				rows = append(rows, node)
				delete(databases, entry.ID)
			}
		}
		return rows
	}
	arranged := level(g.Order)
	rows := slices.Clone(nodes[:max(first, 0)])
	rows = append(rows, arranged...)
	for _, node := range nodes[max(first, 0):] {
		if node.kind != databaseNode || databases[node.at.Database] == node {
			rows = append(rows, node)
		}
	}
	return rows
}

// revealDatabase unfolds the groups a database is in.
func (s *sidebar) revealDatabase(at target) {
	if g := s.arrangement.databases[at.ConnectionID]; g != nil && at.Database != "" {
		g.reveal(at.Database)
	}
}

// databasesArranged shows a change of the groups of a connection and stores it.
func (s *sidebar) databasesArranged(connectionID string) {
	s.stale = true
	rowType := "database"
	if s.workspace.databaseType(target{ConnectionID: connectionID}) == "mongodb" {
		rowType = "mongo-db"
	}
	request := map[string]any{"scope": databaseGroupsKey(connectionID), "layout": s.arrangement.databases[connectionID].stored(rowType)}
	s.workspace.background.run(func() func() {
		err := s.workspace.core.call("groups.saveDatabases", request, new(any))
		return func() { s.workspace.report(err) }
	})
}

func (s *sidebar) databaseGroups(connectionID string) *databaseGroups {
	a := &s.arrangement
	if a.databases == nil {
		a.databases = map[string]*databaseGroups{}
	}
	if a.databases[connectionID] == nil {
		a.databases[connectionID] = &databaseGroups{}
	}
	return a.databases[connectionID]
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

// moveItem moves a database to a group.
func (s *sidebar) moveItem(menu *ui.MenuItems, n *treeNode) {
	id, name := n.at.ConnectionID, n.at.Database
	menu.Sub(trIn("connectionGroup.moveToGroup", "Move to Group"), func(moves *ui.MenuItems) {
		moves.RowHeight(24)
		moves.FontSize(13)
		g := s.arrangement.databases[id]
		in := ""
		if g != nil {
			_, _, in = g.find(name)
			for _, path := range g.paths() {
				inside := path.id == in || slices.Contains(g.connections(path.id), name)
				if moves.Item(strings.Join(path.names, " / ")).Icon(lucide.FolderOpen).Disabled(inside).Clicked() {
					ui.After(func() { g.put(name, path.id); s.databasesArranged(id) })
				}
			}
			if in != "" && moves.Item(tr("Remove from Group")).Icon(lucide.FolderInput).Clicked() {
				ui.After(func() { g.put(name, ""); s.databasesArranged(id) })
			}
			if len(g.Groups) > 0 {
				moves.Separator()
			}
		}
		if moves.Item(tr("New Group and Move In")).Icon(lucide.FolderPlus).Clicked() {
			ui.After(func() {
				s.arrangement.form = &databaseGroupForm{connection: id, title: "New Group and Move In", database: name}
			})
		}
	}).Icon(lucide.FolderInput)
}

// groupsItems are for the connection the groups are in.
func (s *sidebar) groupsItems(menu *ui.MenuItems, connectionID string) {
	if menu.Item(tr("New Group")).Icon(lucide.FolderPlus).Clicked() {
		ui.After(func() { s.arrangement.form = &databaseGroupForm{connection: connectionID, title: "New Group"} })
	}
	g := s.arrangement.databases[connectionID]
	if g == nil || len(g.Groups)+len(g.Order) == 0 {
		return
	}
	label := "Hide Groups"
	if g.hidden {
		label = "Show Groups"
	}
	if menu.Item(tr(label)).Icon(lucide.FolderInput).Clicked() {
		ui.After(func() { g.hidden = !g.hidden; s.databasesArranged(connectionID) })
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
		form := databaseGroupForm{connection: n.at.ConnectionID, group: n.group}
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
	s.arrangement.form = &databaseGroupForm{connection: n.at.ConnectionID, group: n.group, title: "Rename Group", name: n.label, renames: true}
}

func (s *sidebar) toggleDatabaseGroup(n *treeNode) {
	g := s.arrangement.databases[n.at.ConnectionID]
	if n.expanded {
		g.collapse(n.group, true)
	} else {
		g.group(n.group).Collapsed = false
	}
	s.databasesArranged(n.at.ConnectionID)
}

// databaseGroupForm asks for the name of a group.
type databaseGroupForm struct {
	connection string
	group      string // it is in, or that is renamed
	database   string // goes into it
	title      string
	name       string
	renames    bool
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
	g := s.databaseGroups(form.connection)
	if form.renames {
		if group := g.group(form.group); group != nil {
			group.Name = name
		}
	} else {
		id := g.create(name, form.group)
		g.hidden = false
		if form.database != "" {
			g.put(form.database, id)
		}
		if root := s.connectionRoot(form.connection); root != nil {
			root.expanded = root.expanded || root.loaded
		}
	}
	s.databasesArranged(form.connection)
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
			s.arrangement.databases[n.at.ConnectionID].dissolve(n.group)
			s.databasesArranged(n.at.ConnectionID)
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
