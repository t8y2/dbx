package main

import (
	"fmt"
	"net/url"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// sshHost is a host of the user's SSH configuration.
type sshHost struct {
	Alias        string `json:"alias"`
	Port         int    `json:"port"`
	User         string `json:"user"`
	KeyPath      string `json:"identity_file"`
	ProxyCommand string `json:"proxy_command"`
}

type agentKey struct {
	Fingerprint string `json:"fingerprint"`
	Algorithm   string `json:"algorithm"`
	Comment     string `json:"comment"`
}

func (k agentKey) label() string {
	switch {
	case k.Comment == "":
		return k.Fingerprint
	case k.Algorithm == "":
		return k.Comment
	}
	return k.Comment + " (" + k.Algorithm + ")"
}

// agentKeys are the keys an SSH agent has.
type agentKeys struct {
	asked   bool
	socket  string // of the agent they are from
	keys    []agentKey
	loading bool
	failure string
}

// layerForm edits one transport layer, of a connection or shared by several.
type layerForm struct {
	workspace *workspace
	fields    *fieldStates
	agent     *agentKeys
	hosts     []sshHost
	grid      formGrid
	fail      func(string)
}

func (w *workspace) loadSSHHosts() {
	w.background.run(func() func() {
		hosts, err := w.core.sshHosts()
		return func() {
			if err == nil { // without the file there is nothing to offer
				w.sshHosts = hosts
			}
		}
	})
}

// usesSSH reports whether the way to the server goes over SSH.
func (c *connectionConfig) usesSSH() bool {
	return slices.ContainsFunc(c.Layers, func(l transportLayer) bool { return l.Enabled && l.Type == sshLayer })
}

func (d *connectionDialog) selectedLayer() *transportLayer {
	layers := d.config.Layers
	if len(layers) == 0 {
		return nil
	}
	return &layers[max(slices.IndexFunc(layers, func(l transportLayer) bool { return l.ID == d.layer }), 0)]
}

// addLayer puts a layer where its type has to be: an HTTP tunnel is the first step.
func (d *connectionDialog) addLayer(kind string) {
	layer := newLayer(kind)
	layer.Name = layer.defaultName(len(d.config.Layers))
	if kind == httpLayer {
		layer.Name = layer.defaultName(0)
	}
	d.config.insertLayer(layer)
	d.layer = layer.ID
}

func (d *connectionDialog) moveLayer(from, to int) {
	layers := slices.Clone(d.config.Layers)
	layer := layers[from]
	layers = slices.Delete(layers, from, from+1)
	d.config.Layers = slices.Insert(layers, to, layer)
}

func (w *workspace) declareTunnels() {
	d := &w.dialog
	grid := tunnelGrid
	grid.tall("Tunnel / Proxy Layers", func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Flow().FillWidth().Gap(4).Children(func() {
				for i, step := range d.config.route(d.profiles) {
					if i > 0 {
						ui.Row().Height(30).Items(ui.Center).Children(func() { ui.Icon(lucide.ChevronRight).Size(12, 12).Color(mutedInk) })
					}
					ui.Row().Height(30).MaxWidth(200).PadX(8).Items(ui.Center).Radius(4).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
						ui.Text(step).FontSize(12).Color(mutedInk).Ellipsis()
					})
				}
			})
			if len(d.config.Layers) > 0 {
				ui.Column().FillWidth().Gap(8).Children(func() { d.declareLayers() })
			}
			buttons := ui.Flow().FillWidth().Gap(8)
			if len(d.config.Layers) == 0 {
				buttons.MarginTop(12)
			}
			buttons.Children(func() { d.declareLayerButtons() })
		})
	})
	if layer := d.selectedLayer(); layer != nil {
		ui.Key(layer.ID)
		ui.Column().FillWidth().Gap(16).Children(func() { w.declareLayer(layer) })
	}
	if d.config.usesSSH() {
		grid.row("", func() {
			label := "Test SSH tunnel"
			if d.busy == tunnelWork {
				label = "Testing SSH tunnel..."
			}
			ui.Row().Children(func() {
				if enabled(compactButton(label, &lucide.ShieldCheck), d.busy == noWork).Clicked() {
					w.testTunnel()
				}
			})
		})
	}
}

