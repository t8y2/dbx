package main

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The tabs that only RabbitMQ has: who is connected, and how the cluster does.

type rabbitConnection struct {
	Name      string   `json:"name"`
	User      string   `json:"user"`
	Host      string   `json:"peerHost"`
	Port      int      `json:"peerPort"`
	State     string   `json:"state"`
	Channels  int      `json:"channels"`
	RateIn    *float64 `json:"recvRate"`
	RateOut   *float64 `json:"sendRate"`
	Since     *int64   `json:"connectedAt"`
	Namespace string   `json:"namespace"`
}

type rabbitChannel struct {
	Name      string `json:"name"`
	State     string `json:"state"`
	Prefetch  *int64 `json:"prefetch"`
	Unacked   *int64 `json:"messagesUnacked"`
	Consumers *int64 `json:"consumerCount"`
}

// rabbitClients lists the connections to a virtual host and the channels of one
// (RabbitMqClientsPanel.vue).
type rabbitClients struct {
	page    *mqPage
	request mqRequest
	search  string
	all     []rabbitConnection
	shown   []int
	table   mqTable

	chosen   string // the name of a connection
	split    ui.SplitterState
	asking   mqRequest
	channels []rabbitChannel
	lines    mqTable
}

func newRabbitClients(p *mqPage) *rabbitClients {
	return &rabbitClients{page: p, table: mqTable{name: "connections"}, lines: mqTable{name: "channels"}}
}

func (c *rabbitClients) load() {
	mqRead(c.page, &c.request, "mq.connections", map[string]any{"ns": c.page.where()}, func(all []rabbitConnection) {
		c.all = all
		c.arrange()
		if c.connection() == nil {
			c.chosen, c.channels = "", nil
		}
	})
}

func (c *rabbitClients) arrange() {
	word := strings.ToLower(strings.TrimSpace(c.search))
	c.shown = c.shown[:0]
	for i := range c.all {
		connection := &c.all[i]
		if strings.Contains(strings.ToLower(connection.Name+"\n"+connection.User+"\n"+connection.Host), word) {
			c.shown = append(c.shown, i)
		}
	}
}

// connection is the one whose channels are shown.
func (c *rabbitClients) connection() *rabbitConnection {
	for i := range c.all {
		if c.all[i].Name == c.chosen {
			return &c.all[i]
		}
	}
	return nil
}

func (c *rabbitClients) choose(name string) {
	c.asking = mqRequest{turn: c.asking.turn + 1}
	if c.channels = nil; c.chosen == name {
		c.chosen = ""
		return
	}
	c.chosen = name
	c.loadChannels()
}

func (c *rabbitClients) loadChannels() {
	if connection := c.connection(); connection != nil {
		mqRead(c.page, &c.asking, "mq.channels", map[string]any{"ns": c.page.placeOf(connection.Namespace), "connection": connection.Name}, func(channels []rabbitChannel) { c.channels = channels })
	}
}

func (c *rabbitClients) declare() {
	mqBar("", func() {
		if mqSearch(&c.search, "Search connections").Changed() {
			c.arrange()
			ui.Canvas().RequestFrame()
		}
		if len(c.all) > 0 {
			ui.Text(fmt.Sprintf("%d / %d", len(c.shown), len(c.all))).FontSize(13).Color(mutedInk)
		}
		ui.Spacer()
		mqRefresh(&c.request, c.load)
	})
	switch {
	case c.request.failure != "":
		mqFailure(c.request.failure)
	case c.request.busy && len(c.all) == 0:
		mqNotice(tr("Loading..."))
	case len(c.all) == 0:
		mqNotice(tr("No client connections"))
	case len(c.shown) == 0:
		mqNotice(tr("No matching connections"))
	case c.chosen == "":
		c.declareTable()
	default:
		mqPanes(&c.split, 0.55, c.declareTable, c.declareChannels)
	}
}

func mqSpeed(rate *float64) string {
	if rate == nil {
		return "-"
	}
	return mqBytes(*rate) + "/s"
}

