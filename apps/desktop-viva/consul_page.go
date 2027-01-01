package main

import (
	"encoding/json"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const consulKind tabKind = "consul"

const (
	consulKeysSide     = "kv"
	consulServicesSide = "services"
	consulHealthSide   = "health"
	consulSessionsSide = "sessions"
	consulAclSide      = "acl"
	consulScopeSide    = "scope"
	consulMeshSide     = "mesh"
	consulToolsSide    = "tools"
	consulOperatorSide = "operator"
)

const consulSupported = "supported"

// consulCapabilities are what an agent can do, or lets this user do.
type consulCapabilities struct {
	Version    string `json:"version"`
	Datacenter string `json:"datacenter"`
	Node       string `json:"nodeName"`
	Server     *bool  `json:"server"`
	ACL        string `json:"acl"`
	Namespaces string `json:"namespaces"`
	Partitions string `json:"partitions"`

	AuthMethods  string `json:"authMethods"`
	BindingRules string `json:"bindingRules"`
	Templated    string `json:"templatedPolicies"`
	Configs      string `json:"configEntries"`
	Intentions   string `json:"intentions"`
	Peering      string `json:"peering"`
	Exports      string `json:"exportedServices"`
	Queries      string `json:"preparedQueries"`
	Events       string `json:"events"`
	Coordinates  string `json:"coordinates"`
	Autopilot    string `json:"operatorAutopilot"`
	Raft         string `json:"operatorRaft"`
	Keyring      string `json:"operatorKeyring"`
	Usage        string `json:"operatorUsage"`
	License      string `json:"operatorLicense"`
	Audit        string `json:"audit"`
}

// consulPage is what there is to see and to do at a Consul: its keys, its services and the
// rest (ConsulWorkspace.vue).
type consulPage struct {
	serverPage
	side     string
	can      *consulCapabilities
	centers  []string
	asks     int
	keys     *keysPage
	services consulServices
	health   consulHealth
	sessions consulSessions
	acl      consulAcl
	parts    consulDivisions
	mesh     consulMesh
	tools    consulTools
	operator consulOperator
	scoping  consulScoping
}

func (w *workspace) openConsul(connectionID string) *consulPage {
	at := target{ConnectionID: connectionID}
	return showPage(w, at, func() *consulPage { return newConsulPage(w, at) })
}

func newConsulPage(w *workspace, at target) *consulPage {
	p := &consulPage{serverPage: w.serverPage(at), side: consulKeysSide}
	p.begin()
	return p
}

// begin forgets what was read, for another part of the cluster.
func (p *consulPage) begin() {
	p.keys = p.workspace.keysPage(p.at)
	p.keys.consul = &consulKeys{page: p.keys}
	p.services = consulServices{page: p}
	p.health = consulHealth{page: p, by: consulByState, state: consulAny, status: consulAny, sort: consulAny, form: newConsulCheckForm()}
	p.sessions = consulSessions{page: p, ends: consulAny, behavior: consulAny, form: newConsulSessionForm()}
	p.acl = consulAcl{page: p, kind: consulTokens}
	p.parts = consulDivisions{page: p, kind: consulNamespaces}
	p.mesh = consulMesh{page: p, part: consulConfigs, sort: "service-defaults"}
	p.tools = consulTools{page: p, part: consulQueries}
	p.operator = consulOperator{page: p, cleans: true, change: "install"}
}

func (*consulPage) kind() tabKind               { return consulKind }
func (*consulPage) icon() (gfx.Icon, gfx.Color) { return lucide.KeyRound, yellow }
func (p *consulPage) baseTitle() string {
	return firstText(p.title, p.workspace.connectionName(p.at.ConnectionID)+":keys")
}

func (p *consulPage) focusSearch() {
	p.side = consulKeysSide
	p.keys.seeking = true
}

func (p *consulPage) closed() {
	p.keys.closed()
	p.keys.consul.stop()
	p.services.stop()
	p.health.follower.end()
	p.sessions.letGo()
}

func (p *consulPage) readOnly() bool { return p.workspace.readOnlyNow(p.at.ConnectionID) }

// writeBlocked is why nothing can be registered at an agent, or "".
func (p *consulPage) writeBlocked(agent *consulAgent) string {
	node := ""
	if agent != nil {
		node = agent.Node
	}
	settings := p.settings()
	return settings.writeBlocked(p.readOnly(), node)
}

func (p *consulPage) settings() consulSettings { return p.workspace.consulSettings(p.at.ConnectionID) }

type consulState struct {
	Side string          `json:"activeTab,omitempty"`
	Keys json.RawMessage `json:"keys,omitempty"`
}

func (p *consulPage) snapshot() savedTab {
	data, _ := json.Marshal(consulState{p.side, p.keys.snapshot().State})
	return savedTab{State: data}
}

func (w *workspace) reopenConsul(saved savedTab) tabPage {
	var state consulState
	var keys keysState
	_ = json.Unmarshal(saved.State, &state) // a tab without these is as good
	_ = json.Unmarshal(state.Keys, &keys)
	p := newConsulPage(w, saved.place())
	p.title = saved.Title
	p.side = firstText(state.Side, consulKeysSide)
	p.keys.takeState(keys)
	return p
}

// load asks what the agent can do and which datacenters there are. Without an answer the page
// shows what every Consul has.
func (p *consulPage) load() {
	p.asked = true
	p.asks++
	asks := p.asks
	askConsul(p.workspace, "capabilities", p.at.ConnectionID, nil, func(can consulCapabilities, err error) {
		if p.asks == asks {
			p.can = &can // which knows nothing when the user may not ask
			p.workspace.noteOpenConnections()
		}
	})
	askConsul(p.workspace, "datacenters", p.at.ConnectionID, nil, func(centers []string, err error) {
		if p.asks == asks && err == nil {
			p.centers = centers
		}
	})
}

// datacenters are those to choose from, with the one that is asked first.
func (p *consulPage) datacenters() []string {
	s := p.settings()
	known := []string{s.Datacenter}
	if p.can != nil {
		known = append(known, p.can.Datacenter)
	}
	var all []string
	for _, name := range append(known, p.centers...) {
		if name = strings.TrimSpace(name); name != "" && !slices.Contains(all, name) {
			all = append(all, name)
		}
	}
	return all
}

func (p *consulPage) hasScopes() bool {
	return p.can != nil && (p.can.Namespaces == consulSupported || p.can.Partitions == consulSupported)
}

func (p *consulPage) declare() {
	if !p.asked {
		p.load()
	}
	if p.can != nil && !slices.ContainsFunc(p.sides(), func(one consulSide) bool { return one.side == p.side }) {
		p.side = consulKeysSide // what the tab showed when it was saved is not there
	}
	ui.Key("consul")
	ui.Column().Fill().Background(paper).Children(func() {
		p.declareHead()
		ui.Key(p.side)
		ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
			switch p.side {
			case consulServicesSide:
				p.services.declare()
			case consulHealthSide:
				p.health.declare()
			case consulSessionsSide:
				p.sessions.declare()
			case consulAclSide:
				p.acl.declare()
			case consulScopeSide:
				p.parts.declare()
			case consulMeshSide:
				p.mesh.declare()
			case consulToolsSide:
				p.tools.declare()
			case consulOperatorSide:
				p.operator.declare()
			default:
				p.keys.declare()
			}
		})
	})
	p.scoping.declare(p)
}

