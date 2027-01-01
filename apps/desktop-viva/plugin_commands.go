package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
)

// The commands of plugins: pluginCommandRegistry.ts. Each opens a page of its plugin.

// pluginCommand is a command, with the plugin it is of.
type pluginCommand struct {
	plugin *plugin
	*pluginContribution
	order int
}

// commandAction is what a command or an entry of a menu does.
type commandAction struct {
	Type      string         `json:"type"`
	Workbench string         `json:"workbench"`
	Reuse     string         `json:"reuse"`
	Context   map[string]any `json:"context"`
	Surface   string         `json:"presentation"` // panels are tabs too, as there is no dock
}

// placement is where a command shows.
type placement struct {
	Location string          `json:"location"`
	Command  string          `json:"command"`
	Order    int             `json:"order"`
	Visible  *bool           `json:"default_visible"`
	When     *pluginRequires `json:"when"`
}

// pluginRequires are conditions that all have to be met.
type pluginRequires struct {
	All []struct {
		Key      string `json:"key"`
		Operator string `json:"operator"`
		Value    any    `json:"value"`
	} `json:"all"`
}

const (
	inPalette = "commandPalette"
	inToolbar = "appToolbar"
)

// met evaluates the conditions. One about something that is not known is not.
func (r *pluginRequires) met(known map[string]string) bool {
	if r == nil {
		return true
	}
	for _, clause := range r.All {
		now, ok := known[clause.Key]
		value, _ := fieldText(clause.Value)
		switch clause.Operator {
		case "equals":
			ok = ok && now == value
		case "notEquals":
			ok = ok && now != value
		default:
			several, _ := clause.Value.([]any)
			ok = ok && slices.ContainsFunc(several, func(one any) bool { text, _ := fieldText(one); return text == now })
		}
		if !ok {
			return false
		}
	}
	return true
}

// commands are those that show in a place, in the order the plugins ask for.
func (s *pluginStore) commands(location string) []pluginCommand {
	var found []pluginCommand
	for _, plugin := range s.installed {
		if !plugin.Compatibility.Compatible {
			continue
		}
		for _, menus := range plugin.Manifest.Contributions {
			for _, at := range menus.Items {
				hidden := at.Location == inToolbar && (at.Visible == nil || !*at.Visible)
				if at.Location != location || hidden || !at.When.met(map[string]string{"surface": location}) {
					continue
				}
				if command := plugin.contribution("command", at.Command); command != nil {
					found = append(found, pluginCommand{plugin, command, at.Order})
				}
			}
		}
	}
	slices.SortStableFunc(found, func(a, b pluginCommand) int {
		return cmp.Or(a.order-b.order, cmp.Compare(a.plugin.Manifest.ID+"."+a.ID, b.plugin.Manifest.ID+"."+b.ID))
	})
	return found
}

// workbenches are the pages of the plugins that no type of connection claims. One that a
// type claims is opened through its connection.
func (s *pluginStore) workbenches() []pluginCommand {
	var found []pluginCommand
	for _, plugin := range s.installed {
		if !plugin.Compatibility.Compatible {
			continue
		}
		claimed := map[string]bool{}
		for _, of := range plugin.Manifest.Contributions {
			if of.Type == "connection-provider" && of.Workbench != "" {
				claimed[of.Workbench] = true
			}
		}
		for i := range plugin.Manifest.Contributions {
			if of := &plugin.Manifest.Contributions[i]; of.Type == "workbench" && !claimed[of.ID] {
				found = append(found, pluginCommand{plugin: plugin, pluginContribution: of})
			}
		}
	}
	return found
}

func (p *plugin) contribution(kind, id string) *pluginContribution {
	for i := range p.Manifest.Contributions {
		if of := &p.Manifest.Contributions[i]; of.Type == kind && of.ID == id {
			return of
		}
	}
	return nil
}

// enabled reports whether a command can run now.
func (c pluginCommand) enabled() bool {
	surface := "tab"
	if c.Action != nil && c.Action.Surface == "panel" {
		surface = "dock"
	}
	return c.Enablement.met(map[string]string{"surface": surface, "connection.state": "none", "readOnly": "false"})
}

// runCommand does what a command says. What a page hands over goes before what is in the
// manifest, and neither chooses the identity of the new page.
func (w *workspace) runCommand(pluginID, id string, given map[string]any) error {
	plugin := w.plugins.plugin(pluginID)
	if plugin == nil || plugin.contribution("command", id) == nil {
		return fmt.Errorf("Unknown command '%s.%s'", pluginID, id)
	}
	command := pluginCommand{plugin: plugin, pluginContribution: plugin.contribution("command", id)}
	switch {
	case command.Action == nil || command.Action.Type != "open-workbench" || plugin.contribution("workbench", command.Action.Workbench) == nil:
		return fmt.Errorf("Command '%s.%s' references missing workbench", pluginID, id)
	case !command.enabled():
		return fmt.Errorf("Command '%s.%s' is disabled by enablement", pluginID, id)
	}
	context := maps.Clone(command.Action.Context)
	if context == nil {
		context = map[string]any{}
	}
	maps.Copy(context, given)
	context["workbenchId"], context["restored"], context["surface"] = randomID(), false, "tab"
	connection, _ := context["connectionId"].(string)
	w.openPluginView(connection, pluginPlace{Plugin: pluginID, Contribution: command.Action.Workbench, Context: context, Title: command.Label, Command: id}, command.Action.Reuse == "new")
	return nil
}

// runs says why a command did not.
func (w *workspace) runs(pluginID, id string) {
	w.report(w.runCommand(pluginID, id, nil))
}

// runCommand runs a command of the page's own plugin.
func (p *pluginView) runCommand(message pageMessage, answer pageAnswer) {
	var wanted struct {
		Command string         `json:"commandId"`
		Context map[string]any `json:"context"`
	}
	if json.Unmarshal(message.Params, &wanted) != nil {
		answer(nil, errors.New("host.executeCommand params must be an object"))
		return
	}
	// As in the web client, the page gets an answer also when the command did not run.
	if err := p.workspace.runCommand(p.of.Plugin, wanted.Command, wanted.Context); err != nil {
		answer(map[string]string{"error": err.Error()}, nil)
		return
	}
	answer(struct{}{}, nil)
}