func (c *rabbitClients) declareTable() {
	p := c.page
	c.table.columns = []mqColumn{{name: "Name", width: 140, least: 120, grows: 1}}
	if p.allHosts() {
		c.table.columns = append(c.table.columns, mqColumn{name: "Namespace", width: 90, least: 70})
	}
	c.table.columns = append(c.table.columns, mqColumn{name: "User", width: 90, least: 70}, mqColumn{name: "Peer Address", width: 140, least: 90}, mqColumn{name: "State", width: 80, least: 70},
		mqColumn{name: "Channels", width: 70, least: 60}, mqColumn{name: "Recv Rate", width: 80, least: 70}, mqColumn{name: "Send Rate", width: 80, least: 70},
		mqColumn{name: "Connected At", width: 140, least: 90}, mqColumn{name: "Actions", width: 130, least: 90})
	c.table.declare(p.workspace, tr("Clients"), len(c.shown), 42, func(i int, row ui.ListRow) {
		name := c.all[c.shown[i]].Name
		row.Element.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
		if name == c.chosen {
			row.Element.Background(primaryInk.WithAlpha(0.08))
		}
		if row.Element.Clicked() {
			ui.After(func() { c.choose(name) })
		}
	}, func(i, column int) {
		connection := c.all[c.shown[i]]
		switch c.table.columns[column].name {
		case "Name":
			mqCellText(connection.Name).Weight(gfx.WeightMedium)
		case "Namespace":
			mqCellText(orDash(connection.Namespace))
		case "User":
			mqCellText(orDash(connection.User))
		case "Peer Address":
			if connection.Host == "" {
				mqQuietText("-")
			} else {
				mqCellText(connection.Host + ":" + strconv.Itoa(connection.Port))
			}
		case "State":
			tint := amber500
			if connection.State == "running" {
				tint = blue500
			}
			mqBadge(orDash(connection.State), tint)
		case "Channels":
			mqCellText(strconv.Itoa(connection.Channels))
		case "Recv Rate":
			mqCellText(mqSpeed(connection.RateIn))
		case "Send Rate":
			mqCellText(mqSpeed(connection.RateOut))
		case "Connected At":
			if connection.Since == nil {
				mqQuietText("-")
			} else {
				mqCellText(time.UnixMilli(*connection.Since).Format("2006-01-02 15:04:05"))
			}
		case "Actions":
			place := p.placeOf(connection.Namespace)
			if enabled(mqAction("Close Connection", dangerButton), place.Namespace != rabbitAllHosts).Clicked() {
				ui.After(func() {
					p.ask("Close Connection", trf("Close the connection \"%s\"? All of its channels will be closed and this cannot be undone.", connection.Name),
						mqOperation("Close connection", "virtual host", place.Namespace, "connection", connection.Name, "user", connection.User),
						"mq.closeConnection", map[string]any{"ns": place, "name": connection.Name}, c.load)
				})
			}
		}
	})
}

func (c *rabbitClients) declareChannels() {
	ui.Row().FillWidth().Height(44).Shrink(0).PadX(16).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Text(tr("Channels") + " · " + c.chosen).FontSize(14).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
		ui.Spacer()
		mqRefresh(&c.asking, c.loadChannels)
	})
	switch {
	case c.asking.failure != "":
		mqFailure(c.asking.failure)
		return
	case c.asking.busy && len(c.channels) == 0:
		mqNotice(tr("Loading..."))
		return
	case len(c.channels) == 0:
		mqNotice(tr("No channels on this connection"))
		return
	}
	c.lines.columns = []mqColumn{{name: "Channel", width: 300, least: 120, grows: 1}, {name: "State", width: 110, least: 70}, {name: "Prefetch", width: 110, least: 70}, {name: "Unacked", width: 110, least: 70}, {name: "Consumers", width: 110, least: 70}}
	c.lines.declare(c.page.workspace, tr("Channels"), len(c.channels), 38, nil, func(i, column int) {
		channel := &c.channels[i]
		mqCellText([]string{channel.Name, orDash(channel.State), mqOptional(channel.Prefetch), mqOptional(channel.Unacked), mqOptional(channel.Consumers)}[column])
	})
}

type rabbitOverview struct {
	Ready       *int64   `json:"messagesReady"`
	Unacked     *int64   `json:"messagesUnacked"`
	Published   *float64 `json:"publishRate"`
	Delivered   *float64 `json:"deliverRate"`
	Acked       *float64 `json:"ackRate"`
	Queues      *int64   `json:"totalQueues"`
	Exchanges   *int64   `json:"totalExchanges"`
	Connections *int64   `json:"totalConnections"`
	Channels    *int64   `json:"totalChannels"`
	Consumers   *int64   `json:"totalConsumers"`
}

type rabbitNode struct {
	Name    string   `json:"name"`
	Running bool     `json:"running"`
	Memory  *float64 `json:"memUsed"`
	Limit   *float64 `json:"memLimit"`
	Free    *float64 `json:"diskFree"`
	Files   *int64   `json:"fdUsed"`
	AllFile *int64   `json:"fdTotal"`
	Sockets *int64   `json:"socketsUsed"`
	AllSock *int64   `json:"socketsTotal"`
	Uptime  *int64   `json:"uptimeMs"`
}

func (n *rabbitNode) memory() string {
	switch {
	case n.Memory == nil:
		return "-"
	case n.Limit == nil || *n.Limit <= 0:
		return mqBytes(*n.Memory)
	}
	return fmt.Sprintf("%s / %s (%.0f%%)", mqBytes(*n.Memory), mqBytes(*n.Limit), *n.Memory / *n.Limit * 100)
}

