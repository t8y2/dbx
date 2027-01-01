package main

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const consulOverviewKind tabKind = "consul-overview"

// consulOverview tells how a cluster is, as far as its agent says so (ConsulOverview.vue).
type consulOverview struct {
	serverPage
	round  int
	probes []consulProbe

	can     consulCapabilities
	agent   consulIdentity
	leader  string
	peers   []string
	members []consulMember
	health  []consulField
}

// consulProbe is one thing that is asked.
type consulProbe struct {
	name    string
	waits   bool
	failure string
}

type consulIdentity struct {
	consulAgent
	Datacenter string `json:"datacenter"`
	Version    string `json:"version"`
	Server     *bool  `json:"server"`
}

type consulMember struct {
	Name    string `json:"Name"`
	Address string `json:"Addr"`
	Port    int    `json:"Port"`
	Status  int    `json:"Status"`
}

type consulField struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

func (w *workspace) openConsulOverview(connectionID string) {
	at := target{ConnectionID: connectionID}
	showPage(w, at, func() *consulOverview { return &consulOverview{serverPage: w.serverPage(at)} })
}

func (w *workspace) reopenConsulOverview(saved savedTab) tabPage {
	p := &consulOverview{serverPage: w.serverPage(saved.place())}
	p.title = saved.Title
	return p
}

func (*consulOverview) kind() tabKind               { return consulOverviewKind }
func (*consulOverview) icon() (gfx.Icon, gfx.Color) { return lucide.Gauge, sky }
func (*consulOverview) snapshot() savedTab          { return savedTab{} }
func (*consulOverview) focusSearch()                {}
func (p *consulOverview) closed()                   { p.round++ }
func (p *consulOverview) baseTitle() string {
	return firstText(p.title, p.workspace.connectionName(p.at.ConnectionID)+":"+tr("Cluster overview"))
}

// probe asks for one thing and notes what came of it.
func probeConsul[T any](p *consulOverview, name, method string, body any, take func(T)) {
	round, i := p.round, len(p.probes)
	p.probes = append(p.probes, consulProbe{name: name, waits: true})
	askConsul(p.workspace, method, p.at.ConnectionID, body, func(reply T, err error) {
		if p.round != round {
			return
		}
		if p.probes[i].waits = false; err != nil {
			p.probes[i].failure = err.Error()
			return
		}
		take(reply)
	})
}

func (p *consulOverview) load() {
	p.asked = true
	p.round++
	p.probes = nil
	probeConsul(p, "Capabilities", "capabilities", nil, func(can consulCapabilities) { p.can = can })
	probeConsul(p, "Agent", "agent", nil, func(agent consulIdentity) { p.agent = agent })
	probeConsul(p, "Leader", "leader", nil, func(leader string) { p.leader = leader })
	probeConsul(p, "Raft peers", "peers", nil, func(peers []string) { p.peers = peers })
	probeConsul(p, "Members", "members", false, func(members []consulMember) { p.members = members })
	probeConsul(p, "Autopilot health", "operatorRead", "autopilot_health", func(document struct {
		Fields []consulField `json:"fields"`
	}) {
		p.health = document.Fields
	})
}

// state is a word for what came of a probe, with its color.
func (p *consulProbe) state() (string, gfx.Color) {
	said := strings.ToLower(p.failure)
	has := func(words ...string) bool {
		for _, word := range words {
			if strings.Contains(said, word) {
				return true
			}
		}
		return false
	}
	switch {
	case p.waits:
		return "Loading", mutedInk
	case said == "":
		return "Ready", successInk
	case has("consul_permission_denied", "forbidden", "403"):
		return "Forbidden", amberStrong
	case has("unsupported", "not found", "404"):
		return "Unsupported", amberStrong
	}
	return "Error", danger
}

