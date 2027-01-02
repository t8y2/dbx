package main

// The HTTP service of the access tab, as the desktop client has it in
// EditorSettingsDialog.vue: the switch, where it listens, and what a client needs to reach
// it. It is saved on its own, and listens on this computer only.

import (
	"cmp"
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mcpHTTPSettings is McpHttpServerSettings of the core.
type mcpHTTPSettings struct {
	Enabled        bool     `json:"enabled"`
	Host           string   `json:"host"`
	Port           uint16   `json:"port"`
	Path           string   `json:"path"`
	AllowedHosts   []string `json:"allowedHosts"`
	AllowedOrigins []string `json:"allowedOrigins"`
}

type mcpHTTPStatus struct {
	Settings mcpHTTPSettings `json:"settings"`
	Running  bool            `json:"running"`
	Endpoint string          `json:"endpoint"`
	Token    string          `json:"token"`
	Problem  string          `json:"problem"`
}

type mcpHTTP struct {
	status       mcpHTTPStatus
	draft        mcpHTTPSettings
	loaded, busy bool
	port         string // as typed
	failure      string
	client       string // whose configuration is shown
	config       mcpCached[string]
}

var mcpHTTPClients = []struct{ value, name, where, token string }{
	{"claude", "Claude Code", "Claude Code: save to ~/.claude.json (global) or .mcp.json in your project.", "env"},
	{"cursor", "Cursor", "Cursor can use .cursor/mcp.json in the project or ~/.cursor/mcp.json globally.", "env"},
	{"vscode", "VS Code", "VS Code/Copilot can use .vscode/mcp.json in the workspace or mcp.json in the user profile.", "input"},
	{"windsurf", "Windsurf", "Windsurf can use ~/.codeium/windsurf/mcp_config.json.", "env"},
	{"opencode", "OpenCode", "~/.config/opencode/opencode.json globally, or opencode.json at the project level.", "env"},
	{"antigravity", "Antigravity", "Antigravity: save to ~/.gemini/config/mcp_config.json (global) or .agents/mcp_config.json in your project.", "text"},
	{"generic", "Generic", "Client field names differ; keep the URL and Authorization values.", "text"},
}

// take shows what the library says is so, and with settings also drops the draft.
func (h *mcpHTTP) take(status mcpHTTPStatus, settings bool) {
	h.status, h.loaded = status, true
	if settings {
		h.draft, h.port = status.Settings, strconv.Itoa(int(status.Settings.Port))
	}
}

// askHTTP runs a method about the service. settings says the draft follows the reply.
func (w *workspace) askHTTP(method string, params any, settings bool) {
	h := &w.settings.mcp.http
	h.busy, h.failure = true, ""
	w.background.run(func() func() {
		var status mcpHTTPStatus
		err := w.core.call(method, params, &status)
		return func() {
			h.busy = false
			if err != nil {
				h.failure = mcpHTTPFailure(err.Error())
				return
			}
			h.take(status, settings)
		}
	})
}

func mcpHTTPFailure(message string) string {
	if strings.Contains(message, "Address already in use") {
		return tr("The port is already used by another application. DBX restarts its own MCP service when saving; close the other application using the port, or choose a different port.")
	}
	return message
}

// invalid is why the draft cannot be saved, or "".
func (h *mcpHTTP) invalid() string {
	if !h.draft.Enabled {
		return ""
	}
	if strings.TrimSpace(h.draft.Host) == "" {
		return tr("Enter a listen address.")
	}
	if port, err := strconv.Atoi(strings.TrimSpace(h.port)); err != nil || port < 1 || port > math.MaxUint16 {
		return tr("The port must be an integer between 1 and 65535.")
	}
	if !strings.HasPrefix(strings.TrimSpace(h.draft.Path), "/") {
		return tr("The MCP path must start with /.")
	}
	return ""
}

// settings is the draft as it is saved.
func (h *mcpHTTP) settings() mcpHTTPSettings {
	settings := h.draft
	settings.Host, settings.Path = strings.TrimSpace(settings.Host), strings.TrimSpace(settings.Path)
	if port, err := strconv.ParseUint(strings.TrimSpace(h.port), 10, 16); err == nil {
		settings.Port = uint16(port)
	}
	settings.AllowedHosts, settings.AllowedOrigins = orEmpty(settings.AllowedHosts), orEmpty(settings.AllowedOrigins)
	return settings
}

func (h *mcpHTTP) unsaved() bool {
	settings, saved := h.settings(), h.status.Settings
	return settings.Enabled != saved.Enabled || settings.Host != saved.Host || settings.Port != saved.Port || settings.Path != saved.Path ||
		!slices.Equal(settings.AllowedHosts, saved.AllowedHosts) || !slices.Equal(settings.AllowedOrigins, saved.AllowedOrigins)
}

func (w *workspace) declareMCPHTTP() {
	p := &w.settings.mcp
	h := &p.http
	if !h.loaded {
		if h.failure != "" {
			mcpNotice(danger, func() { mcpNote(h.failure) })
			return
		}
		if !h.busy {
			h.client = mcpHTTPClients[0].value
			ui.After(func() { w.askHTTP("mcp.http", struct{}{}, true) })
		}
		mcpNote(tr("Loading..."))
		return
	}
	mcpCard("", "", func() {
		ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(6).Children(func() {
				ui.Row().Gap(8).Items(ui.Center).Children(func() {
					ui.Text(tr("Streamable HTTP service")).FontSize(16).Weight(gfx.WeightMedium).Color(ink)
					state := "Not enabled"
					switch {
					case h.status.Running:
						state = "Running"
					case h.draft.Enabled:
						state = "Not running"
					}
					mcpBadge(tr(state), h.status.Running)
				})
				mcpNote(tr("Off by default. When enabled, DBX Desktop hosts the service; the configuration above is applied to the actual listening service only after saving."))
			})
			switchFor(tr("Streamable HTTP service"), &h.draft.Enabled, 32, 18).Disabled(h.busy)
		})
	})
	problem := h.invalid()
	save := func() {
		button := enabled(textButton(tr("Save and apply"), primaryButton, nil), !h.busy && problem == "")
		if button.Clicked() {
			settings := h.settings()
			ui.After(func() { w.askHTTP("mcp.saveHttp", map[string]any{"settings": settings}, true) })
		}
	}
	if h.draft.Enabled {
		mcpCard("", "", func() {
			ui.Column().FillWidth().Gap(4).Children(func() {
				ui.Text(tr("Listener configuration")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
				mcpAround(tr("We recommend keeping "), "127.0.0.1", tr(" so only MCP clients on the same computer can connect."))
			})
			field := func(label string, value *string, placeholder string, grow float32) {
				ui.Column().Basis(0).Grow(grow).MinWidth(0).Gap(6).Children(func() {
					ui.Text(tr(label)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
					ui.TextField(value, tr(label), placeholder).FillWidth().Height(32).FontSize(14).Disabled(h.busy)
				})
			}
			ui.Row().FillWidth().Gap(12).Children(func() {
				field("Listen address", &h.draft.Host, "127.0.0.1", 1)
				field("Port", &h.port, "5225", 0.42)
			})
			ui.Row().FillWidth().Children(func() { field("MCP path", &h.draft.Path, "/mcp", 1) })
		})
	}
	if failure := cmp.Or(problem, h.failure); failure != "" {
		mcpNotice(danger, func() { ui.Wrap(failure).FontSize(12).LineHeight(18).Color(danger).FillWidth() })
	}
	ui.Row().FillWidth().Shrink(0).Pad(12).Gap(12).Items(ui.Center).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		about := "Enable the service to configure the listen address, remote access allowlists, and client connection details."
		if h.draft.Enabled {
			about = "Saving starts, restarts, or stops the service according to the toggle and updates the connection details below."
			if h.unsaved() {
				about = "The configuration above is not saved yet; the running service will not change immediately."
			}
		}
		ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() { mcpNote(tr(about)) })
		save()
	})
	if h.status.Problem != "" {
		mcpNotice(warning, func() {
			ui.Wrap(mcpHTTPFailure(h.status.Problem)).FontSize(12).LineHeight(18).Color(warning).FillWidth()
		})
	}
	if h.status.Settings.Enabled {
		w.declareMCPConnectionInfo()
	}
}

