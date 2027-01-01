package main

import (
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// What plugins add to the menus of connections, tables and routines: pluginContext.ts.

// menuCall is what an entry is about, as the program of the plugin and as its page get it.
type menuCall struct {
	connection string
	about      string // the name of it among the parameters
	what       map[string]any
}

// pluginEntry is an entry that a plugin makes when the menu opens: dynamicContextMenu.ts.
type pluginEntry struct {
	Label    string        `json:"label"`
	Visible  *bool         `json:"visible"`
	Enabled  *bool         `json:"enabled"`
	Checked  *bool         `json:"checked"`
	Action   *menuAction   `json:"action"`
	Children []pluginEntry `json:"children"`

	plugin string
	of     *pluginContribution
}

type menuAction struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	Workbench string `json:"workbench"`
	Reopens   bool   `json:"reopenConnectionOnMissing"`
}

// pluginMenus are the entries the plugins made for the menu that is open.
type pluginMenus struct {
	node     *treeNode
	declared bool // in this paint, so that it is still open
	opening  int
	entries  []pluginEntry
}

const menuPatience = 500 // milliseconds a plugin has to answer

// follow forgets the entries of a menu that has closed. It is called in every paint, before the menus.
func (m *pluginMenus) follow() {
	if !m.declared {
		m.node, m.entries = nil, nil
	}
	m.declared = false
}

// menuOf is the menu of a node that plugins can add to, and what it is about.
func (s *sidebar) menuOf(n *treeNode) (menu string, call menuCall) {
	call = menuCall{connection: n.at.ConnectionID, what: map[string]any{}}
	put := func(key, value string) {
		if value = strings.TrimSpace(value); value != "" {
			call.what[key] = value
		}
	}
	c := s.workspace.connection(n.at.ConnectionID)
	switch {
	case c == nil:
		return "", call
	case n.kind == connectionNode:
		call.about = "connection"
		call.what = map[string]any{"id": c.ID, "dbType": c.DatabaseType, "name": c.Name, "database": c.Database}
		return "connection", call
	case n.kind != objectNode || n.object.Name == "":
		return "", call
	}
	put("connectionId", n.at.ConnectionID)
	put("database", n.at.Database)
	put("schema", n.at.Schema)
	switch n.of {
	case tableKind:
		call.about = "table"
		put("table", n.object.Name)
		return "table", call
	case procedureKind, functionKind:
		call.about = "routine"
		put("routine", n.object.Name)
		put("routineType", map[objectKind]string{procedureKind: "PROCEDURE", functionKind: "FUNCTION"}[n.of])
		put("dbType", c.DatabaseType)
		return "routine", call
	}
	return "", call
}

func (c menuCall) params() map[string]any { return map[string]any{c.about: c.what} }

// pluginItems declares the entries of the plugins in a menu, as one part of it.
func (s *sidebar) pluginItems(menu *ui.MenuItems, n *treeNode) {
	w := s.workspace
	name, call := s.menuOf(n)
	if name == "" {
		return
	}
	m := &w.plugins.menus
	opens := m.node != n
	if m.declared = true; opens {
		m.node, m.entries = n, nil
		m.opening++
	}
	var fixed []pluginEntry
	for _, plugin := range w.plugins.installed {
		if !plugin.Compatibility.Compatible {
			continue
		}
		for i := range plugin.Manifest.Contributions {
			of := &plugin.Manifest.Contributions[i]
			switch {
			case of.Type != "context-menu" || of.Menu != name:
			case !of.Dynamic:
				fixed = append(fixed, pluginEntry{Label: of.Label, plugin: plugin.Manifest.ID, of: of})
			case opens:
				w.askMenu(plugin.Manifest.ID, of, call)
			}
		}
	}
	if len(fixed)+len(m.entries) > 0 {
		menu.Separator()
	}
	for _, entry := range fixed {
		if menu.Item(entry.Label).Icon(lucide.PlugZap).Clicked() {
			ui.After(func() { w.choseEntry(entry, call) })
		}
	}
	w.declareEntries(menu, m.entries, call)
}

func (w *workspace) declareEntries(menu *ui.MenuItems, entries []pluginEntry, call menuCall) {
	for _, entry := range entries {
		if entry.Visible != nil && !*entry.Visible {
			continue
		}
		icon, on := lucide.PlugZap, entry.Enabled == nil || *entry.Enabled
		if entry.Checked != nil && *entry.Checked {
			icon = lucide.Check
		}
		if len(entry.Children) > 0 && on {
			menu.Sub(entry.Label, func(menu *ui.MenuItems) {
				menu.RowHeight(24)
				menu.FontSize(13)
				w.declareEntries(menu, entry.Children, call)
			}).Icon(icon)
		} else if menu.Item(entry.Label).Icon(icon).Disabled(!on || entry.Action == nil).Clicked() {
			ui.After(func() { w.choseMade(entry, call) })
		}
	}
}

