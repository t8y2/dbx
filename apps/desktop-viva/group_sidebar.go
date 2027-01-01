package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// connectionGroups are the groups the sidebar has the connections in.
type connectionGroups struct {
	layout  connectionLayout
	pins    []string             // the IDs of what is pinned, in the order it was
	nodes   map[string]*treeNode // of the groups, by their ID
	colors  map[string]string    // that connections have of their group, by their ID
	saving  bool
	cloning bool
	stale   bool // the layout changed since it was last saved

	renaming  *treeNode
	returning *treeNode // renamed, whose row gets the keyboard back
	name      string
	nameID    gfx.ID // the field with the name, once it has had the keyboard

	deleting *groupDeletion
	moving   *newGroupQuestion
	menu     bool // where to move the chosen connections
}

type storedGroups struct {
	Layout *connectionLayout `json:"layout"`
	Pins   []string          `json:"pins"`
}

// loadGroups reads the groups as they were last arranged.
func (w *workspace) loadGroups() error {
	var stored storedGroups
	if err := w.core.call("groups.load", struct{}{}, &stored); err != nil {
		return err
	}
	w.sidebar.takeGroups(stored)
	return nil
}

func (s *sidebar) takeGroups(stored storedGroups) {
	s.groups.layout = connectionLayout{}
	if stored.Layout != nil {
		s.groups.layout = *stored.Layout
	}
	s.groups.pins, s.stale = stored.Pins, true
}

// arranged shows a change of the groups and saves it.
func (s *sidebar) arranged() {
	s.stale = true
	if s.groups.stale = true; !s.groups.saving {
		s.saveGroups()
	}
}

// saveGroups writes the layout. One that changes meanwhile is written after it.
func (s *sidebar) saveGroups() {
	g := &s.groups
	g.saving, g.stale = true, false
	layout := connectionLayout{Groups: append([]connectionGroup{}, g.layout.Groups...), Order: cloneEntries(g.layout.Order)}
	s.workspace.background.run(func() func() {
		err := s.workspace.core.call("groups.save", map[string]any{"layout": layout}, new(any))
		return func() {
			s.workspace.report(err)
			if g.saving = false; g.stale {
				s.saveGroups()
			}
		}
	})
}

func cloneEntries(entries []layoutEntry) []layoutEntry {
	clone := append([]layoutEntry{}, entries...)
	for i := range clone {
		clone[i].Children = cloneEntries(clone[i].Children)
	}
	return clone
}

func (s *sidebar) pin(pinned bool, ids ...string) {
	s.groups.pins = slices.DeleteFunc(s.groups.pins, func(pin string) bool { return slices.Contains(ids, pin) })
	if pinned {
		s.groups.pins = append(s.groups.pins, ids...)
	}
	s.stale = true
	s.workspace.background.run(func() func() {
		err := s.workspace.core.call("groups.pin", map[string]any{"ids": ids, "pinned": pinned}, new(any))
		return func() { s.workspace.report(err) }
	})
}

// showNotes shows the notes of the connections in the sidebar, or hides them.
func (w *workspace) showNotes(show bool) {
	wanted := prefs
	wanted.ConnectionNotes = show
	patch := settingsPatch{Editor: wanted.changed(prefs)}
	if len(patch.Editor) == 0 {
		return
	}
	w.usePreferences(wanted)
	w.sidebar.stale = true
	w.background.run(func() func() {
		err := w.core.updateSettings(patch)
		return func() { w.report(err) }
	})
}

// arrange makes the first levels of the tree: the connections in their groups, in the
// order and selection the search row asks for.
func (s *sidebar) arrange() []*treeNode {
	g := &s.groups
	ids := make([]string, len(s.contents.roots))
	roots := make(map[string]*treeNode, len(ids))
	for i, root := range s.contents.roots {
		ids[i] = root.at.ConnectionID
		roots[ids[i]] = root
		root.comment = ""
		if c := s.workspace.connection(ids[i]); c != nil && prefs.ConnectionNotes {
			root.comment = c.Note
		}
	}
	g.layout.reconcile(ids)
	g.colors = map[string]string{}
	before := g.nodes
	g.nodes = map[string]*treeNode{}
	var level func(entries []layoutEntry, color string) []*treeNode
	level = func(entries []layoutEntry, color string) []*treeNode {
		var nodes []*treeNode
		for _, entry := range entries {
			if root := roots[entry.ID]; root != nil {
				g.colors[entry.ID] = color
				if !s.activeOnly || s.connected(root) {
					nodes = append(nodes, root)
				}
				continue
			}
			group := g.layout.group(entry.ID)
			node := before[entry.ID]
			if node == nil {
				node = &treeNode{kind: connectionGroupNode, group: entry.ID, loaded: true}
				s.contents.number([]*treeNode{node})
			}
			g.nodes[entry.ID] = node
			node.label, node.expanded = group.Name, !group.Collapsed
			node.children = level(entry.Children, firstText(group.Color, color))
			if !s.activeOnly || len(node.children) > 0 {
				nodes = append(nodes, node)
			}
		}
		return s.sorted(nodes)
	}
	return level(g.layout.Order, "")
}

