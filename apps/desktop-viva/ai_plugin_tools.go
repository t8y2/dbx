package main

import (
	"cmp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const pluginDatabase = "plugin"

// mostToolConnections is how many connections of plugins the core takes:
// MAX_OPEN_CONNECTIONS of plugin_tools.rs.
const mostToolConnections = 8

// toolConnection is a connection of a plugin that a chat uses or may use.
type toolConnection struct {
	id, name, plugin string
	open             bool // and its tools are for the assistant
}

// toolConnections are those with tools for the assistant, in the order in which the core
// takes them, and after them those that the chat has and that are closed by now.
func (w *workspace) toolConnections(c *aiChat) []toolConnection {
	var found []toolConnection
	for i := range w.connections {
		connection := &w.connections[i]
		if connection.DatabaseType != pluginDatabase {
			continue
		}
		plugin := w.plugins.plugin(connection.PluginID)
		usable := plugin != nil && plugin.AITools && slices.Contains(w.open, connection.ID)
		if usable || slices.Contains(c.plugins, connection.ID) {
			found = append(found, toolConnection{connection.ID, connection.Name, connection.PluginID, usable})
		}
	}
	slices.SortFunc(found, func(a, b toolConnection) int {
		if a.open != b.open {
			if a.open {
				return -1
			}
			return 1
		}
		return cmp.Or(cmp.Compare(a.plugin, b.plugin), cmp.Compare(a.name, b.name), cmp.Compare(a.id, b.id))
	})
	return found
}

// toolTargets are the connections of plugins whose tools a question at a target may use. A
// connection of a plugin that the chat is about is always one, and the only one.
func (w *workspace) toolTargets(c *aiChat, at target) []string {
	if w.databaseType(at) == pluginDatabase {
		return []string{at.ConnectionID}
	}
	return append([]string{}, c.plugins...)
}

// declarePluginTools chooses the connections of plugins that the chat may use. It is there
// once one is open.
func (p *aiPanel) declarePluginTools(w *workspace) {
	c := w.chat()
	opened := slices.ContainsFunc(w.connections, func(connection connection) bool {
		return connection.DatabaseType == pluginDatabase && slices.Contains(w.open, connection.ID)
	})
	if c.mode != agentMode || w.connection(c.at.ConnectionID) == nil || !opened && len(c.plugins) == 0 {
		return
	}
	if w.databaseType(c.at) == pluginDatabase {
		enabled(menuChip(tr("Plugin tools"), func() { ui.Icon(lucide.Plug).Size(12, 12).Shrink(0).Color(mutedInk) }), false).Tooltip(tr("Follows the target connection"))
		return
	}
	all := w.toolConnections(c)
	var used, closed, over []string
	for _, connection := range all {
		switch {
		case !slices.Contains(c.plugins, connection.id):
		case !connection.open:
			closed = append(closed, connection.name)
		case len(used) == mostToolConnections:
			over = append(over, connection.name)
		default:
			used = append(used, connection.name)
		}
	}
	label, about := tr("Plugin tools"), tr("The assistant will not use any plugin connection")
	if len(used) > 0 {
		label, about = label+" · "+strings.Join(used, ", "), trf("Available in this conversation: %s", strings.Join(used, ", "))
	}
	button := menuChip(label, func() { ui.Icon(lucide.Plug).Size(12, 12).Shrink(0).Color(mutedInk) }).Tooltip(about)
	if button.Clicked() {
		p.choosesTools = !p.choosesTools
	}
	ui.Popover(button, &p.choosesTools, ui.PopoverSpec{Width: 288, Align: ui.Start, Offset: 4, Padding: 6, Instant: true, Radius: 6}, func() {
		note := func(text string, tint gfx.Color) {
			ui.Wrap(text).FontSize(11).LineHeight(16).Color(tint).FillWidth().PadX(8).PadY(2)
		}
		ui.Text(tr("Plugin tools (this conversation)")).FontSize(12).Weight(gfx.WeightMedium).Color(ink).PadX(8).PadY(4)
		note(tr("Checked plugin connections become extra targets for this conversation: the assistant can call tools on them in addition to the database target. Unchecked connections are never used."), mutedInk)
		ui.Scroll().FillWidth().MaxHeight(256).Children(func() {
			for _, connection := range all {
				ui.Key(connection.id)
				on := slices.Contains(c.plugins, connection.id)
				row := ui.ToggleBase(&on, connection.name).FillWidth().Height(30).PadX(8).Gap(8).Radius(4).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
				row.Children(func() {
					tickBox(on)
					ui.Text(connection.name).FontSize(12).Color(ink).Ellipsis().Basis(0).Grow(1)
					if connection.open {
						ui.Text(tr("Connected")).FontSize(10).Color(mutedInk)
					} else {
						ui.Text(tr("Disconnected")).FontSize(10).Color(warning)
					}
				})
				if row.Changed() {
					w.attachPlugin(c, connection.id, on)
				}
			}
		})
		if len(all) == 0 {
			note(tr("No open plugin offers built-in AI tools. Enable Built-in AI tools for the plugin in Plugin Center → Installed."), mutedInk)
		}
		if len(closed) > 0 {
			note(trf("%d attached connections are not open and take no effect until reopened.", len(closed)), warning)
		}
		if len(over) > 0 {
			note(trf("At most 8 plugin connections take effect at a time. Not used this time: %s.", strings.Join(over, ", ")), warning)
		}
		note(tr("Open a plugin connection and enable Built-in AI tools in Plugin Center → Installed to see it here."), mutedInk)
	})
}

// attachPlugin adds a connection of a plugin to a chat, or takes it away.
func (w *workspace) attachPlugin(c *aiChat, id string, on bool) {
	c.plugins = slices.DeleteFunc(slices.Clone(c.plugins), func(other string) bool { return other == id })
	if on {
		c.plugins = append(c.plugins, id)
	}
	w.keepChat(c)
}
