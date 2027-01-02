package main

// The capability tab (McpCapabilityBrowser.vue and McpCapabilitiesPanel.vue): which tools
// MCP clients are offered. A switch only edits the allowlist of the draft, and what is on
// is worked out by the web client's rules (js/mcp.ts).

import (
	"encoding/json"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type mcpCapabilities struct {
	catalog json.RawMessage // of the MCP server, which does not change while it runs
	// about has the description the server gives each tool.
	about       map[string]string
	reading     bool
	failure     string
	category    string
	search      string
	onlyEnabled bool
	open        []string // the toolsets that show their tools
	advanced    bool
	typed       string // an entry of the allowlist
	categories  mcpCached[[]mcpCategory]
	custom      mcpCached[[]string]
}

type mcpCategory struct {
	ID       string       `json:"id"`
	Toolsets []mcpToolset `json:"toolsets"`
}

type mcpToolset struct {
	ID          string   `json:"id"`
	State       string   `json:"state"`
	Levels      []string `json:"levels"`
	Connections int      `json:"connections"` // it applies to, or -1 for none of any
	Tools       []struct {
		Name    string `json:"name"`
		Allowed bool   `json:"allowed"`
	} `json:"tools"`
}

func (t *mcpToolset) enabled() (count int) {
	for _, tool := range t.Tools {
		if tool.Allowed {
			count++
		}
	}
	return count
}

func (t *mcpToolset) names() []string {
	names := make([]string, len(t.Tools))
	for i, tool := range t.Tools {
		names[i] = tool.Name
	}
	return names
}

type mcpWords struct{ title, about string }

var mcpCategoryNames = map[string]mcpWords{
	"database":   {"Databases", "Query data, manage sessions and transactions, browse object structures and run Redis commands."},
	"nacos":      {"Nacos", "Manage configurations, services and instances."},
	"consul":     {"Consul", "Manage KV entries, discover services and view health status."},
	"mq":         {"Message queues", "Read and send messages."},
	"salesforce": {"Salesforce", "Look up identity and work with data."},
	"dbx":        {"DBX shared", "Capabilities shared across products: connection discovery, workbench integration, connection management, and plugin discovery and invocation."},
	"other":      {"Other capabilities", "View and configure toolsets that have not been categorized yet."},
}

var mcpToolsetNames = map[string]mcpWords{
	"core.discovery":    {"Discovery & context", "List connections and databases, and fetch schema context for the model."},
	"sql.query":         {"SQL query", "Run queries and scripts. Each statement's risk is classified per call."},
	"sql.session":       {"Sessions & transactions", "Pin a session across calls and control transactions."},
	"sql.schema":        {"Schema objects", "Browse tables, columns, and routine source."},
	"redis":             {"Redis commands", "Run Redis commands."},
	"mq":                {"Read and send messages", "Peek and send Kafka, RocketMQ, and RabbitMQ messages."},
	"salesforce":        {"Identity and data operations", "Identify the current user and write single records."},
	"workbench":         {"Workbench", "Open tables and show query results inside DBX."},
	"admin.connections": {"Connection management", "Add, duplicate, and remove DBX connections."},
	"plugin.router":     {"Plugin discovery and invocation", "Discover plugin tools on demand and call them through one router."},
	"nacos.config":      {"Configuration management", "Read, search, publish and delete Nacos configurations by namespace."},
	"nacos.service":     {"Service management", "List services and instances; bring instances online/offline or change weights."},
	"consul.kv":         {"KV management", "List, read, write and delete Consul KV keys with compare-and-set."},
	"consul.service":    {"Service discovery and health", "Catalog services and nodes, service health, maintenance mode."},
}

// toolsetTitle is what a toolset is called; one of a newer server is shown by its ID.
func toolsetTitle(id string) string {
	if words, known := mcpToolsetNames[id]; known {
		return tr(words.title)
	}
	return id
}

func (w *workspace) readMCPCatalog() {
	c := &w.settings.mcp.tools
	if c.catalog != nil || c.reading {
		return
	}
	c.reading, c.failure = true, ""
	w.background.run(func() func() {
		var catalog json.RawMessage
		var described struct {
			Toolsets []struct {
				Tools []struct{ Name, Description string }
			}
		}
		err := w.core.call("mcp.tools", struct{}{}, &catalog)
		if err == nil {
			err = json.Unmarshal(catalog, &described)
		}
		return func() {
			c.reading = false
			if err != nil {
				c.failure = err.Error()
				return
			}
			c.catalog, c.about = catalog, map[string]string{}
			for _, toolset := range described.Toolsets {
				for _, tool := range toolset.Tools {
					c.about[tool.Name] = tool.Description
				}
			}
		}
	})
}

func (w *workspace) switchTools(tools []string, on bool) {
	p := &w.settings.mcp
	var allowed []string
	err := w.core.mcpScript("toggleTools", map[string]any{"catalog": p.tools.catalog, "allowed": p.draft.AllowedToolNames, "tools": tools, "enabled": on}, &allowed)
	if err != nil {
		w.report(err)
		return
	}
	p.draft.AllowedToolNames = orEmpty(allowed)
}

func (w *workspace) declareMCPCapabilities() {
	p := &w.settings.mcp
	c := &p.tools
	if c.catalog == nil {
		if c.failure != "" {
			mcpNotice(danger, func() {
				mcpNote(c.failure)
				if textButton(tr("Retry"), outlineButton, nil).Clicked() {
					ui.After(w.readMCPCatalog)
				}
			})
			return
		}
		ui.After(w.readMCPCatalog)
		mcpNote(tr("Loading..."))
		return
	}
	connections := orEmpty(p.connections)
	categories, err := c.categories.ask(w.core, "catalog", map[string]any{"catalog": c.catalog, "allowed": p.draft.AllowedToolNames, "connections": connections})
	if err != nil {
		mcpNote(err.Error())
		return
	}
	if c.category == "" {
		c.category = "database"
	}
	ui.Row().FillWidth().Shrink(0).Gap(12).Items(ui.Center).Children(func() {
		search := "Search categories, capabilities, plugins or tools…"
		ui.TextField(&c.search, tr(search), tr(search)).Icon(lucide.Search).Basis(0).Grow(1).Height(36).FontSize(14)
		ui.Checkbox(&c.onlyEnabled, tr("Only show enabled")).FontSize(13)
	})
	query := strings.ToLower(strings.TrimSpace(c.search))
	ui.Row().FillWidth().Shrink(0).Gap(16).Items(ui.Start).Children(func() {
		ui.Column().Width(180).Shrink(0).Pad(8).Gap(2).Radius(8).Border(1, hairline).Children(func() {
			ui.Text(tr("Built-in capabilities")).FontSize(12).Weight(gfx.WeightSemibold).Color(ink)
			for _, category := range *categories {
				name := mcpCategoryNames[category.ID].title
				item := ui.ButtonBase(tr(name)).Height(32).FillWidth().PadX(8).Gap(8).Items(ui.Center).Radius(6).Focus(focusLook()).Hover(ui.Look{}.Background(muted))
				if category.ID == c.category && query == "" {
					item.Background(muted)
				}
				item.Children(func() {
					ui.Text(tr(name)).FontSize(13).Weight(gfx.WeightMedium).Color(ink).Ellipsis().MinWidth(0)
					ui.Spacer()
					ui.Text(trf("%d", len(category.Toolsets))).FontSize(12).Color(mutedInk)
				})
				if item.Clicked() {
					c.category, c.search = category.ID, ""
				}
			}
		})
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(12).Children(func() {
			for _, category := range *categories {
				if query == "" && category.ID == c.category {
					w.declareMCPCategory(category)
				}
				if query == "" {
					continue
				}
				for _, toolset := range category.Toolsets {
					if toolset.matches(query) {
						w.declareMCPToolset(toolset, query)
					}
				}
			}
		})
	})
	w.declareMCPAdvanced()
}

// matches reports whether the toolset or one of its tools has query in its name.
func (t *mcpToolset) matches(query string) bool {
	return strings.Contains(strings.ToLower(toolsetTitle(t.ID)+" "+t.ID), query) ||
		slices.ContainsFunc(t.names(), func(name string) bool { return strings.Contains(name, query) })
}

func (w *workspace) declareMCPCategory(category mcpCategory) {
	p := &w.settings.mcp
	var names []string
	total, enabledTools := 0, 0
	for _, toolset := range category.Toolsets {
		names = append(names, toolset.names()...)
		total, enabledTools = total+len(toolset.Tools), enabledTools+toolset.enabled()
	}
	words := mcpCategoryNames[category.ID]
	ui.Column().FillWidth().Shrink(0).Gap(6).Children(func() {
		ui.Text(tr(words.title)).FontSize(16).LineHeight(22).Weight(gfx.WeightSemibold).Color(ink)
		mcpNote(tr(words.about))
		mcpNote(trf("%d toolsets · %d tools · %d enabled", len(category.Toolsets), total, enabledTools))
		ui.Row().Gap(8).Children(func() {
			if enabled(textButton(tr("Enable all in this category"), outlineButton, nil), p.editable() && enabledTools < total).Clicked() {
				w.switchTools(names, true)
			}
			if enabled(textButton(tr("Disable all in this category"), outlineButton, nil), p.editable() && enabledTools > 0).Clicked() {
				w.switchTools(names, false)
			}
		})
		mcpNote(tr("Applicable connections are counted by connection type, not actual authorization scope."))
	})
	shown := 0
	for _, toolset := range category.Toolsets {
		if !p.tools.onlyEnabled || toolset.State != "off" {
			w.declareMCPToolset(toolset, "")
			shown++
		}
	}
	if shown == 0 {
		mcpNote(tr("No tools are enabled in this category. Turn off “Only show enabled” to configure them."))
	}
}

func (w *workspace) declareMCPToolset(toolset mcpToolset, query string) {
	p := &w.settings.mcp
	c := &p.tools
	if c.onlyEnabled && toolset.State == "off" {
		return
	}
	words, title := mcpToolsetNames[toolset.ID], toolsetTitle(toolset.ID)
	ui.Key(toolset.ID)
	opened := query != "" || slices.Contains(c.open, toolset.ID)
	ui.Column().FillWidth().Shrink(0).Pad(12).Gap(6).Radius(8).Border(1, hairline).Children(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.Text(title).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis().MinWidth(0)
			ui.Text(trf("%d/%d enabled", toolset.enabled(), len(toolset.Tools))).FontSize(12).Color(mutedInk).Shrink(0)
			for _, level := range toolset.Levels {
				name, tint := "Read", mutedInk
				switch level {
				case "write":
					name, tint = "Write", warning
				case "full":
					name, tint = "High risk", danger
				}
				ui.Row().Shrink(0).Height(18).PadX(6).Center().Radius(4).Border(1, tint.WithAlpha(0.4)).Children(func() {
					ui.Text(tr(name)).FontSize(11).Color(tint)
				})
			}
			ui.Spacer()
			on := toolset.State == "on"
			if switchFor(trf("Enable %s", title), &on, 32, 18).Disabled(!p.editable()).Clicked() {
				// A toolset that is partly on is turned on.
				ui.After(func() { w.switchTools(toolset.names(), toolset.State != "on") })
			}
		})
		if words.about != "" {
			mcpNote(tr(words.about))
		}
		ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
			if toolset.Connections >= 0 {
				mcpLine(trf("Applies to %d connections", toolset.Connections))
			}
			if query == "" {
				view := ui.ButtonBase(tr("Tools")).Shrink(0).Gap(4).Items(ui.Center).Radius(4).Focus(focusLook())
				view.Children(func() {
					icon := lucide.ChevronRight
					if opened {
						icon = lucide.ChevronDown
					}
					ui.Icon(icon).Size(12, 12).Color(mutedInk)
					ui.Text(tr("Tools")).FontSize(12).Color(mutedInk)
				})
				if view.Clicked() {
					c.open = toggleIn(c.open, toolset.ID)
				}
			}
		})
		if !opened {
			return
		}
		for _, tool := range toolset.Tools {
			if c.onlyEnabled && !tool.Allowed {
				continue
			}
			ui.Key(tool.Name)
			ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
			ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
				ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
					ui.Text(tool.Name).FontSize(12).Mono().Color(ink).Ellipsis()
					about := c.about[tool.Name]
					ui.Row().Hit(ui.ID(), about).Tooltip(about).Children(func() {
						ui.Text(about).FontSize(11).Color(mutedInk).Ellipsis().MinWidth(0)
					})
				})
				on := tool.Allowed
				if switchFor(tool.Name, &on, 24, 14).Disabled(!p.editable()).Clicked() {
					ui.After(func() { w.switchTools([]string{tool.Name}, !tool.Allowed) })
				}
			})
		}
	})
}