func (d *connectionDialog) declareLayers() {
	ui.Drag(&d.drag)
	selected := d.selectedLayer().ID
	from, to := 0, 0
	rows := make([]gfx.ID, len(d.config.Layers))
	for i := range d.config.Layers {
		layer := &d.config.Layers[i]
		ui.Key(layer.ID)
		row := ui.ButtonBase(layer.displayName(i, d.profiles)).FillWidth().Height(40).PadX(8).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).Focus(focusLook())
		rows[i] = row.N().ID
		if layer.ID == selected {
			row.Border(1, primaryInk).Background(primaryInk.WithAlpha(0.05))
		} else {
			row.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.5)))
		}
		row.DragSource(&d.drag).DropTarget(&d.drag, nil, func(source, _ gfx.ID) {
			if from := slices.Index(rows, source); from >= 0 && from != i { // it comes after the paint
				d.moveLayer(from, i)
			}
		})
		row.Children(func() {
			ui.Icon(lucide.GripVertical).Size(16, 16).Shrink(0).Color(mutedInk)
			ui.Text(fmt.Sprint(i + 1)).FontSize(14).Color(mutedInk).Width(20).Shrink(0)
			ui.Checkbox(&layer.Enabled, trf("Use %s", layer.displayName(i, d.profiles))).Size(14, 14).Shrink(0)
			ui.Text(layer.displayName(i, d.profiles)).FontSize(14).Color(ink).Ellipsis().Basis(0).Grow(1)
			if enabled(glyphButton("Move up", 28, lucide.ArrowUp, 14), i > 0).Clicked() {
				from, to = i, i-1
			}
			if enabled(glyphButton("Move down", 28, lucide.ArrowDown, 14), i < len(d.config.Layers)-1).Clicked() {
				from, to = i, i+1
			}
		})
		if row.Clicked() {
			d.layer = layer.ID
		}
	}
	if from != to && from >= 0 {
		ui.After(func() { d.moveLayer(from, to) })
	}
}

func (d *connectionDialog) declareLayerButtons() {
	if compactButton("Add SSH layer", &lucide.Plus).Clicked() {
		d.addLayer(sshLayer)
	}
	if compactButton("Proxy", &lucide.Plus).Clicked() {
		d.addLayer(proxyLayer)
	}
	if d.config.DatabaseType != "sqlite" && compactButton("Add HTTP tunnel", &lucide.Plus).Clicked() {
		d.addLayer(httpLayer)
	}
	layer := d.selectedLayer()
	if layer == nil {
		return
	}
	if compactButton(trIn("connection.sshHopDuplicate", "Duplicate"), &lucide.Copy).Clicked() {
		copied := *layer
		copied.ID, copied.LocalPort = randomID(), nil
		if copied.Name != "" {
			copied.Name += " copy"
		}
		if copied.Type == httpLayer {
			d.config.Layers = append(slices.Clone(d.config.Layers), copied) // as the web client does
		} else {
			d.config.insertLayer(copied)
		}
		d.layer = copied.ID
	}
	if compactButton("Delete", &lucide.Trash2).Clicked() {
		id := layer.ID
		d.config.Layers = slices.DeleteFunc(slices.Clone(d.config.Layers), func(l transportLayer) bool { return l.ID == id })
	}
}

// customLayer is the choice of a layer that uses no profile.
const customLayer = "custom"

func (w *workspace) declareLayer(layer *transportLayer) {
	d, grid := &w.dialog, tunnelGrid
	grid.row(tr("Layer Name"), func() { lineField(&layer.Name, "Layer Name", tr("Bastion, jump host, production gateway")) })
	if len(d.profiles) > 0 || layer.ProfileID != "" {
		grid.row(tr("Tunnel Profile"), func() {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				offered := options{{customLayer, tr("Custom (this connection only)")}}
				for _, profile := range d.profiles {
					if d.config.DatabaseType == "sqlite" && !profile.reachesFile() {
						continue
					}
					offered = append(offered, struct{ value, name string }{profile.ID, profile.profileLabel()})
				}
				current := firstText(layer.ProfileID, customLayer)
				chosen, box := choose("Tunnel Profile", current, offered)
				box.Basis(0).Grow(1)
				if chosen != current {
					*layer = layer.withProfile(profileByID(d.profiles, chosen), d.profiles)
				}
				if compactButton("Manage", nil).Clicked() {
					ui.After(func() {
						w.closeDialog()
						w.openTunnelSettings()
					})
				}
			})
		})
	}
	if layer.ProfileID != "" {
		grid.row("", func() {
			ui.Column().FillWidth().PadX(12).PadY(8).Gap(4).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
				profile := profileByID(d.profiles, layer.ProfileID)
				if profile == nil {
					ui.Wrap(tr("The referenced tunnel profile no longer exists. Select another profile or switch to custom.")).FontSize(12).Color(danger).FillWidth()
					return
				}
				ui.Text(firstText(profile.Name, profile.summary())).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
				if profile.Name != "" && profile.summary() != "" {
					ui.Text(profile.summary()).FontSize(12).Color(mutedInk).Ellipsis()
				}
				hint(tr("Managed by a shared tunnel profile. Edit it in Settings > Tunnels — changes apply to every connection using it on its next connection."))
			})
		})
		return
	}
	grid.row(tr("Type"), func() {
		types := words{{sshLayer, "SSH"}, {proxyLayer, "Proxy"}, {httpLayer, "HTTP Tunnel"}}
		if d.config.DatabaseType == "sqlite" {
			types = types[:2]
		}
		chosen, box := choose("Type", layer.Type, types.options())
		box.FillWidth()
		if chosen != layer.Type {
			fresh := newLayer(chosen)
			fresh.ID, fresh.Name = layer.ID, layer.Name
			*layer = fresh
			ui.Canvas().RequestFrame()
		}
	})
	form := layerForm{workspace: w, fields: &d.fieldStates, agent: &d.agent, hosts: w.sshHosts, grid: grid, fail: func(text string) { d.said(text, true) }}
	form.declare(layer, d.kind.isType("mysql"))
}

