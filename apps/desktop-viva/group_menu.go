package main

import (
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

var colorDots = map[string]gfx.Icon{
	"No color": lucide.DotNone, "Green": lucide.DotGreen, "Yellow": lucide.DotYellow, "Orange": lucide.DotOrange,
	"Red": lucide.DotRed, "Blue": lucide.DotBlue, "Purple": lucide.DotPurple,
}

func (s *sidebar) declareGroupMenu(row ui.Box, n *treeNode) {
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		if s.selected != n {
			s.selected = n
			ui.Canvas().RequestFrame()
		}
		menu.RowHeight(24)
		menu.FontSize(13)
		item := func(name string, icon gfx.Icon) ui.MenuItem { return menu.Item(tr(name)).Icon(icon) }
		do := func(item ui.MenuItem, act func()) {
			if item.Clicked() {
				ui.After(act)
			}
		}
		pinned, pin := false, "Pin"
		for _, id := range s.groups.pins {
			if id == n.group {
				pinned, pin = true, "Unpin"
			}
		}
		do(item(pin, lucide.Pin), func() { s.pin(!pinned, n.group) })
		do(item("Copy Name", lucide.Copy).Keys(ui.Primary, "c"), func() { _ = app.SetClipboardText(n.label) })
		do(item("Expand All", lucide.ChevronsDown), func() { s.groups.layout.collapse(n.group, false); s.arranged() })
		do(item("Collapse All", lucide.ChevronsUp), func() { s.groups.layout.collapse(n.group, true); n.close(); s.arranged() })
		menu.Separator()
		do(item("New Connection", lucide.Plus), s.workspace.newConnection) // the group is selected
		do(item("New Group...", lucide.FolderPlus), func() { s.createGroup(n.group) })
		opening, closing := s.connectionsOf(n, false), s.connectionsOf(n, true)
		do(item(trf("Open Connections in Group (%d)", len(opening)), lucide.Plug).Disabled(len(opening) == 0), func() {
			s.groups.layout.collapse(n.group, false)
			s.arranged()
			for _, root := range opening {
				s.contents.open(root, nil)
			}
		})
		do(item(trf("Close Connections in Group (%d)", len(closing)), lucide.Unplug).Disabled(len(closing) == 0), func() {
			for _, root := range closing {
				s.contents.disconnect(root)
			}
			s.stale = true
		})
		if ids := s.groups.layout.connections(n.group); len(ids) > 1 {
			do(item(trf("Test connections (%d)", len(ids)), lucide.Activity), func() { s.workspace.testConnections(ids) })
		}
		menu.Separator()
		do(item("Rename Group", lucide.Pencil).Keys(0, "f2"), func() { s.renameGroup(n) })
		menu.Sub(tr("Color"), func(colors *ui.MenuItems) {
			colors.RowHeight(24)
			colors.FontSize(13)
			group := s.groups.layout.group(n.group)
			for _, color := range connectionColors {
				chosen := group != nil && strings.EqualFold(group.Color, color.value)
				if colors.Item(tr(color.name)).Icon(colorDots[color.name]).Checked(chosen).Clicked() && group != nil {
					ui.After(func() { group.Color = color.value; s.arranged() })
				}
			}
		}).Icon(lucide.Palette)
		do(item("Clone group", lucide.CopyPlus).Disabled(s.groups.cloning), func() { s.cloneGroup(n) })
		menu.Separator()
		do(item("Delete Group", lucide.Trash2).Keys(0, "delete").Destructive(), func() { s.askDeleteGroup(n) })
	})
}

