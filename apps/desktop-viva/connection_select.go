package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// pickedConnections are those chosen for an action on several.
type pickedConnections struct {
	ids    map[string]bool
	anchor string // where a range starts
	// The press of a click moves the selection, from before to pressed.
	pressed, before *treeNode
}

func (p *pickedConnections) clear() { *p = pickedConnections{} }

func (p *pickedConnections) set(on bool, ids ...string) {
	if p.ids == nil {
		p.ids = map[string]bool{}
	}
	for _, id := range ids {
		if on {
			p.ids[id] = true
		} else {
			delete(p.ids, id)
		}
	}
}

// picked are the chosen connections in the order of the sidebar.
func (s *sidebar) picked() []string {
	return slices.DeleteFunc(s.groups.layout.all(), func(id string) bool { return !s.picks.ids[id] })
}

// actsOn are the connections that an action on one is for: all that are chosen, when it
// is one of them.
func (s *sidebar) actsOn(id string) []string {
	if ids := s.picked(); s.picks.ids[id] && len(ids) > 1 {
		return ids
	}
	return []string{id}
}

// pickWith chooses connections with the keys that select several, and reports whether
// the click was for that.
func (s *sidebar) pickWith(keys gfx.Modifiers, n *treeNode) bool {
	if n.kind != connectionNode || keys&(ui.Primary|gfx.ModifierShift) == 0 {
		return false
	}
	id, was := n.at.ConnectionID, s.selected
	if s.picks.pressed == n {
		was = s.picks.before
	}
	s.picks.pressed, s.picks.before = nil, nil
	if len(s.picks.ids) == 0 && was != nil && was.kind == connectionNode {
		s.picks.anchor = was.at.ConnectionID
		s.picks.set(true, s.picks.anchor)
	}
	if keys&gfx.ModifierShift == 0 {
		s.picks.set(!s.picks.ids[id], id)
		s.picks.anchor = id
		return true
	}
	var shown []string
	for _, row := range s.rows {
		if row.node.kind == connectionNode {
			shown = append(shown, row.node.at.ConnectionID)
		}
	}
	from, to := slices.Index(shown, s.picks.anchor), slices.Index(shown, id)
	if from < 0 {
		from = to
	}
	s.picks.ids = nil
	s.picks.set(true, shown[min(from, to):max(from, to)+1]...)
	return true
}

// pickable are the connections that the box of a row chooses: none for an empty group.
func (s *sidebar) pickable(n *treeNode) []string {
	switch n.kind {
	case connectionGroupNode:
		return s.groups.layout.connections(n.group)
	case connectionNode:
		return []string{n.at.ConnectionID}
	}
	return nil
}

// declarePick is the box at the end of a row that chooses its connection, or all of its
// group. It shows on the row the pointer is on, and on all once one is chosen.
func (s *sidebar) declarePick(n *treeNode) {
	ids := s.pickable(n)
	if len(ids) == 0 {
		return
	}
	name, all := "Select connection", "Deselect connection"
	if n.kind == connectionGroupNode {
		name, all = "Select group", "Deselect group"
	}
	count := 0
	for _, id := range ids {
		if s.picks.ids[id] {
			count++
		}
	}
	icon, tint := lucide.Square, mutedInk.WithAlpha(0.55)
	switch {
	case len(s.picks.ids) == 0:
		tint = gfx.Color{}
	case count > 0 && count == len(ids):
		icon, tint, name = lucide.Check, primaryInk, all
	case count > 0:
		icon, tint = lucide.Minus, primaryInk
	}
	ui.Part("pick")
	button := ui.ButtonBase(tr(name)).Size(16, 16).Shrink(0).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(muted)).TabStop(false)
	button.Children(func() {
		mark := ui.Icon(icon).Size(12, 12).Color(tint).StateFrom(button)
		if len(s.picks.ids) == 0 {
			mark.Hover(ui.Look{}.Color(mutedInk)) // paintPick shows it while the pointer is elsewhere on the row
		}
	})
	if button.Clicked() {
		s.picks.set(count < len(ids), ids...)
		s.picks.anchor = ids[len(ids)-1]
	}
}

// paintPick shows the box of a row that the pointer is on, before any is chosen.
func (s *sidebar) paintPick(canvas *gfx.Canvas, row gfx.Rect, n *treeNode) {
	if len(s.picks.ids) == 0 && len(s.pickable(n)) > 0 {
		canvas.DrawIcon(lucide.Square, gfx.Rect{X: row.X + row.Width - 22, Y: row.Y + (row.Height-12)/2, Width: 12, Height: 12}, mutedInk.WithAlpha(0.55))
	}
}

// declarePickBar is what the bar at the top has while connections are chosen.
func (s *sidebar) declarePickBar(ids []string) {
	ui.Text(tr("CONNECTIONS")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis().Basis(0).Grow(1).MinWidth(0)
	ui.Text(trf("Selected %d", len(ids))).FontSize(11).Color(mutedInk).Shrink(0).MarginSides(0, 4, 0, 6)
	if sidebarButton("New Group", 20, lucide.FolderPlus) {
		ui.After(func() { s.groups.moving = &newGroupQuestion{connections: ids} })
	}
	move := ui.ButtonBase(trIn("connectionGroup.moveToGroup", "Move to Group")).Size(20, 20).Shrink(0).Items(ui.Center).Radius(6).Hover(ui.Look{}.Background(accent)).Tooltip(trIn("connectionGroup.moveToGroup", "Move to Group"))
	move.Children(func() { ui.Icon(lucide.FolderInput).Size(14, 14).Color(mutedInk) })
	if move.Clicked() {
		s.groups.menu = !s.groups.menu
	}
	ui.Menu(move, &s.groups.menu, func(menu *ui.MenuItems) {
		menu.RowHeight(28)
		menu.FontSize(13)
		menu.Align(ui.End)
		into := func(name string, group string) ui.MenuItem {
			item := menu.Item(name)
			if item.Clicked() {
				ui.After(func() { s.putInGroup(group, ids...); s.picks.clear() })
			}
			return item
		}
		paths := s.groups.layout.paths()
		for _, path := range paths {
			into(strings.Repeat("    ", len(path.names)-1)+path.names[len(path.names)-1], path.id).Icon(lucide.FolderOpen)
		}
		if len(paths) > 0 {
			menu.Separator()
		}
		into(trIn("connectionGroup.ungrouped", "Ungrouped"), "")
	})
	if dangerSidebarButton(trf("Delete Selected %d Connections", len(ids)), lucide.Trash2) {
		ui.After(func() { s.workspace.deleteConnections(ids) })
	}
	every := s.groups.layout.all()
	name, icon := "Select all connections", lucide.Minus
	if len(ids) == len(every) {
		name, icon = "Deselect all connections", lucide.Check
	}
	if sidebarButton(name, 20, icon) {
		ui.After(func() { s.picks.set(len(ids) < len(every), every...) })
	}
	if sidebarButton("Exit selection", 20, lucide.X) {
		ui.After(s.picks.clear)
	}
}

func dangerSidebarButton(name string, icon gfx.Icon) bool {
	button := ui.ButtonBase(name).Size(20, 20).Shrink(0).Items(ui.Center).Radius(6).Hover(ui.Look{}.Background(accent)).Tooltip(name)
	button.Children(func() { ui.Icon(icon).Size(14, 14).Color(danger) })
	return button.Clicked()
}