// profileLabel is what a profile is called among the others.
func (l *transportLayer) profileLabel() string {
	name, summary := strings.TrimSpace(l.Name), l.summary()
	switch {
	case name == "":
		return firstText(summary, l.ID)
	case summary == "":
		return name
	}
	return name + " (" + summary + ")"
}

// withProfile is a layer that uses a profile, without settings of its own, or with nil
// one with the settings of the profile it used.
func (l *transportLayer) withProfile(profile *transportLayer, profiles []transportLayer) transportLayer {
	if profile == nil {
		own := *l
		if used := profileByID(profiles, l.ProfileID); used != nil {
			own = *used
		}
		own.ID, own.Enabled, own.ProfileID = l.ID, l.Enabled, ""
		return own
	}
	reference := newLayer(profile.Type)
	reference.ID, reference.Enabled, reference.Name, reference.ProfileID = l.ID, l.Enabled, profile.Name, profile.ID
	return reference
}

func (f *layerForm) declare(layer *transportLayer, mysql bool) {
	switch layer.Type {
	case sshLayer:
		f.declareSSH(layer)
	case proxyLayer:
		f.declareProxy(layer)
	case httpLayer:
		f.declareHTTP(layer, mysql)
	}
}

// unlessOff dims a field of a layer that is not used.
func unlessOff(box ui.Box, layer *transportLayer) {
	if !layer.Enabled {
		box.Disabled(true)
	}
}

func (f *layerForm) address(label, placeholder string, layer *transportLayer) {
	f.grid.row(tr(label), func() {
		ui.Row().FillWidth().Gap(16).Children(func() {
			host := ui.TextField(&layer.Host, tr(label), tr(placeholder)).Basis(0).Grow(2.11)
			unlessOff(host, layer)
			unlessOff(f.fields.number("port of "+layer.ID, "Port", &layer.Port).Basis(0).Grow(1), layer)
			if layer.Type == sshLayer {
				f.offerHosts(host, layer)
			}
		})
	})
}

// offerHosts fills a layer in from the SSH configuration once its host is one of it.
func (f *layerForm) offerHosts(field ui.Box, layer *transportLayer) {
	i := slices.IndexFunc(f.hosts, func(h sshHost) bool { return h.Alias == layer.Host })
	if i < 0 || field.State().Focused {
		return
	}
	host := f.hosts[i]
	before := *layer
	if layer.User == "root" && host.User != "" {
		layer.User = host.User
	}
	if layer.Port == 22 && host.Port != 0 {
		layer.Port = host.Port
	}
	if layer.KeyPath == "" && host.KeyPath != "" && layer.Password == "" && (layer.AuthMethod == "password" || layer.AuthMethod == "key") {
		layer.KeyPath, layer.AuthMethod = host.KeyPath, "key"
	}
	if layer.ProxyCommand == "" {
		layer.ProxyCommand = host.ProxyCommand
	}
	if *layer != before {
		ui.Canvas().RequestFrame()
	}
}

var authMethods = words{
	{"password", "Password"}, {"key", "Private Key"}, {"key+password", "Private Key + Password"}, {"agent", "Use ssh-agent"}, {"none", "None"},
}