// sorted puts pinned groups first. Sorted by name, connections and groups are so among
// themselves, and each stays where one of its kind was.
func (s *sidebar) sorted(nodes []*treeNode) []*treeNode {
	rank := func(n *treeNode) int {
		if i := slices.Index(s.groups.pins, n.group); i >= 0 && n.kind == connectionGroupNode {
			return i - len(s.groups.pins)
		}
		return 0
	}
	slices.SortStableFunc(nodes, func(a, b *treeNode) int { return rank(a) - rank(b) })
	if s.order == savedOrder {
		return nodes
	}
	for _, kind := range []nodeKind{connectionNode, connectionGroupNode} {
		var places []int
		var some []*treeNode
		for i, node := range nodes {
			if node.kind == kind {
				places, some = append(places, i), append(some, node)
			}
		}
		slices.SortStableFunc(some, func(a, b *treeNode) int {
			order := strings.Compare(strings.ToLower(a.label), strings.ToLower(b.label))
			if s.order == descendingOrder {
				return -order
			}
			return order
		})
		for i, place := range places {
			nodes[place] = some[i]
		}
	}
	return nodes
}

// holds reports whether a node is in the tree, below a connection or a group.
func (s *sidebar) holds(n *treeNode) bool {
	if n.kind == connectionGroupNode {
		return s.groups.layout.group(n.group) != nil
	}
	return slices.Contains(s.contents.roots, n.connection())
}

// entryID names a connection or a group in the layout.
func (n *treeNode) entryID() string {
	switch n.kind {
	case connectionNode:
		return n.at.ConnectionID
	case connectionGroupNode:
		return n.group
	}
	return ""
}

// toggleGroup opens or closes a group. Closing it closes all that is in it.
func (s *sidebar) toggleGroup(n *treeNode) {
	if n.expanded {
		s.groups.layout.collapse(n.group, true)
		n.close()
	} else {
		s.groups.layout.group(n.group).Collapsed = false
	}
	s.arranged()
}

func (s *sidebar) collapseAll() {
	for i := range s.groups.layout.Groups {
		s.groups.layout.Groups[i].Collapsed = true
	}
	for _, root := range s.contents.roots {
		root.close()
	}
	s.arranged()
}

// createGroup adds a group and lets the user name it.
func (s *sidebar) createGroup(parent string) {
	id := s.groups.layout.create(trIn("connectionGroup.newGroupDefault", "New Group"), parent)
	s.field.SetText("")
	s.activeOnly = false
	s.arranged()
	s.arrange() // makes the node
	s.renameGroup(s.groups.nodes[id])
	s.selected, s.shown = s.groups.nodes[id], s.groups.nodes[id]
}

func (s *sidebar) renameGroup(n *treeNode) {
	s.groups.renaming, s.groups.name, s.groups.nameID = n, n.label, gfx.ID{}
}

// finishRename takes the name that was typed, unless it is empty.
func (s *sidebar) finishRename(keep bool) {
	g := &s.groups
	n := g.renaming
	g.renaming = nil
	name := strings.TrimSpace(g.name)
	if group := g.layout.group(n.group); keep && name != "" && group != nil && group.Name != name {
		group.Name = name
		s.arranged()
	}
}

// selectedGroup is the group a new connection goes in: the selected one, or that of
// the selected connection.
func (s *sidebar) selectedGroup() string {
	if s.selected == nil {
		return ""
	}
	if s.selected.kind == connectionGroupNode {
		return s.selected.group
	}
	_, _, group := s.groups.layout.find(s.selected.connection().at.ConnectionID)
	return group
}

func (s *sidebar) putInGroup(group string, connections ...string) {
	for _, id := range connections {
		s.groups.layout.put(id, group)
	}
	s.arranged()
}

// canDrop reports whether a row can be dragged to a place. While the rows are sorted or
// some are left out, their order cannot be seen and only a group takes them.
func (s *sidebar) canDrop(from, to int, where ui.TreeDrop) bool {
	source, target := s.rows[from].node, s.rows[to].node
	if s.regroups(source, target, where) {
		return true
	}
	if source.entryID() == "" || target.entryID() == "" || s.search.query != "" || s.activeOnly {
		return false
	}
	if s.order != savedOrder && where != ui.TreeDropInside {
		return false
	}
	return s.groups.layout.accepts(source.entryID(), target.entryID(), places[where])
}

var places = map[ui.TreeDrop]layoutPlace{ui.TreeDropBefore: placeBefore, ui.TreeDropInside: placeInside, ui.TreeDropAfter: placeAfter}

// followDrag moves a row that was let go on another, and gives the keyboard back to one
// that was renamed.
func (s *sidebar) followDrag() {
	if n := s.groups.returning; n != nil {
		if i := s.rowOf(n); i >= 0 {
			ui.Canvas().RequestFocus(s.tree.RowID(i))
		}
		s.groups.returning = nil
	}
	if move, ok := s.tree.Dropped(); ok {
		from, to := s.rows[move.From].node, s.rows[move.To].node
		if s.regroups(from, to, move.Where) {
			ui.After(func() { s.regroup(from, to, move.Where) })
			return
		}
		source, target := from.entryID(), to.entryID()
		ui.After(func() {
			s.groups.layout.move(source, target, places[move.Where])
			s.arranged()
		})
	}
}

// drawDragged shows the name of the row that is dragged, beside the pointer.
func (s *sidebar) drawDragged(d *ui.DrawContext) {
	row, at, ok := s.tree.DragSource()
	if !ok || row >= len(s.rows) {
		return
	}
	style := gfx.TextStyle{Size: 12, Color: ink}
	label := s.rows[row].node.label
	width := min(d.Canvas.TextWidth(label, 12), 182) + 18
	box := gfx.Rect{X: at.X + 8, Y: at.Y - 12, Width: width, Height: 26}
	d.Canvas.Rounded(box, 4, paper)
	d.Canvas.RoundedBorder(box, 4, 1, hairline, gfx.Color{})
	d.Canvas.Label(label, gfx.Rect{X: box.X + 9, Y: box.Y, Width: width - 18, Height: box.Height}, style)
}