// mcpAround is a note with code in it, whose sentence the web client has in two parts.
func mcpAround(before, code, after string) { mcpNote(before + code + after) }

func mcpBadge(text string, strong bool) {
	badge := ui.Row().Shrink(0).Height(20).PadX(8).Center().Radius(6).Border(1, hairline)
	tint := ink
	if strong {
		badge.Background(primaryInk).Border(1, primaryInk)
		tint = onPrimary
	}
	badge.Children(func() { ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(tint) })
}

// declareMCPConnectionInfo is what a client of the running service is given.
func (w *workspace) declareMCPConnectionInfo() {
	p := &w.settings.mcp
	h := &p.http
	mcpCard("", "", func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			dot, title, state := warning, "The service is not running", "Last status"
			if h.status.Running {
				dot, title, state = success, "Active client connection details", "Running config"
			}
			ui.Slot().Size(8, 8).Shrink(0).Radius(4).Background(dot)
			ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			ui.Spacer()
			mcpBadge(tr(state), false)
		})
		if h.unsaved() {
			mcpNote(tr("Below are the connection details of the currently running service; they may differ from the unsaved draft above."))
		}
		if h.status.Endpoint != "" {
			ui.Text(tr("Service address")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			w.mcpCode("http-endpoint", h.status.Endpoint)
		}
		if h.status.Token != "" {
			ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
				ui.Text("Bearer Token").FontSize(14).Weight(gfx.WeightMedium).Color(ink)
				ui.Spacer()
				if enabled(compactButton("Rotate token", &lucide.RefreshCw), !h.busy).Clicked() {
					p.confirm.ask(tr("After rotating the token, MCP clients using the old token are disconnected immediately. Continue?"), func() {
						w.askHTTP("mcp.rotateToken", struct{}{}, false)
					})
				}
			})
			w.mcpCode("http-token", h.status.Token)
			mcpAround(tr("Use this value as the HTTP "), "Authorization: Bearer", tr(" credential in the client."))
		}
	})
	if h.status.Endpoint != "" {
		w.declareMCPHTTPClients()
	}
}

