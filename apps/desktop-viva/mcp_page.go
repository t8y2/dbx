package main

// Settings → MCP, as the section of EditorSettingsDialog.vue: how a client connects, which
// tools it has and what it may do. Changes count once applied.

import (
	"encoding/json"
	"math"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type mcpTab uint8

const (
	mcpAccessTab mcpTab = iota
	mcpCapabilitiesTab
	mcpPermissionsTab
)

const mcpGuideAddress = "https://dbxio.com/cn/docs/mcp"

type mcpPage struct {
	stored, draft mcpPolicy
	connections   []connection // the stored ones
	setup         mcpSetup
	loaded        bool
	reading       bool
	failure       string // why the policy cannot be read
	// access has the rules only the second version of the policy holds.
	access    json.RawMessage
	tab       mcpTab
	client    string // whose configuration is shown
	copied    string // what was copied, for its check mark
	selection ui.TextSelectionState
	// timeout is the query timeout as typed.
	timeout string
	config  mcpCached[string]
	perm    mcpPermissions
	tools   mcpCapabilities
	overTab bool // the HTTP service is shown in place of the local one
	http    mcpHTTP
	confirm mcpConfirm
}

// mcpCached keeps what a script gave for the request it had, so that a paint asks again
// only when something changed.
type mcpCached[T any] struct {
	request string
	reply   T
}

func (c *mcpCached[T]) ask(core *coreSession, function string, request any) (*T, error) {
	encoded, err := json.Marshal(request)
	if err != nil {
		return &c.reply, err
	}
	key := function + string(encoded)
	if c.request != key {
		var reply T
		if err := core.mcpScript(function, json.RawMessage(encoded), &reply); err != nil {
			return &c.reply, err
		}
		c.request, c.reply = key, reply
	}
	return &c.reply, nil
}

func (p *mcpPage) changed() bool { return p.loaded && !p.draft.same(p.stored) }

// editable says that the policy can be changed: one that cannot be read must not be
// replaced by what the page starts with.
func (p *mcpPage) editable() bool { return p.loaded && !p.reading && p.failure == "" }

// loadMCP reads the policy and how clients reach this one. A draft is dropped.
func (w *workspace) loadMCP() {
	p := &w.settings.mcp
	p.reading = true
	p.http = mcpHTTP{} // another client may have changed the service
	if p.client == "" {
		p.client = "claude"
	}
	w.background.run(func() func() {
		loaded, err := w.core.mcpPolicy()
		setup, failed := w.core.mcpSetup()
		return func() {
			p.reading = false
			w.report(failed)
			p.setup = setup
			if err != nil {
				p.failure, p.loaded = err.Error(), false
				return
			}
			p.stored, p.draft, p.access, p.failure, p.loaded = loaded.Policy, loaded.Policy.clone(), loaded.Access, loaded.Error, true
			p.connections = orEmpty(loaded.Connections)
			p.timeout = timeoutText(loaded.Policy.QueryTimeoutSecs)
		}
	})
}

func timeoutText(seconds *uint64) string {
	if seconds == nil {
		return ""
	}
	return strconv.FormatUint(*seconds, 10)
}

// applyMCP saves the draft. The bridge drops the approvals it gave under the old policy.
func (w *workspace) applyMCP() {
	p := &w.settings.mcp
	if !p.changed() || !p.editable() {
		return
	}
	draft := p.draft.clone()
	p.stored = draft.clone()
	w.background.run(func() func() {
		err := w.core.saveMCPPolicy(draft)
		return func() {
			if err != nil {
				w.toaster.Show(trf("Failed to save the MCP access policy: %s", err), "", ui.ToastError)
			}
			w.loadMCP() // the core normalizes what it saves
		}
	})
}

func (w *workspace) copyMCP(what, text string) {
	p := &w.settings.mcp
	if err := app.SetClipboardText(text); err != nil {
		w.report(err)
		return
	}
	p.copied = what
	time.AfterFunc(2*time.Second, func() {
		w.background.post(func() {
			if p.copied == what {
				p.copied = ""
			}
		})
	})
}

func (w *workspace) declareMCPSettings() {
	p := &w.settings.mcp
	ui.Row().FillWidth().Shrink(0).Pad(16).Gap(8).Items(ui.Center).Radius(8).Border(1, hairline).Children(func() {
		ui.Icon(lucide.PackageSearch).Size(16, 16).Color(mutedInk)
		ui.Text(tr("MCP Server")).FontSize(16).Weight(gfx.WeightMedium).Color(ink)
		help("Check the DBX MCP Server installation and version used by Claude Code, Cursor, and other agents.")
	})
	mcpSegments(&p.tab, []string{"Access methods", "Capabilities", "Permission management"})
	if p.failure != "" {
		mcpNotice(danger, func() {
			ui.Wrap(trf("Failed to load the MCP access policy: %s", p.failure)).FontSize(12).LineHeight(18).Color(danger).FillWidth()
			if textButton(tr("Retry"), outlineButton, nil).Clicked() {
				ui.After(w.loadMCP)
			}
		})
	}
	if !p.loaded {
		if p.failure == "" {
			ui.Text(tr("Loading...")).FontSize(12).Color(mutedInk)
		}
		return
	}
	ui.Key(strconv.Itoa(int(p.tab)))
	switch p.tab {
	case mcpAccessTab:
		w.declareMCPAccess()
	case mcpCapabilitiesTab:
		w.declareMCPCapabilities()
	case mcpPermissionsTab:
		w.declareMCPPermissions()
	}
	p.confirm.declare()
}

// mcpSegments is the web client's TabsList with equal parts.
func mcpSegments[T ~uint8](current *T, labels []string) {
	ui.Row().FillWidth().Shrink(0).Height(36).Pad(3).Gap(3).Radius(8).Background(muted).Children(func() {
		for i, label := range labels {
			tab, tint := ui.ButtonBase(tr(label)).FillHeight().Basis(0).Grow(1).MinWidth(0).Center().Radius(6).Focus(focusLook()), mutedInk
			if *current == T(i) {
				tab.Background(raised).Shadow(gfx.ShadowSM)
				tint = ink
			}
			tab.Children(func() { ui.Text(tr(label)).FontSize(13).Weight(gfx.WeightMedium).Color(tint).Ellipsis() })
			if tab.Clicked() {
				*current = T(i)
			}
		}
	})
}

// mcpChips is a row of tabs that scrolls when there are more than fit.
func mcpChips(current *string, values []string, name func(string) string) {
	ui.Scroll().FillWidth().Height(40).Shrink(0).Radius(8).Background(muted).WheelSideways().Children(func() {
		ui.Row().Height(34).Shrink(0).Pad(3).Gap(3).Children(func() {
			for _, value := range values {
				tab, tint := ui.ButtonBase(tr(name(value))).Height(28).Shrink(0).PadX(10).Center().Radius(6).Focus(focusLook()), mutedInk
				if *current == value {
					tab.Background(raised).Shadow(gfx.ShadowSM)
					tint = ink
				}
				tab.Children(func() { ui.Text(tr(name(value))).FontSize(13).Weight(gfx.WeightMedium).Color(tint) })
				if tab.Clicked() {
					*current = value
				}
			}
		})
	})
}

func mcpNotice(tint gfx.Color, content func()) {
	ui.Column().FillWidth().Shrink(0).Pad(12).Gap(8).Items(ui.Start).Radius(6).Border(1, tint.WithAlpha(0.3)).Background(tint.WithAlpha(0.05)).Children(content)
}

// mcpCard is a bordered part of the page with its heading.
func mcpCard(title, about string, content func()) {
	ui.Column().FillWidth().Shrink(0).Pad(16).Gap(12).Radius(8).Border(1, hairline).Children(func() {
		if title != "" {
			ui.Column().FillWidth().Gap(4).Children(func() {
				ui.Text(tr(title)).FontSize(14).LineHeight(20).Weight(gfx.WeightSemibold).Color(ink)
				mcpNote(tr(about))
			})
		}
		content()
	})
}

// mcpNote is a muted paragraph. The text is drawn as given: it is translated by now, or
// is what the library said.
func mcpNote(text string) {
	ui.Wrap(text).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
}

// mcpCode is text to copy into a file or a terminal.
func (w *workspace) mcpCode(what, text string) {
	p := &w.settings.mcp
	ui.Row().FillWidth().Shrink(0).Gap(8).Pad(12).Items(ui.Start).Radius(6).Border(1, hairline).Background(raised).Children(func() {
		ui.TextSelectionArea(&p.selection).Basis(0).Grow(1).MinWidth(0).Children(func() {
			ui.Wrap(text).FontSize(12).LineHeight(18).Mono().Color(ink).FillWidth()
		})
		icon := lucide.Copy
		if p.copied == what {
			icon = lucide.CircleCheck
		}
		if squareButton("Copy", icon).Clicked() {
			ui.After(func() { w.copyMCP(what, text) })
		}
	})
}

var mcpClients = []struct{ value, name, where string }{
	{"claude", "Claude Code", ""},
	{"cursor", "Cursor", "Cursor can use .cursor/mcp.json in the project or ~/.cursor/mcp.json globally."},
	{"codebuddy", "CodeBuddy Code CLI", "CodeBuddy Code CLI can use ~/.codebuddy/.mcp.json globally or .mcp.json in the project."},
	{"zcode", "ZCode", "ZCode: Settings > MCP Servers > New MCP Server > Full configuration; choose the User or Workspace scope, then paste the JSON configuration."},
	{"trae", "TRAE", "TRAE: Settings > MCP > Add > Add Manually, then paste the JSON configuration."},
	{"vscode", "VS Code", "VS Code/Copilot can use .vscode/mcp.json in the workspace or mcp.json in the user profile."},
	{"windsurf", "Windsurf", "Windsurf can use ~/.codeium/windsurf/mcp_config.json."},
	{"codex", "Codex", "Codex can use ~/.codex/config.toml or a project-level .codex/config.toml."},
	{"deepseek-harness", "DeepSeek Harness", "For dsh web, merge this insert entry into $DSH_HOME/profiles/web/cordis.patch.yml; replace web for another profile. Do not overwrite existing patch entries. Verify with dsh web --dump-config or let HMR reload the change."},
	{"opencode", "OpenCode", "~/.config/opencode/opencode.json globally, or opencode.json at the project level."},
	{"pi", "Pi", "First install the Pi MCP adapter plugin: pi install npm:pi-mcp-adapter. Then save to ~/.pi/agent/mcp.json (global) or .mcp.json (project), run /mcp to verify, and /reload to pick it up in Pi."},
	{"cherry-studio", "Cherry Studio", "Cherry Studio: Settings > MCP Servers > Add Server > Import JSON, then paste the configuration."},
	{"qoder", "Qoder", "Qoder: Settings > MCP > Add Manually, then paste the JSON configuration."},
	{"workbuddy", "WorkBuddy", "WorkBuddy: open Plugins in the sidebar, click MCP Servers (top right) > Configure MCP and paste the JSON; or save it to ~/.workbuddy/mcp.json (global) or .workbuddy/mcp.json in your project."},
	{"antigravity", "Antigravity", "Antigravity: save to ~/.gemini/config/mcp_config.json (global) or .agents/mcp_config.json in your project."},
}

func mcpInstallCommand() string {
	if runtime.GOOS == "windows" {
		return `powershell -NoProfile -Command "irm https://dbxio.com/install-mcp.ps1 | iex"`
	}
	return "curl -fsSL https://dbxio.com/install-mcp | sh"
}

func (w *workspace) declareMCPAccess() {
	p := &w.settings.mcp
	setup := &p.setup
	ui.Column().FillWidth().Shrink(0).Gap(8).Children(func() {
		ui.Text(tr("Connection type")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
		ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
			for _, over := range []bool{false, true} {
				label := "Local stdio"
				if over {
					label = "HTTP service"
				}
				tab, tint := ui.ButtonBase(tr(label)).Shrink(0).Radius(4).Focus(focusLook()), mutedInk
				line := gfx.Color{}
				if over == p.overTab {
					tint, line = ink, ink
				}
				tab.Children(func() {
					ui.Column().Gap(6).PadX(12).Items(ui.Stretch).Children(func() {
						ui.Text(tr(label)).FontSize(13).Weight(gfx.WeightMedium).Color(tint)
						ui.Slot().Height(2).Background(line)
					})
				})
				if tab.Clicked() {
					p.overTab = over
				}
			}
			ui.Spacer()
			if textButton(tr("View MCP call history"), quietButton, &lucide.History).Clicked() {
				ui.After(w.openMCPHistory)
			}
		})
	})
	if p.overTab {
		w.declareMCPHTTP()
		ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
		w.declareMCPTimeout()
		return
	}
	if setup.Problem != "" {
		mcpNotice(warning, func() { mcpNote(setup.Problem) })
	}
	ui.Row().FillWidth().Shrink(0).Gap(12).Items(ui.Stretch).Children(func() {
		fact := func(label, value string) {
			ui.Column().Basis(0).Grow(1).MinWidth(0).Pad(12).Gap(8).Radius(6).Border(1, hairline).Children(func() {
				ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
				ui.Row().Hit(ui.ID(), value).Tooltip(value).Children(func() {
					ui.Text(value).FontSize(14).Mono().Color(ink).Ellipsis().MinWidth(0)
				})
			})
		}
		version, path := tr("No global install detected"), "-"
		if setup.Command != "" {
			version, path = tr("Unknown"), setup.Command
			if setup.Version != "" {
				version = "v" + setup.Version
			}
		}
		fact("Current version", version)
		fact("Command path", path)
	})
	ui.Column().FillWidth().Shrink(0).Gap(8).Children(func() {
		label := "Install command"
		if setup.Command != "" {
			label = "Upgrade command"
		}
		ui.Text(tr(label)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		w.mcpCode("install", tr(mcpInstallCommand()))
	})
	ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
	w.declareMCPTimeout()
	ui.Column().FillWidth().Shrink(0).Gap(4).Children(func() {
		ui.Text(tr("MCP config")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		mcpNote(tr("DBX centrally controls connection access and execution permissions for every MCP client. Generated configs contain only the runtime settings needed to start the MCP server and connect to this DBX instance, with no permission or connection-scope variables."))
	})
	var values []string
	names, where := map[string]string{}, ""
	for _, client := range mcpClients {
		values = append(values, client.value)
		names[client.value] = client.name
		if client.value == p.client {
			where = client.where
		}
	}
	mcpChips(&p.client, values, func(value string) string { return names[value] })
	if where != "" {
		ui.Column().FillWidth().Shrink(0).PadX(12).PadY(8).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
			mcpNote(tr(where))
		})
	}
	config, err := p.config.ask(w.core, "clientConfig", map[string]string{
		"client": p.client, "dataDir": setup.DataDir, "localKeyPolicy": setup.LocalKeyPolicy, "command": setup.Command,
	})
	if err != nil {
		mcpNote(err.Error())
		return
	}
	w.mcpCode("config", *config)
}