func rabbitUse(used, all *int64) string {
	if used == nil || all == nil {
		return mqOptional(used)
	}
	return mqNumber(*used) + " / " + mqNumber(*all)
}

func rabbitUptime(ms *int64) string {
	if ms == nil {
		return "-"
	}
	minutes := *ms / 60_000
	days, hours := minutes/1440, minutes/60%24
	switch minutes %= 60; {
	case days > 0:
		return fmt.Sprintf("%dd %dh %dm", days, hours, minutes)
	case hours > 0:
		return fmt.Sprintf("%dh %dm", hours, minutes)
	}
	return fmt.Sprintf("%dm", minutes)
}

func rabbitPace(rate *float64) string {
	if rate == nil {
		return "-"
	}
	return trf("%s msg/s", mqPace(rate))
}

// rabbitMonitor shows the numbers of a cluster (RabbitMqMonitoringPanel.vue).
type rabbitMonitor struct {
	page     *mqPage
	request  mqRequest
	ticker   mqTicker
	overview rabbitOverview
	nodes    []rabbitNode
	table    mqTable
}

func newRabbitMonitor(p *mqPage) *rabbitMonitor {
	return &rabbitMonitor{page: p, ticker: mqTicker{every: 5}, table: mqTable{name: "rabbit nodes"}}
}

func (m *rabbitMonitor) load() {
	p := m.page
	w, parameters := p.workspace, map[string]any{"connectionId": p.at.ConnectionID}
	m.request.turn++
	m.request.busy = true
	turn := m.request.turn
	w.background.run(func() func() {
		var overview rabbitOverview
		var nodes []rabbitNode
		err := w.core.call("mq.overview", parameters, &overview)
		if err == nil {
			err = w.core.call("mq.nodes", parameters, &nodes)
		}
		return func() {
			if m.request.turn != turn {
				return
			}
			if m.request.busy, m.request.failure = false, ""; err != nil {
				m.request.failure = err.Error()
				return
			}
			m.request.done, m.overview, m.nodes = true, overview, nodes
		}
	})
}

func (m *rabbitMonitor) declare() {
	m.ticker.tick(&m.request, m.load)
	mqBar("Cluster Monitoring", func() {
		ui.Spacer()
		m.ticker.declare(&m.request, m.load)
	})
	if m.request.failure != "" {
		mqFailure(m.request.failure)
		return
	}
	if !m.request.done {
		mqNotice(tr("Loading..."))
		return
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Pad(16).Gap(20).Children(func() {
			o := &m.overview
			mqCards("Overview", []mqCard{
				{lucide.Hash, "Ready messages", mqOptional(o.Ready), false}, {lucide.Clock, "Unacked messages", mqOptional(o.Unacked), false}, {lucide.Gauge, "Publish rate", rabbitPace(o.Published), false},
				{lucide.Gauge, "Deliver rate", rabbitPace(o.Delivered), false}, {lucide.Gauge, "Ack rate", rabbitPace(o.Acked), false},
			})
			mqCards("", []mqCard{
				{lucide.Layers, "Queues", mqOptional(o.Queues), false}, {lucide.Boxes, "Exchanges", mqOptional(o.Exchanges), false}, {lucide.Link, "Connections", mqOptional(o.Connections), false},
				{lucide.RadioTower, "Channels", mqOptional(o.Channels), false}, {lucide.Server, "Consumers", mqOptional(o.Consumers), false},
			})
			mqSection("Nodes", m.declareNodes)
		})
	})
}

func (m *rabbitMonitor) declareNodes() {
	if len(m.nodes) == 0 {
		mqHint(tr("No nodes"))
		return
	}
	m.table.columns = []mqColumn{{name: "Node", width: 200, least: 100, grows: 1}, {name: "Status", width: 100, least: 70}, {name: "Memory", width: 220, least: 100}, {name: "Disk free", width: 110, least: 70},
		{name: "File descriptors", width: 140, least: 80}, {name: "Sockets", width: 130, least: 70}, {name: "Uptime", width: 110, least: 70}}
	mqFramed(len(m.nodes), 42, func() {
		m.table.declare(m.page.workspace, tr("Nodes"), len(m.nodes), 42, nil, func(i, column int) {
			node := &m.nodes[i]
			switch column {
			case 0:
				mqCellText(node.Name).Weight(gfx.WeightMedium)
			case 1:
				if node.Running {
					mqBadge(tr("Running"), green500)
				} else {
					mqBadge(tr("Stopped"), danger)
				}
			case 2:
				mqCellText(node.memory())
			case 3:
				free := "-"
				if node.Free != nil {
					free = mqBytes(*node.Free)
				}
				mqCellText(free)
			case 4:
				mqCellText(rabbitUse(node.Files, node.AllFile))
			case 5:
				mqCellText(rabbitUse(node.Sockets, node.AllSock))
			case 6:
				mqCellText(rabbitUptime(node.Uptime))
			}
		})
	})
}