type consulSide struct {
	side, name string
	icon       gfx.Icon
}

// sides are the parts that there are for this user at this server.
func (p *consulPage) sides() []consulSide {
	settings, can := p.settings(), p.can
	if can == nil {
		can = &consulCapabilities{}
	}
	operates := slices.Contains([]string{can.Autopilot, can.Raft, can.Keyring, can.Usage, can.License, can.Audit}, consulSupported)
	all := []struct {
		consulSide
		on bool
	}{
		{consulSide{consulKeysSide, "KV", lucide.KeyRound}, true},
		{consulSide{consulServicesSide, "Services", lucide.Boxes}, true},
		{consulSide{consulHealthSide, "Health", lucide.Activity}, true},
		{consulSide{consulSessionsSide, "Sessions", lucide.Timer}, true},
		{consulSide{consulAclSide, "ACL", lucide.ShieldCheck}, p.can != nil && can.ACL != "disabled"},
		{consulSide{consulScopeSide, "Scope", lucide.Layers}, p.hasScopes()},
		{consulSide{consulMeshSide, "Service Mesh", lucide.Network}, settings.Mesh},
		{consulSide{consulToolsSide, "Tools", lucide.Wrench}, true},
		{consulSide{consulOperatorSide, "Operator", lucide.Gauge}, settings.Operator && operates},
	}
	var sides []consulSide
	for _, one := range all {
		if one.on {
			sides = append(sides, one.consulSide)
		}
	}
	return sides
}