func (w *workspace) declareMCPTimeout() {
	p := &w.settings.mcp
	ui.Column().FillWidth().Shrink(0).Gap(4).Children(func() {
		ui.Text(tr("Runtime settings")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
		mcpNote(tr("Leave empty to inherit the connection's query timeout. 0 = no limit. A positive value overrides the connection setting for every MCP query."))
	})
	ui.Row().FillWidth().Shrink(0).Gap(12).Items(ui.Center).Children(func() {
		ui.Text(tr("Query timeout (seconds)")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		ui.Spacer()
		field := ui.TextField(&p.timeout, tr("Query timeout (seconds)"), "0").Width(288).Height(32).FontSize(14).Disabled(!p.editable())
		if field.Changed() {
			p.setTimeout()
		}
	})
}

// setTimeout takes what was typed, and puts back what cannot be meant.
func (p *mcpPage) setTimeout() {
	typed := strings.TrimSpace(p.timeout)
	if typed == "" {
		p.draft.QueryTimeoutSecs = nil
		return
	}
	seconds, err := strconv.ParseUint(typed, 10, 64)
	if err != nil || seconds > math.MaxInt64 {
		p.timeout = timeoutText(p.draft.QueryTimeoutSecs)
		return
	}
	p.draft.QueryTimeoutSecs = &seconds
}

// openMCPHistory shows the calls of MCP clients in the history panel.
func (w *workspace) openMCPHistory() {
	w.openDock(historyDock)
	h := &w.dock.history
	h.filter.source = mcpSource
	h.refresh(w)
}