// declareMCPAdvanced is how plugin tools are offered, and the entries of the allowlist that
// no switch stands for.
func (w *workspace) declareMCPAdvanced() {
	p := &w.settings.mcp
	c := &p.tools
	mcpCard("", "", func() {
		mcpDisclosure("Advanced settings", "", &c.advanced)
		if !c.advanced {
			return
		}
		mode := p.draft.PluginToolsMode
		names := map[string]string{"auto": tr("Automatic (compatibility)"), "flat": tr("List directly (default)"), "lazy": tr("Lazy discovery")}
		ui.Text(tr("External plugin tool delivery")).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
		mcpNote(tr("Choose how DBX provides authorized plugin tools to MCP clients. Click Apply at the bottom to save changes."))
		if ui.Select(&mode, []string{"flat", "lazy", "auto"}, func(mode string) string { return names[mode] }).Label(tr("External plugin tool delivery")).Width(256).Height(32).Disabled(!p.editable()).Changed() {
			p.draft.PluginToolsMode = mode
		}
		custom, err := c.custom.ask(w.core, "customToolNames", map[string]any{"allowed": p.draft.AllowedToolNames})
		if err != nil {
			mcpNote(err.Error())
			return
		}
		ui.Text(tr("Plugin tool entries")).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
		mcpNote(tr("Advanced: allowlist entries for plugin tools. dbx_*__* allows every plugin tool, dbx_<prefix>__* one plugin. Plugin switches determine which tools are available; these entries add another filter."))
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			label := "Add a tool name or wildcard, e.g. dbx_ssh__*"
			field := ui.TextField(&c.typed, tr(label), tr(label)).Basis(0).Grow(1).Height(32).FontSize(12).Mono().Disabled(!p.editable())
			name := strings.TrimSpace(c.typed)
			if (enabled(textButton(tr("Add"), outlineButton, nil), name != "" && p.editable()).Clicked() || field.Submitted()) && name != "" {
				var added struct {
					Names []string `json:"names"`
					Added bool     `json:"added"`
				}
				err := w.core.mcpScript("addToolName", map[string]any{"catalog": c.catalog, "allowed": p.draft.AllowedToolNames, "name": name}, &added)
				w.report(err)
				c.typed = ""
				if err == nil && added.Added {
					p.draft.AllowedToolNames = added.Names
				}
			}
		})
		ui.Flow().FillWidth().Gap(6).Children(func() {
			for _, name := range *custom {
				ui.Key(name)
				ui.Row().Shrink(0).Height(26).PadSides(0, 4, 0, 8).Gap(4).Items(ui.Center).Radius(4).Border(1, hairline).Children(func() {
					ui.Text(name).FontSize(12).Mono().Color(ink)
					remove := ui.ButtonBase(tr("Remove entry")).Size(16, 16).Center().Radius(3).Focus(focusLook()).Disabled(!p.editable())
					remove.Children(func() { ui.Icon(lucide.X).Size(12, 12).Color(mutedInk) })
					if remove.Clicked() {
						ui.After(func() {
							p.draft.AllowedToolNames = slices.DeleteFunc(slices.Clone(p.draft.AllowedToolNames), func(other string) bool { return other == name })
						})
					}
				})
			}
		})
	})
}
