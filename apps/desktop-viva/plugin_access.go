package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// readsData is the permission with which a plugin may ask for the data of a connection.
const readsData = "host.data:read"

// pluginAccess is what the chosen plugin may reach besides its own pages.
type pluginAccess struct {
	of      string // the ID of the plugin
	tools   *pluginTools
	looking bool
	failure string
	grants  []pluginGrant
}

// pluginTools are those that a plugin has for the assistant.
type pluginTools struct {
	Tools []struct {
		Name        string `json:"name"`
		Description string `json:"description"`
		ReadOnly    bool   `json:"readOnly"`
	} `json:"tools"`
	Open []struct {
		Name string `json:"name"`
	} `json:"openConnections"`
}

// pluginGrant is a connection whose data a plugin may read.
type pluginGrant struct {
	ID   string `json:"connectionId"`
	Name string `json:"connectionName"` // none once it was deleted
}

func (w *workspace) declareAccess(plugin *plugin) {
	a, m := &w.plugins.access, &plugin.Manifest
	reads := slices.Contains(m.Permissions, readsData)
	if a.of != m.ID {
		*a = pluginAccess{of: m.ID}
		if reads {
			w.changeGrants("plugins.grants", map[string]any{"id": m.ID}, "%s")
		}
	}
	if m.Entrypoints.Backend != nil {
		ui.Column().FillWidth().Pad(16).Gap(12).Radius(8).Border(1, hairline).Children(func() { w.declareToolAccess(plugin) })
	}
	if !reads {
		return
	}
	ui.Column().FillWidth().Pad(16).Gap(12).Radius(8).Border(1, hairline).Children(func() {
		accessHead("Data access", "Connections this plugin may read with read-only queries. The plugin asks you the first time it needs a connection; you can revoke access here at any time.")
		if len(a.grants) == 0 {
			ui.Text(tr("No connection has been granted yet.")).FontSize(12).Color(mutedInk)
		}
		for _, grant := range a.grants {
			ui.Key(grant.ID)
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				name := grant.Name
				if name == "" {
					name = trf("Deleted connection (%s)", grant.ID)
				}
				ui.Text(name).FontSize(12).Color(ink).Ellipsis().Basis(0).Grow(1)
				if messageButton("Revoke", outlineButton, &lucide.X).Clicked() {
					w.changeGrants("plugins.grant", map[string]any{"id": m.ID, "connection": grant.ID, "granted": false}, "Could not revoke access: %s")
				}
			})
		}
	})
}

func accessHead(label, about string) {
	ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
		settingLabel(label)
		ui.Wrap(tr(about)).FontSize(12).LineHeight(20).Color(mutedInk).FillWidth()
	})
}

func (w *workspace) declareToolAccess(plugin *plugin) {
	a := &w.plugins.access
	ui.Row().FillWidth().Gap(12).Items(ui.Start).Children(func() {
		accessHead("Built-in AI tools", "Off by default: the DBX AI assistant (Agent mode) can call this plugin's tools on its open connections only while this switch is on. Tools that are not declared read-only still ask for your approval before every call.")
		on := plugin.AITools
		if settingSwitch("Built-in AI tools", &on, 32, 18).Changed() {
			w.allowTools(plugin, on)
		}
	})
	ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		if enabled(messageButton("Show tools", outlineButton, nil), !a.looking).Clicked() {
			w.lookAtTools(plugin.Manifest.ID)
		}
		ui.Text(tr("Starts the plugin if it is not running.")).FontSize(11).Color(mutedInk)
	})
	switch {
	case a.looking:
		turning(14, mutedInk)
	case a.failure != "":
		pluginNotice(trf("Could not list tools: %s", a.failure), lucide.TriangleAlert, warning)
	case a.tools == nil:
	case len(a.tools.Tools) == 0:
		ui.Text(tr("This plugin does not provide AI tools.")).FontSize(12).Color(mutedInk)
	default:
		names := make([]string, len(a.tools.Open))
		for i, connection := range a.tools.Open {
			names[i] = connection.Name
		}
		about := tr("No connection of this plugin is open. Open one before asking the AI to use these tools.")
		if len(names) > 0 {
			about = trf("The AI would use these open connections: %s", strings.Join(names, ", "))
		}
		ui.Wrap(about).FontSize(11).LineHeight(16).Color(mutedInk).FillWidth()
		for _, tool := range a.tools.Tools {
			ui.Key(tool.Name)
			ui.Row().FillWidth().Gap(8).Items(ui.Start).Children(func() {
				ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
					ui.Text(tool.Name).FontSize(12).Mono().Color(ink).Ellipsis()
					if tool.Description != "" {
						ui.Wrap(tool.Description).FontSize(11).LineHeight(16).Color(mutedInk).FillWidth()
					}
				})
				if tool.ReadOnly {
					pluginBadge(tr("Read-only"), mutedInk)
				} else {
					pluginBadge(tr("Needs approval"), warning)
				}
			})
		}
	}
}

func (w *workspace) allowTools(plugin *plugin, on bool) {
	w.background.run(func() func() {
		err := w.core.call("plugins.allowTools", map[string]any{"id": plugin.Manifest.ID, "enabled": on}, new(any))
		return func() {
			if err != nil {
				w.toaster.Show(trf("Could not save the setting: %s", err.Error()), "", ui.ToastError)
				return
			}
			plugin.AITools = on
		}
	})
}

func (w *workspace) lookAtTools(id string) {
	a := &w.plugins.access
	a.looking = true
	w.background.run(func() func() {
		var tools pluginTools
		err := w.core.call("plugins.tools", map[string]string{"id": id}, &tools)
		return func() {
			if a.of != id {
				return
			}
			a.looking, a.failure, a.tools = false, "", &tools
			if err != nil {
				a.failure = err.Error()
			}
		}
	})
}

// changeGrants asks for the connections that a plugin may read, or changes them.
func (w *workspace) changeGrants(method string, change map[string]any, failed string) {
	a := &w.plugins.access
	w.background.run(func() func() {
		var grants []pluginGrant
		err := w.core.call(method, change, &grants)
		return func() {
			if err != nil {
				w.toaster.Show(trf(failed, err.Error()), "", ui.ToastError)
			} else if a.of == change["id"] {
				a.grants = grants
			}
		}
	})
}
