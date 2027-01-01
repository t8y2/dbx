package main

import (
	"encoding/json"
	"slices"

	"github.com/vivaui/viva/ui"
)

// The shortcuts of plugins, as pluginShortcuts.ts of the web client: the commands that
// plugins want in view, and what a plugin without connections shows. They are in a rail
// beside the window, under the tree, or in the toolbar.

const (
	leftTop     = "left-top"
	leftBottom  = "left-bottom"
	rightTop    = "right-top"
	rightBottom = "right-bottom"
	underTree   = "sidebar-bottom"
	beforeTools = "toolbar"
	byCenter    = "plugin-center"
)

// pluginShortcutSettings are editorSettings.pluginShortcuts.
type pluginShortcutSettings struct {
	Enabled       bool     `json:"enabled"`
	SettingsEntry bool     `json:"showSettingsEntry"`
	Position      string   `json:"position"`
	Order         []string `json:"order"`
	Hidden        []string `json:"hiddenPluginIds"`
	ListHeight    float32  `json:"sidebarHeight"` // 0 is as high as the entries, up to five
	ToolbarCount  int      `json:"toolbarCount"`
}

// readPluginShortcutSettings keeps the default of what is not stored or not of its type.
func readPluginShortcutSettings(stored rawSetting) pluginShortcutSettings {
	s := pluginShortcutSettings{Enabled: true, SettingsEntry: true, Position: rightTop, ToolbarCount: 3}
	var fields map[string]json.RawMessage
	_ = json.Unmarshal([]byte(stored), &fields)
	for name, into := range map[string]any{
		"enabled": &s.Enabled, "showSettingsEntry": &s.SettingsEntry, "position": &s.Position, "order": &s.Order,
		"hiddenPluginIds": &s.Hidden, "sidebarHeight": &s.ListHeight, "toolbarCount": &s.ToolbarCount,
	} {
		_ = json.Unmarshal(fields[name], into)
	}
	switch s.Position {
	case leftTop, leftBottom, rightBottom, underTree, beforeTools, byCenter:
	case "left":
		s.Position = leftTop
	default:
		s.Position = rightTop
	}
	s.ToolbarCount = min(max(s.ToolbarCount, 0), 10)
	return s
}

func (w *workspace) pluginShortcutSettings() pluginShortcutSettings {
	return readPluginShortcutSettings(prefs.PluginShortcuts)
}

// changePluginShortcuts changes them after this paint.
func (w *workspace) changePluginShortcuts(change func(*pluginShortcutSettings)) {
	ui.After(func() { w.storePluginShortcuts(change) })
}

// storePluginShortcuts changes them between paints.
func (w *workspace) storePluginShortcuts(change func(*pluginShortcutSettings)) {
	w.changePreferences(func(p *preferences) {
		s := readPluginShortcutSettings(p.PluginShortcuts)
		change(&s)
		stored, _ := json.Marshal(s)
		p.PluginShortcuts = rawSetting(stored)
	})
}

// showPlugin puts the shortcuts of a plugin in view, or takes them out.
func (w *workspace) showPlugin(id string, shown bool) {
	w.changePluginShortcuts(func(s *pluginShortcutSettings) {
		s.Hidden = slices.DeleteFunc(slices.Clone(s.Hidden), func(hidden string) bool { return hidden == id })
		if !shown {
			s.Hidden = append(s.Hidden, id)
		}
	})
}

type shortcutKind string

const (
	commandShortcut   shortcutKind = "command"
	workbenchShortcut shortcutKind = "workbench"
	filesShortcut     shortcutKind = "filesystem"
)

type pluginShortcut struct {
	id                  string // the same as the web client stores in the order
	kind                shortcutKind
	target, label, icon string
	workbench, root     string // what a command opens, and where files start
	plugin              *plugin
	disabled            bool
}

// shortcuts are those of all plugins: collectPluginShortcuts.
func (s *pluginStore) shortcuts() []pluginShortcut {
	var found []pluginShortcut
	add := func(plugin *plugin, kind shortcutKind, of *pluginContribution) *pluginShortcut {
		id, _ := json.Marshal([]string{plugin.Manifest.ID, string(kind), of.ID})
		if slices.ContainsFunc(found, func(other pluginShortcut) bool { return other.id == string(id) }) {
			return nil
		}
		found = append(found, pluginShortcut{id: string(id), kind: kind, target: of.ID, label: of.Label, icon: firstText(of.Icon, plugin.Manifest.Icon), plugin: plugin})
		return &found[len(found)-1]
	}
	addCommand := func(command pluginCommand) {
		if command.Action == nil || command.plugin.contribution("workbench", command.Action.Workbench) == nil {
			return
		}
		if entry := add(command.plugin, commandShortcut, command.pluginContribution); entry != nil {
			entry.workbench, entry.disabled = command.Action.Workbench, !command.enabled()
		}
	}
	for _, command := range s.commands(inToolbar) {
		addCommand(command)
	}
	has := func(plugin *plugin, kind string) bool {
		return slices.ContainsFunc(plugin.Manifest.Contributions, func(c pluginContribution) bool { return c.Type == kind })
	}
	for _, plugin := range s.installed {
		// The workbenches of a plugin with connections are opened from those.
		if !plugin.Compatibility.Compatible || has(plugin, "connection-provider") {
			continue
		}
		for i := range plugin.Manifest.Contributions {
			of := &plugin.Manifest.Contributions[i]
			if of.Type != "workbench" {
				continue
			}
			switch command := plugin.commandFor(of.ID); {
			case command == nil:
				add(plugin, workbenchShortcut, of)
			case !plugin.inBar(command.ID): // a rule about the bar is not bypassed here
				addCommand(pluginCommand{plugin: plugin, pluginContribution: command})
			}
		}
	}
	for _, plugin := range s.installed {
		if !plugin.Compatibility.Compatible || has(plugin, "connection-provider") || has(plugin, "command") {
			continue
		}
		for i := range plugin.Manifest.Contributions {
			if of := &plugin.Manifest.Contributions[i]; of.Type == "filesystem-provider" {
				if entry := add(plugin, filesShortcut, of); entry != nil {
					entry.root = of.Root
				}
			}
		}
	}
	return found
}