func (w *workspace) declareMCPHTTPClients() {
	h := &w.settings.mcp.http
	ui.Text(tr("HTTP client configuration")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
	var values []string
	names := map[string]string{}
	where, kind := "", ""
	for _, client := range mcpHTTPClients {
		values = append(values, client.value)
		names[client.value] = client.name
		if client.value == h.client {
			where, kind = client.where, client.token
		}
	}
	mcpChips(&h.client, values, func(value string) string { return tr(names[value]) })
	mcpNote(tr(where))
	switch kind {
	case "env":
		mcpNote(trf("References the Bearer Token via the %s environment variable instead of embedding a plaintext secret. Set %s before starting the client.", "DBX_MCP_TOKEN", "DBX_MCP_TOKEN"))
	case "input":
		mcpNote(tr("Uses a VS Code password input prompt so you can enter the Bearer Token on connect without storing plaintext credentials in .vscode/mcp.json."))
	default:
		mcpNotice(warning, func() {
			mcpNote(tr("This template includes a plaintext Bearer Token. Prefer saving it to a user-level config file, or exclude project config files from version control (for example via .gitignore)."))
		})
	}
	config, err := h.config.ask(w.core, "httpClientConfig", map[string]string{"client": h.client, "endpoint": h.status.Endpoint, "accessToken": h.status.Token})
	if err != nil {
		mcpNote(err.Error())
		return
	}
	w.mcpCode("http-config", *config)
}