// cloneGroup copies all connections in a group, and in those in it, to one new group.
func (s *sidebar) cloneGroup(n *treeNode) {
	layout, w := &s.groups.layout, s.workspace
	group := layout.group(n.group)
	if group == nil || s.groups.cloning {
		return
	}
	s.groups.cloning = true
	taken := func(name string) bool {
		return slices.ContainsFunc(layout.Groups, func(g connectionGroup) bool { return g.Name == name })
	}
	name := group.Name + " (Copy)"
	for i := 2; taken(name); i++ {
		name = fmt.Sprintf("%s (Copy %d)", group.Name, i)
	}
	_, _, parent := layout.find(n.group)
	ids := layout.connections(n.group)
	w.background.run(func() func() {
		var copies []connection
		var err error
		for _, id := range ids {
			var copied connection
			if err = w.core.call("connections.duplicate", connectionRef{id}, &copied); err != nil {
				break
			}
			copies = append(copies, copied)
		}
		return func() {
			s.groups.cloning = false
			if err == nil || len(copies) > 0 { // what was copied before a failure is kept
				into := layout.create(name, parent)
				for _, copied := range copies {
					w.putConnection(copied)
					layout.put(copied.ID, into)
				}
				s.arranged()
			}
			if err != nil {
				w.report(err)
				return
			}
			w.toaster.Show(trf("Group cloned with %d connections", len(copies)), "", ui.ToastSuccess)
		}
	})
}

// connectionsOf are the connections in a group that are open, or those that are not.
func (s *sidebar) connectionsOf(n *treeNode, open bool) []*treeNode {
	var found []*treeNode
	for _, id := range s.groups.layout.connections(n.group) {
		if root := s.connectionRoot(id); root != nil && s.connected(root) == open {
			found = append(found, root)
		}
	}
	return found
}

// declareManagement is the part of the menu that arranges connections: the one of the
// row, or all that are chosen with it.
func (s *sidebar) declareManagement(menu *ui.MenuItems, n *treeNode) {
	menu.RowHeight(24)
	menu.FontSize(13)
	ids := s.actsOn(n.at.ConnectionID)
	inside := func(group string) bool {
		return !slices.ContainsFunc(ids, func(id string) bool { _, _, in := s.groups.layout.find(id); return in != group })
	}
	into := func(name string, icon gfx.Icon, group string) {
		if menu.Item(trf("Move to Group · %s", name)).Icon(icon).Disabled(inside(group)).Clicked() {
			ui.After(func() { s.putInGroup(group, ids...); s.picks.clear() })
		}
	}
	paths := s.groups.layout.paths()
	for _, path := range paths {
		into(strings.Join(path.names, " / "), lucide.FolderOpen, path.id)
	}
	if !inside("") {
		into(trIn("connectionGroup.ungrouped", "Ungrouped"), lucide.FolderInput, "")
	}
	name := "Move to New Group"
	if len(paths) > 0 {
		name = "Move to Group · New Group..."
	}
	if menu.Item(tr(name)).Icon(lucide.FolderPlus).Clicked() {
		ui.After(func() { s.groups.moving = &newGroupQuestion{connections: ids} })
	}
	if len(ids) == 1 && n.loaded && slices.ContainsFunc(n.children, func(child *treeNode) bool { return child.kind == databaseNode }) {
		s.groupsItems(menu, n)
	}
	if len(ids) == 1 {
		s.fileItems(menu, n.at.ConnectionID)
	}
	if menu.Item(ofSeveral("Duplicate Connection", "Duplicate Selected %d Connections", len(ids))).Icon(lucide.CopyPlus).Clicked() {
		ui.After(func() { s.duplicate(ids) })
	}
}

func ofSeveral(one, several string, n int) string {
	if n > 1 {
		return trf(several, n)
	}
	return tr(one)
}

// duplicate adds copies of connections, each to the group of the one it is of.
func (s *sidebar) duplicate(ids []string) {
	w := s.workspace
	w.background.run(func() func() {
		var err error
		copies := map[string]connection{}
		for _, id := range ids {
			var copied connection
			if err = w.core.call("connections.duplicate", connectionRef{id}, &copied); err != nil {
				break
			}
			copies[id] = copied
		}
		return func() {
			for _, id := range ids {
				if copied, ok := copies[id]; ok {
					w.putConnection(copied)
					_, _, group := s.groups.layout.find(id)
					s.putInGroup(group, copied.ID)
				}
			}
			if err != nil {
				w.report(err)
				return
			}
			w.toaster.Show(ofSeveral("Connection duplicated", "%d connections duplicated", len(ids)), "", ui.ToastSuccess)
		}
	})
}