// commandFor is the first command that opens a workbench.
func (p *plugin) commandFor(workbench string) *pluginContribution {
	for i := range p.Manifest.Contributions {
		if of := &p.Manifest.Contributions[i]; of.Type == "command" && of.Action != nil && of.Action.Type == "open-workbench" && of.Action.Workbench == workbench {
			return of
		}
	}
	return nil
}

// inBar reports whether the manifest says something about the command and the bar.
func (p *plugin) inBar(command string) bool {
	return slices.ContainsFunc(p.Manifest.Contributions, func(c pluginContribution) bool {
		return c.Type == "menus" && slices.ContainsFunc(c.Items, func(at placement) bool { return at.Location == inToolbar && at.Command == command })
	})
}

// shortcutsShown are the shortcuts in the order the user gave them: all of them, and those
// of the plugins that are not hidden.
func (w *workspace) shortcutsShown(s pluginShortcutSettings) (all, shown []pluginShortcut) {
	all = w.plugins.shortcuts()
	place := func(entry pluginShortcut) int {
		if i := slices.Index(s.Order, entry.id); i >= 0 {
			return i
		}
		return len(s.Order)
	}
	slices.SortStableFunc(all, func(a, b pluginShortcut) int { return place(a) - place(b) })
	w.plugins.shortcutBar.shown = w.plugins.shortcutBar.shown[:0]
	for _, entry := range all {
		if !slices.Contains(s.Hidden, entry.plugin.Manifest.ID) {
			shown = append(shown, entry)
			w.plugins.shortcutBar.shown = append(w.plugins.shortcutBar.shown, entry.id)
		}
	}
	return all, shown
}

// moveShortcut puts one of the shortcuts in view beside another. Those out of view keep
// their places.
func moveShortcut(order, shown []string, source, target string, after bool) []string {
	if source == target || !slices.Contains(shown, source) || !slices.Contains(shown, target) {
		return order
	}
	moved := slices.DeleteFunc(slices.Clone(shown), func(id string) bool { return id == source })
	at := slices.Index(moved, target)
	if after {
		at++
	}
	moved = slices.Insert(moved, at, source)
	complete := slices.Clone(order)
	for _, id := range shown {
		if !slices.Contains(complete, id) {
			complete = append(complete, id)
		}
	}
	next := 0
	for i, id := range complete {
		if slices.Contains(shown, id) {
			complete[i] = moved[next]
			next++
		}
	}
	return complete
}

func (w *workspace) openShortcut(entry pluginShortcut) {
	id := entry.plugin.Manifest.ID
	switch entry.kind {
	case commandShortcut:
		w.runs(id, entry.target)
	case workbenchShortcut:
		w.openPluginView("", pluginPlace{Plugin: id, Contribution: entry.target, Context: map[string]any{"workbenchId": randomID()}, Title: entry.label}, false)
	case filesShortcut:
		w.openFiles("", filesPlace{Plugin: id, Provider: entry.target, URI: entry.root})
	}
}

// shortcutActive reports whether the page in view is what the shortcut opens.
func (w *workspace) shortcutActive(entry pluginShortcut) bool {
	if w.aside() {
		return false
	}
	switch page := w.page().(type) {
	case *filesPage:
		return entry.kind == filesShortcut && page.of.Plugin == entry.plugin.Manifest.ID && page.of.Provider == entry.target
	case *pluginView:
		if page.of.Plugin != entry.plugin.Manifest.ID {
			return false
		}
		if entry.kind == commandShortcut {
			return page.of.Contribution == entry.workbench && page.of.Command == entry.target
		}
		return entry.kind == workbenchShortcut && page.of.Contribution == entry.target
	}
	return false
}

// openShortcutSettings is the button that every place of the shortcuts can have.
func (w *workspace) openShortcutSettings() { w.openPlugins(pluginSettings) }

// shortcutTitle is the name of a place of the shortcuts.
func shortcutTitle(position string) string {
	names := map[string]string{
		leftTop: "Left · Top first", leftBottom: "Left · Bottom first", rightTop: "Right · Top first", rightBottom: "Right · Bottom first",
		underTree: "Connection tree bottom", byCenter: "Beside Plugin Center (dropdown)", beforeTools: "Before Update (floating)",
	}
	return tr(names[position])
}