func (p *consulOverview) declare() {
	if !p.asked {
		p.load()
	}
	waits := false
	for i := range p.probes {
		waits = waits || p.probes[i].waits
	}
	ui.Key("consul overview")
	ui.Scroll().Fill().Background(paper).Pad(16).Children(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			ui.Row().FillWidth().Height(28).Gap(8).Items(ui.Center).Children(func() {
				ui.Icon(lucide.Server).Size(16, 16).Color(ink)
				ui.Text(tr("Cluster overview")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
				ui.Spacer()
				if waits {
					ui.Spinner().Size(14, 14)
				}
				if enabled(glyphButton("Refresh", 28, lucide.RefreshCcw, 14), !waits).Clicked() || ui.Shortcut(0, "f5") && !waits {
					ui.After(p.load)
				}
			})
			p.declareFacts()
			p.declareProbes()
			if len(p.health) > 0 {
				consulBox("Autopilot health", strconv.Itoa(len(p.health)), func() {}, func() {
					ui.Column().FillWidth().Pad(12).Children(func() {
						consulGrid(3, len(p.health), func(i int) (string, string, gfx.Color) { return p.health[i].Name, p.health[i].Value, ink })
					})
				})
			}
			p.declareMembers()
		})
	})
}

// consulGrid shows values below what they are, in columns. Both are translated already.
func consulGrid(columns, count int, cell func(i int) (head, value string, tint gfx.Color)) {
	inColumns(columns, count, func(i int) {
		head, value, tint := cell(i)
		ui.Column().FillWidth().PadX(12).PadY(10).Gap(4).Radius(4).Border(1, hairline).Children(func() {
			ui.Text(head).FontSize(12).Color(mutedInk).Ellipsis()
			ui.Text(value).FontSize(14).Weight(gfx.WeightMedium).Color(tint).Ellipsis().EllipsisTooltip(true)
		})
	})
}

func (p *consulOverview) declareFacts() {
	mode, alive := "-", 0
	if server := cmpOr(p.agent.Server, p.can.Server); server != nil {
		if mode = tr("Client"); *server {
			mode = tr("Server")
		}
	}
	for i := range p.members {
		if p.members[i].Status == 1 {
			alive++
		}
	}
	facts := []keyFact{
		{tr("Datacenter"), firstText(p.agent.Datacenter, p.can.Datacenter)}, {tr("Agent node"), firstText(p.agent.Node, p.can.Node)},
		{tr("Agent address"), p.agent.Address}, {tr("Version"), firstText(p.agent.Version, p.can.Version)}, {tr("Mode"), mode}, {tr("Leader"), p.leader},
		{tr("Raft peers"), strconv.Itoa(len(p.peers))}, {tr("Members alive"), fmt.Sprintf("%d/%d", alive, len(p.members))},
	}
	consulGrid(4, len(facts), func(i int) (string, string, gfx.Color) { return facts[i].name, orDash(facts[i].value), ink })
}

func (p *consulOverview) declareProbes() {
	consulGrid(3, len(p.probes), func(i int) (string, string, gfx.Color) {
		word, tint := p.probes[i].state()
		return tr(p.probes[i].name), tr(word), tint
	})
	var problems []consulProblem
	for _, probe := range p.probes {
		if probe.failure != "" {
			problems = append(problems, consulProblem{probe.name, probe.failure})
		}
	}
	if len(problems) > 0 {
		declareConsulProblems(problems)
	}
}

func (p *consulOverview) declareMembers() {
	consulBox("Members", strconv.Itoa(len(p.members)), func() {}, func() {
		line := func(cells [3]string, tint gfx.Color) {
			ui.Row().FillWidth().Height(33).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
				for i, text := range cells {
					ui.KeyInt(i)
					cell := ui.Row().PadX(12).MinWidth(0)
					if i == 2 {
						cell.Width(96).Shrink(0)
					} else {
						cell.Basis(0).Grow(1)
					}
					cell.Children(func() { ui.Text(text).FontSize(12).Color(tint).Ellipsis() })
				}
			})
		}
		ui.Key("names")
		line([3]string{tr("Node"), tr("Address"), tr("Status")}, mutedInk)
		for i := range p.members {
			member, status := &p.members[i], "failed"
			switch member.Status {
			case 1:
				status = "alive"
			case 2:
				status = "leaving"
			}
			ui.Key(member.Name + member.Address)
			line([3]string{member.Name, fmt.Sprintf("%s:%d", member.Address, member.Port), tr(status)}, ink)
		}
	})
}