// choseEntry does what an entry of the manifest says, or has the program of the plugin do it.
func (w *workspace) choseEntry(entry pluginEntry, call menuCall) {
	if action := entry.of.Action; action != nil {
		w.openFromMenu(entry.plugin, action.Workbench, entry.Label, call)
		return
	}
	w.tellPlugin(entry.plugin, "contextMenu/"+entry.of.ID, call.params(), "")
}

// choseMade does what an entry says that the plugin made.
func (w *workspace) choseMade(entry pluginEntry, call menuCall) {
	if entry.Action.Type == "open-workbench" {
		w.openFromMenu(entry.plugin, entry.Action.Workbench, entry.Label, call)
		return
	}
	params := call.params()
	params["itemId"] = entry.Action.ID
	again := ""
	if entry.Action.Reopens && call.about == "connection" {
		again = call.connection
	}
	w.tellPlugin(entry.plugin, "contextMenu/"+entry.of.ID, params, again)
}

// openFromMenu opens a page on what the menu is of. The page that is there takes it up.
func (w *workspace) openFromMenu(plugin, workbench, label string, call menuCall) {
	if owner := w.plugins.plugin(plugin); owner == nil || owner.contribution("workbench", workbench) == nil {
		w.report(errors.New(trf("Plugin workbench '%s/%s' is unavailable", plugin, workbench)))
		return
	}
	of := pluginPlace{Plugin: plugin, Contribution: workbench, Context: call.what, Title: label}
	if page, there := w.openPluginView(call.connection, of, false); there {
		of.Command = page.of.Command
		page.of = of
		page.load()
	}
}

func (w *workspace) askPlugin(plugin, method string, params any, patience int, answer any) error {
	return w.core.call("plugins.request", map[string]any{
		"plugin": plugin, "method": "backend.invoke", "params": map[string]any{"method": method, "params": params, "timeoutMs": patience},
	}, answer)
}

// tellPlugin has the program of the plugin act, and shows what it says. A connection that it
// does not know is opened again first.
func (w *workspace) tellPlugin(plugin, method string, params map[string]any, reopens string) {
	w.background.run(func() func() {
		var said struct {
			Message any `json:"message"`
		}
		var raw json.RawMessage
		err := w.askPlugin(plugin, method, params, 120_000, &raw)
		if err != nil && reopens != "" && strings.Contains(err.Error(), "Connection is not active") {
			if err = w.core.call("connections.reconnect", connectionRef{reopens}, new(any)); err == nil {
				err = w.askPlugin(plugin, method, params, 120_000, &raw)
			}
		}
		_ = json.Unmarshal(raw, &said) // it need not say anything
		return func() {
			w.noteOpenConnections()
			if w.report(err); err != nil {
				return
			}
			if text, ok := said.Message.(string); ok && strings.TrimSpace(text) != "" {
				w.toaster.Show(text, "", ui.ToastDefault)
			}
		}
	})
}

// askMenu asks a plugin for its entries. One that fails or is slow has none.
func (w *workspace) askMenu(plugin string, of *pluginContribution, call menuCall) {
	m := &w.plugins.menus
	opening := m.opening
	params := call.params()
	params["locale"] = language.Code()
	if c := w.connection(call.connection); c != nil && call.about == "connection" && c.PluginID != "" {
		params["ownerPluginId"] = c.PluginID
	}
	w.background.run(func() func() {
		var made struct {
			Items []pluginEntry `json:"items"`
		}
		err := w.askPlugin(plugin, "contextMenu/resolve/"+of.ID, params, menuPatience, &made)
		return func() {
			if err != nil || m.opening != opening || !sound(made.Items, 24, true) {
				return
			}
			own(made.Items, plugin, of)
			m.entries = append(m.entries, made.Items...)
		}
	})
}

func own(entries []pluginEntry, plugin string, of *pluginContribution) {
	for i := range entries {
		entries[i].plugin, entries[i].of = plugin, of
		own(entries[i].Children, plugin, of)
	}
}

var menuID = regexp.MustCompile(`^[a-zA-Z0-9._:/-]{1,256}$`)

// sound reports whether a menu can show the entries.
func sound(entries []pluginEntry, most int, top bool) bool {
	return len(entries) <= most && !slices.ContainsFunc(entries, func(entry pluginEntry) bool {
		label := strings.TrimSpace(entry.Label)
		action := entry.Action
		return label == "" || len([]rune(label)) > 120 || entry.Children != nil && (!top || action != nil || !sound(entry.Children, 40, false)) ||
			action != nil && !(action.Type == "invoke" && menuID.MatchString(action.ID) || action.Type == "open-workbench" && menuID.MatchString(action.Workbench))
	})
}
