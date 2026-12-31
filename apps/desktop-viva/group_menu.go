package main

import (
	"fmt"
	"strings"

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
		item := func(name string, icon gfx.Icon) ui.MenuItem { return menu.Item(name).Icon(icon) }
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
		do(item("Copy Name", lucide.Copy).Keys(ui.Primary, "c"), func() { _ = ui.SetClipboardText(n.label) })
		do(item("Expand All", lucide.ChevronsDown), func() { s.groups.layout.collapse(n.group, false); s.arranged() })
		do(item("Collapse All", lucide.ChevronsUp), func() { s.groups.layout.collapse(n.group, true); n.close(); s.arranged() })
		menu.Separator()
		do(item("New Connection", lucide.Plus), s.workspace.newConnection) // the group is selected
		do(item("New Group...", lucide.FolderPlus), func() { s.createGroup(n.group) })
		opening, closing := s.connectionsOf(n, false), s.connectionsOf(n, true)
		do(item(fmt.Sprintf("Open Connections in Group (%d)", len(opening)), lucide.Plug).Disabled(len(opening) == 0), func() {
			s.groups.layout.collapse(n.group, false)
			s.arranged()
			for _, root := range opening {
				s.contents.open(root, nil)
			}
		})
		do(item(fmt.Sprintf("Close Connections in Group (%d)", len(closing)), lucide.Unplug).Disabled(len(closing) == 0), func() {
			for _, root := range closing {
				s.contents.disconnect(root)
			}
			s.stale = true
		})
		menu.Separator()
		do(item("Rename Group", lucide.Pencil).Keys(0, "f2"), func() { s.renameGroup(n) })
		menu.Sub("Color", func(colors *ui.MenuItems) {
			colors.RowHeight(24)
			colors.FontSize(13)
			group := s.groups.layout.group(n.group)
			for _, color := range connectionColors {
				chosen := group != nil && strings.EqualFold(group.Color, color.value)
				if colors.Item(color.name).Icon(colorDots[color.name]).Checked(chosen).Clicked() && group != nil {
					ui.After(func() { group.Color = color.value; s.arranged() })
				}
			}
		}).Icon(lucide.Palette)
		menu.Separator()
		do(item("Delete Group", lucide.Trash2).Keys(0, "delete").Destructive(), func() { s.askDeleteGroup(n) })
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

// declareManagement is the part of a connection's menu that arranges connections.
func (s *sidebar) declareManagement(menu *ui.MenuItems, n *treeNode) {
	menu.RowHeight(24)
	menu.FontSize(13)
	id := n.at.ConnectionID
	_, _, in := s.groups.layout.find(id)
	into := func(name string, icon gfx.Icon, group string) {
		if menu.Item("Move to Group · " + name).Icon(icon).Disabled(group == in).Clicked() {
			ui.After(func() { s.putInGroup(id, group) })
		}
	}
	paths := s.groups.layout.paths()
	for _, path := range paths {
		into(strings.Join(path.names, " / "), lucide.FolderOpen, path.id)
	}
	if in != "" {
		into("Ungrouped", lucide.FolderInput, "")
	}
	name := "Move to New Group"
	if len(paths) > 0 {
		name = "Move to Group · New Group..."
	}
	if menu.Item(name).Icon(lucide.FolderPlus).Clicked() {
		ui.After(func() { s.groups.moving = &newGroupQuestion{connection: id} })
	}
	if menu.Item("Duplicate Connection").Icon(lucide.CopyPlus).Clicked() {
		ui.After(func() { s.duplicate(id) })
	}
}

// duplicate adds a copy of a connection to the group it is in.
func (s *sidebar) duplicate(id string) {
	w := s.workspace
	w.background.run(func() func() {
		var copied connection
		err := w.core.call("connections.duplicate", connectionRef{id}, &copied)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			w.putConnection(copied)
			_, _, group := s.groups.layout.find(id)
			s.putInGroup(copied.ID, group)
			w.toaster.Show("Connection duplicated", "", ui.ToastSuccess)
		}
	})
}

// newGroupQuestion asks for the name of a group to move a connection to.
type newGroupQuestion struct {
	connection string
	name       string
}

func (s *sidebar) declareNewGroupQuestion() {
	asked := s.groups.moving
	if asked == nil {
		return
	}
	ui.Key("move to a new group")
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: "New Group", width: 400}.declare(func() {
		confirmed = lineField(&asked.name, "Group name", "Group name").AutoFocus().Submitted()
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		confirmed = enabled(textButton("New Group", primaryButton, nil), strings.TrimSpace(asked.name) != "").Clicked() || confirmed
	})
	if name := strings.TrimSpace(asked.name); confirmed && name != "" {
		s.groups.moving = nil
		ui.After(func() { s.putInGroup(asked.connection, s.groups.layout.create(name, "")) })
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
	dismissed, closed := dialog{title: "Delete Group", width: 400, focus: cancelID}.declare(func() {
		paragraph(fmt.Sprintf(`Delete group "%s" and all of its subgroups? Choose below whether to also delete the connections inside.`, asked.node.label))
		ui.Row().FillWidth().MarginTop(16).PadX(12).PadY(8).Gap(8).Items(ui.Start).Radius(6).Border(1, hairline).Children(func() {
			box := ui.Checkbox(&asked.connections, "Also delete all connections").Size(16, 16).Shrink(0).MarginTop(2).Disabled(asked.running)
			ui.Wrap("Also delete all connections inside the selected groups and their subgroups").FontSize(14).LineHeight(20).Color(ink).Basis(0).Grow(1).LabelFor(box.N().ID)
		})
	}, func() {
		ui.Spacer()
		cancel = enabled(textButton("Cancel", outlineButton, nil).Hit(cancelID, "Cancel"), !asked.running).Clicked()
		confirmed = enabled(textButton("Delete Group", dangerButton, nil), !asked.running).Clicked()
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
				w.toaster.Show("Group deleted", "", ui.ToastSuccess)
			}
			s.arranged()
			w.report(err)
		}
	})
}