func (f *layerForm) declareSSH(layer *transportLayer) {
	grid := f.grid
	f.address("SSH Host", "ssh.example.com or an alias from ~/.ssh/config", layer)
	grid.row(tr("SSH User"), func() { unlessOff(lineField(&layer.User, "SSH User", "root"), layer) })
	grid.row(tr("Login Method"), func() {
		method, box := choose("Login Method", layer.AuthMethod, authMethods.options().called("none", trIn("connection.sshAuthMethodNone", "None")))
		unlessOff(box.FillWidth(), layer)
		if method != layer.AuthMethod {
			layer.logInWith(method)
		}
	})
	method := layer.AuthMethod
	if method == "key" || method == "key+password" {
		grid.row(tr("Key Path"), func() {
			ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
				unlessOff(ui.TextField(&layer.KeyPath, tr("Key Path"), "~/.ssh/id_rsa").Basis(0).Grow(1), layer)
				browse(&layer.KeyPath, tr("Browse"), layer.Enabled, f.fail)
			})
		})
		grid.row(tr("Key Passphrase"), func() {
			unlessOff(f.fields.secret(&layer.KeyPassphrase, "Key Passphrase", "Leave empty if key is not encrypted"), layer)
		})
	}
	if method == "password" || method == "key+password" {
		grid.row(tr("SSH Password"), func() {
			unlessOff(f.fields.secret(&layer.Password, "SSH Password", "Leave empty to use key"), layer)
		})
	}
	switch method {
	case "none":
		grid.row("", func() {
			hint(tr("No credentials will be sent. Use this for bastions or proxies that accept unauthenticated connections."))
		})
	case "agent":
		f.declareAgent(layer)
	}
	grid.row("", func() { labeledCheck(&layer.ExposeLAN, "Expose tunnel to LAN", layer) })
	grid.tall("Local Port", func() {
		text := ""
		if layer.LocalPort != nil {
			text = fmt.Sprint(*layer.LocalPort)
		}
		before := text
		unlessOff(lineField(&text, "Local Port", tr("Auto")), layer)
		if text != before {
			layer.LocalPort = nil
			if n := wholeNumber(text); n != noNumber {
				layer.LocalPort = &n
			}
		}
		hint(tr("Leave empty for a random free port. A fixed port keeps the tunnel on that local port while the connection is open, so other tools can use it. Last layer only."))
	})
	grid.row("", func() { labeledCheck(&layer.AllowExecChannel, "Enable SSH exec-channel fallback (nc)", layer) })
	grid.tall("ProxyCommand", func() {
		unlessOff(lineField(&layer.ProxyCommand, "ProxyCommand", tr("nc %h %p")), layer)
		hint(tr("Optional OpenSSH ProxyCommand used to reach this host, for example nc %h %p or cloudflared access ssh --hostname %h. Accepted helpers: nc, ncat, netcat, cloudflared, socat, connect, corkscrew, ssh."))
	})
	f.timeout("SSH Timeout (seconds)", layer)
}

func (f *layerForm) timeout(label string, layer *transportLayer) {
	f.grid.row(tr(label), func() {
		unlessOff(f.fields.number("timeout of "+layer.ID, label, &layer.ConnectTimeout).FillWidth(), layer)
	})
}

func labeledCheck(on *bool, label string, layer *transportLayer) {
	ui.Row().Gap(8).Items(ui.Center).Children(func() {
		box := ui.Checkbox(on, tr(label)).Size(14, 14)
		unlessOff(box, layer)
		ui.Text(tr(label)).FontSize(14).Color(mutedInk).LabelFor(box.N().ID)
	})
}

// anyKey is the choice to try all keys of the agent.
const anyKey = "all"

func (f *layerForm) declareAgent(layer *transportLayer) {
	agent := f.agent
	f.grid.row(tr("Agent Socket Path"), func() {
		socket := lineField(&layer.AgentSocket, "Agent Socket Path", tr("e.g. ~/.ssh/agent.sock"))
		unlessOff(socket, layer)
		if !agent.asked || agent.socket != layer.AgentSocket && !socket.State().Focused {
			f.askAgent(layer.AgentSocket)
		}
	})
	f.grid.row(tr("Agent key"), func() {
		ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
			offered := options{{anyKey, tr("All identities (try in order)")}}
			for _, key := range agent.keys {
				offered = append(offered, struct{ value, name string }{key.Fingerprint, key.label()})
			}
			current := firstText(layer.AgentFingerprint, anyKey)
			if current != anyKey && !slices.ContainsFunc(agent.keys, func(k agentKey) bool { return k.Fingerprint == current }) {
				offered = append(offered, struct{ value, name string }{current, current})
			}
			chosen, box := choose("Agent key", current, offered)
			unlessOff(box.Basis(0).Grow(1), layer)
			if chosen != current {
				layer.AgentFingerprint = strings.TrimPrefix(chosen, anyKey)
			}
			if enabled(squareButton(tr("Refresh"), lucide.RefreshCw), layer.Enabled && !agent.loading).Clicked() {
				f.askAgent(layer.AgentSocket)
			}
		})
		hint(tr("Pick the key this host authorizes. Servers limit authentication attempts per connection, so offering every agent key can exhaust the limit before the right one is tried."))
		if agent.failure != "" {
			hint(trf("Could not read the SSH agent's identities: %s", agent.failure))
		}
	})
}