// newGroupQuestion asks for the name of a group to move connections to.
type newGroupQuestion struct {
	connections []string
	name        string
}

func (s *sidebar) declareNewGroupQuestion() {
	asked := s.groups.moving
	if asked == nil {
		return
	}
	ui.Key("move to a new group")
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: tr("New Group"), width: 400}.declare(func() {
		confirmed = lineField(&asked.name, "Group name", tr("Group name")).AutoFocus().Submitted()
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		confirmed = enabled(textButton(tr("New Group"), primaryButton, nil), strings.TrimSpace(asked.name) != "").Clicked() || confirmed
	})
	if name := strings.TrimSpace(asked.name); confirmed && name != "" {
		s.groups.moving = nil
		ui.After(func() {
			s.putInGroup(s.groups.layout.create(name, ""), asked.connections...)
			s.picks.clear()
		})
	} else if cancel || dismissed || closed {
		s.groups.moving = nil
	}
}

// groupDeletion asks whether to delete a group, and its connections with it.
type groupDeletion struct {
	node        *treeNode
	connections bool
	running     bool
}

func (s *sidebar) askDeleteGroup(n *treeNode) { s.groups.deleting = &groupDeletion{node: n} }

func (s *sidebar) declareGroupDeletion() {
	asked := s.groups.deleting
	if asked == nil {
		return
	}
	ui.Key("delete group")
	ui.Part("cancel")
	cancelID := ui.ID()
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: tr("Delete Group"), width: 400, focus: cancelID}.declare(func() {
		paragraph(trf(`Delete group "%s" and all of its subgroups? Choose below whether to also delete the connections inside.`, asked.node.label))
		ui.Row().FillWidth().MarginTop(16).PadX(12).PadY(8).Gap(8).Items(ui.Start).Radius(6).Border(1, hairline).Children(func() {
			box := ui.Checkbox(&asked.connections, tr("Also delete all connections")).Size(16, 16).Shrink(0).MarginTop(2).Disabled(asked.running)
			ui.Wrap(tr("Also delete all connections inside the selected groups and their subgroups")).FontSize(14).LineHeight(20).Color(ink).Basis(0).Grow(1).LabelFor(box.N().ID)
		})
	}, func() {
		ui.Spacer()
		cancel = enabled(textButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")), !asked.running).Clicked()
		confirmed = enabled(textButton(tr("Delete Group"), dangerButton, nil), !asked.running).Clicked()
	})
	switch {
	case confirmed:
		ui.After(func() { s.deleteGroup(asked) })
	case (cancel || dismissed || closed) && !asked.running:
		s.groups.deleting = nil
	}
}

func (s *sidebar) deleteGroup(asked *groupDeletion) {
	w := s.workspace
	asked.running = true
	var connections []string
	if asked.connections {
		connections = s.groups.layout.connections(asked.node.group)
	}
	w.background.run(func() func() {
		var err error
		gone := 0
		for _, id := range connections {
			if err = w.core.deleteConnection(id); err != nil {
				break
			}
			gone++
		}
		return func() {
			s.groups.deleting = nil
			for _, id := range connections[:gone] {
				w.forgetConnection(id)
				s.groups.layout.remove(id)
			}
			if err == nil {
				if s.selected == asked.node {
					s.selected = nil
				}
				s.pin(false, append(s.groups.layout.within(asked.node.group), asked.node.group)...)
				s.groups.layout.dissolve(asked.node.group)
				w.toaster.Show(tr("Group deleted"), "", ui.ToastSuccess)
			}
			s.arranged()
			w.report(err)
		}
	})
}