func (p *consulPage) declareHead() {
	sides := p.sides()
	ui.Row().FillWidth().MinHeight(44).Shrink(0).PadX(12).PadY(6).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().Basis(0).Grow(1).MinWidth(0).Children(func() {
			ui.Flow().Pad(2).Radius(8).Background(muted.WithAlpha(muted.Alpha * 0.6)).Children(func() {
				for _, one := range sides {
					ui.Key(one.side)
					tab := consulTab(tr(one.name), &one.icon, p.side == one.side)
					if tab.Clicked() {
						p.side = one.side
						ui.Canvas().RequestFrame()
					}
				}
			})
		})
		s, centers := p.settings(), p.datacenters()
		label := "-"
		if len(centers) > 0 {
			label = centers[0]
		}
		if p.hasScopes() {
			label += " / " + firstText(s.Partition, tr("default")) + " / " + firstText(s.Namespace, tr("default"))
		}
		if p.hasScopes() || len(centers) > 1 {
			button := ui.ButtonBase(tr("Consul scope")).Height(28).MaxWidth(256).PadX(8).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr("Consul scope"))
			button.Children(func() { ui.Text(label).FontSize(11).Mono().Color(ink).Ellipsis() })
			if button.Clicked() {
				ui.After(func() { p.scoping.show(p) })
			}
		} else {
			ui.Text(label).FontSize(11).Mono().Color(ink).Ellipsis().MaxWidth(256)
		}
		if glyphButton("Refresh", 28, lucide.RefreshCcw, 14).Clicked() || ui.Shortcut(0, "f5") && p.side != consulKeysSide {
			ui.After(p.refresh)
		}
	})
}

func (p *consulPage) refresh() {
	switch p.side {
	case consulServicesSide:
		p.services.load()
	case consulHealthSide:
		p.health.load()
	case consulSessionsSide:
		p.sessions.load()
	case consulAclSide:
		p.acl.load()
	case consulScopeSide:
		p.parts.load()
	case consulMeshSide:
		p.mesh.load()
	case consulToolsSide:
		p.tools.load()
	case consulOperatorSide:
		p.operator.load()
	default:
		p.keys.read(nil)
	}
}

// consulScoping asks for another part of the cluster.
type consulScoping struct {
	open    bool
	scope   consulScope
	busy    bool
	failure string
}

func (s *consulScoping) show(p *consulPage) {
	settings := p.settings()
	*s = consulScoping{open: true, scope: settings.scope()}
	if centers := p.datacenters(); len(centers) > 0 {
		s.scope.Datacenter = centers[0]
	}
}

func (s *consulScoping) declare(p *consulPage) {
	if !s.open {
		return
	}
	ui.Key("consul scope")
	agreed, left := nacosForm("Consul scope", "", "Apply scope", 512, s.busy, s.failure, func() {
		ui.Column().FillWidth().Gap(6).Children(func() {
			ui.Text(tr("Datacenter")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			choices := options{}
			for _, name := range p.datacenters() {
				choices = append(choices, struct{ value, name string }{name, name})
			}
			if len(choices) > 1 {
				var box ui.Box
				s.scope.Datacenter, box = choose("Datacenter", s.scope.Datacenter, choices)
				box.FillWidth()
			} else {
				ui.TextField(&s.scope.Datacenter, tr("Datacenter"), "").FillWidth().ReadOnly(true)
			}
		})
		if p.hasScopes() {
			formField(&s.scope.Partition, "Admin Partition", "default", !s.busy)
			formField(&s.scope.Namespace, "Namespace", "default", !s.busy)
		}
	})
	if left {
		s.open = false
	}
	if !agreed {
		return
	}
	s.busy, s.failure = true, ""
	askConsul(p.workspace, "scope", p.at.ConnectionID, s.scope, func(saved connection, err error) {
		if s.busy = false; err != nil {
			s.failure = err.Error()
			return
		}
		s.open = false
		p.closed()
		p.workspace.putConnection(saved)
		p.begin()
		p.load()
	})
}