func (f *layerForm) askAgent(socket string) {
	agent, w := f.agent, f.workspace
	agent.asked, agent.loading, agent.socket = true, true, socket
	w.background.run(func() func() {
		keys, err := w.core.sshAgentKeys(socket)
		return func() {
			if agent.socket != socket {
				return
			}
			agent.loading, agent.keys, agent.failure = false, keys, ""
			if err != nil {
				agent.failure = err.Error()
			}
		}
	})
}

func (f *layerForm) declareProxy(layer *transportLayer) {
	grid := f.grid
	grid.row(tr("Proxy Type"), func() {
		kind, box := choose("Proxy Type", firstText(layer.ProxyType, "socks5"), options{{"socks5", "SOCKS5"}, {"http", "HTTP CONNECT"}})
		unlessOff(box.FillWidth(), layer)
		layer.ProxyType = kind
	})
	f.address("Proxy Host", "127.0.0.1", layer)
	grid.row(tr("Proxy User"), func() { unlessOff(lineField(&layer.Username, "Proxy User", tr("Optional")), layer) })
	grid.row(tr("Proxy Password"), func() { unlessOff(f.fields.secret(&layer.Password, "Proxy Password", "Optional"), layer) })
}

func (f *layerForm) declareHTTP(layer *transportLayer, mysql bool) {
	grid := f.grid
	grid.row(tr("Tunnel Protocol"), func() {
		offered := options{{"dbx_tcp", tr("DBX TCP script")}}
		if mysql {
			offered = append(offered, options{{"navicat_mysql", tr("Navicat MySQL HTTP")}, {"sqlyog_mysql", tr("SQLyog MySQL HTTP")}}...)
		}
		protocol, box := choose("Tunnel Protocol", firstText(layer.Protocol, "dbx_tcp"), offered)
		unlessOff(box.FillWidth(), layer)
		if protocol != layer.Protocol {
			layer.speak(protocol)
		}
	})
	script := map[string]string{"navicat_mysql": "https://example.com/ntunnel_mysql.php", "sqlyog_mysql": "https://example.com/SQLyogTunnel.php"}[layer.Protocol]
	grid.row(tr("Tunnel Script URL"), func() {
		unlessOff(lineField(&layer.URL, "Tunnel Script URL", firstText(tr(script), "https://dbx.example.com/dbx_tunnel.php")), layer)
	})
	switch layer.Protocol {
	case "navicat_mysql":
		hint(tr("MySQL only. Get ntunnel_mysql.php from your Navicat installation, upload it to a PHP server, and enter its full URL. HTTP and HTTPS are supported; HTTP sends credentials and SQL in cleartext, so use it only on a trusted private network. If the server redirects, enter the final HTTPS URL. MySQL SSL and other tunnel layers are not supported."))
	case "sqlyog_mysql":
		hint(tr("MySQL only. Uses the SQLyog HTTP tunnel script (SQLyogTunnel.php / tunnel.php) already deployed on a PHP server; enter its full URL. The script opens a new MySQL connection for every statement, so transactions, temporary tables and session variables are not supported. MySQL SSL and other tunnel layers are not supported."))
	default:
		grid.row(tr("Tunnel Token"), func() {
			unlessOff(f.fields.secret(&layer.Token, "Tunnel Token", "Token configured in dbx_tunnel.php"), layer)
		})
	}
	f.timeout("Tunnel Timeout (seconds)", layer)
}

// speak changes the protocol of an HTTP tunnel, and completes its URL with the script
// that speaks it.
func (l *transportLayer) speak(protocol string) {
	l.Protocol = protocol
	if protocol == "dbx_tcp" {
		return
	}
	l.Token = "" // these log in with the account of the database
	script := map[string]string{"navicat_mysql": "ntunnel_mysql.php", "sqlyog_mysql": "SQLyogTunnel.php"}[protocol]
	if address, err := url.Parse(strings.TrimSpace(l.URL)); err == nil && address.Host != "" && (address.Path == "" || strings.HasSuffix(address.Path, "/")) {
		address.Path = strings.TrimSuffix(address.Path, "/") + "/" + script
		l.URL = address.String()
	}
}
