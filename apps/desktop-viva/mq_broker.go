package main

import (
	"maps"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type mqCluster struct {
	ID             string     `json:"clusterId"`
	Count          int        `json:"brokerCount"`
	Controller     *int       `json:"controllerId"`
	ControllerHost string     `json:"controllerHost"`
	Brokers        []mqServer `json:"brokers"`
}

type mqServer struct {
	ID   int    `json:"id"`
	Host string `json:"host"`
	Port int    `json:"port"`
	Rack string `json:"rack"`
	Name string `json:"brokerName"`
	Role string `json:"role"`
}

// mqBrokers shows the servers of a cluster (BrokerPanel.vue).
type mqBrokers struct {
	page    *mqPage
	request mqRequest
	ticker  mqTicker
	cluster mqCluster
	table   mqTable
	config  kafkaConfigDialog
}

func newMqBrokers(p *mqPage) *mqBrokers {
	return &mqBrokers{page: p, ticker: mqTicker{every: 10}, table: mqTable{name: "brokers " + p.look().System}, config: kafkaConfigDialog{table: mqTable{name: "kafka configuration"}}}
}

func (b *mqBrokers) load() {
	mqRead(b.page, &b.request, "mq.cluster", nil, func(cluster mqCluster) { b.cluster = cluster })
}

func (b *mqBrokers) declare() {
	p := b.page
	b.ticker.tick(&b.request, b.load)
	rocket := p.is(rocketQueue)
	title := "Broker cluster"
	if rocket {
		title = "Cluster"
	}
	mqBar(title, func() {
		ui.Spacer()
		b.ticker.declare(&b.request, b.load)
	})
	switch {
	case b.request.failure != "":
		mqFailure(b.request.failure)
		return
	case !b.request.done:
		mqNotice(tr("Loading..."))
		return
	}
	c := &b.cluster
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Pad(16).Gap(20).Children(func() {
			controller := tr("Unknown")
			if c.ControllerHost != "" {
				id := "?"
				if c.Controller != nil {
					id = strconv.Itoa(*c.Controller)
				}
				controller = trf("Node %s · %s", id, c.ControllerHost)
			}
			cards := []mqCard{{lucide.Link, "Cluster ID", firstText(c.ID, tr("Unknown")), false}, {lucide.Server, "Brokers", strconv.Itoa(c.Count), false}, {lucide.Crown, "Controller", controller, false}}
			if rocket {
				cards[2] = mqCard{lucide.Crown, "NameServer", firstText(p.look().NameServers, tr("Unknown")), false}
			}
			mqCards("Cluster overview", cards)
			mqSection("Broker nodes", func() {
				if len(c.Brokers) == 0 {
					mqHint(tr("No broker node information"))
					return
				}
				b.declareNodes()
			})
		})
	})
	b.config.declare(b)
}

func (b *mqBrokers) declareNodes() {
	p, c := b.page, &b.cluster
	kafka := p.is(kafkaQueue)
	b.table.columns = []mqColumn{{name: "Node ID", width: 100, least: 60}, {name: "Host", width: 220, least: 100, grows: 1}, {name: "Port", width: 100, least: 60}, {name: "Rack", width: 120, least: 60}, {name: "Role", width: 140, least: 80}}
	rocket := p.is(rocketQueue)
	if rocket { // which has a name for each broker, and no racks
		b.table.columns[1], b.table.columns[2], b.table.columns[3] = mqColumn{name: "Broker", said: trIn("mqBroker.brokerName", "Broker name"), width: 180, least: 80, grows: 1}, b.table.columns[1], b.table.columns[2]
	}
	if kafka {
		b.table.columns = append(b.table.columns, mqColumn{name: "Broker configuration", width: 160, least: 80})
	}
	mqFramed(len(c.Brokers), 42, func() {
		b.table.declare(p.workspace, tr("Broker nodes"), len(c.Brokers), 42, nil, func(i, column int) {
			node := &c.Brokers[i]
			if rocket {
				switch column {
				case 1:
					mqCellText(orDash(node.Name))
					return
				case 2, 3:
					column--
				case 4:
					switch node.Role {
					case "MASTER":
						mqBadge(trIn("mqBroker.roleMaster", "Master"), primaryInk)
					case "SLAVE":
						mqBadge(trIn("mqBroker.roleSlave", "Slave"), mutedInk)
					default:
						mqBadge(tr("Unknown"), mutedInk)
					}
					return
				}
			}
			switch column {
			case 0:
				mqCellText(strconv.Itoa(node.ID)).Weight(gfx.WeightSemibold)
			case 1:
				mqCellText(node.Host)
			case 2:
				mqCellText(strconv.Itoa(node.Port))
			case 3:
				mqQuietText(orDash(node.Rack))
			case 4:
				if c.Controller != nil && *c.Controller == node.ID {
					mqBadge(tr("Controller"), primaryInk)
				} else {
					mqBadge(tr("Follower"), mutedInk)
				}
			case 5:
				if glyphButton(tr("Broker configuration"), 28, lucide.Settings2, 16).Clicked() {
					id := node.ID
					ui.After(func() { b.config.show(b, id) })
				}
			}
		})
	})
}

type kafkaSetting struct {
	Value     *string `json:"value"`
	Source    string  `json:"source"`
	Sensitive bool    `json:"isSensitive"`
}

// kafkaConfigDialog shows the settings of a broker (KafkaBrokerConfigDialog.vue).
type kafkaConfigDialog struct {
	open    bool
	broker  int
	search  string
	request mqRequest
	refused string // why the broker does not tell them
	known   bool
	all     map[string]kafkaSetting
	shown   []string
	table   mqTable
}

func (d *kafkaConfigDialog) show(b *mqBrokers, broker int) {
	d.open, d.broker, d.search, d.all, d.shown = true, broker, "", nil, nil
	d.load(b)
}

func (d *kafkaConfigDialog) load(b *mqBrokers) {
	mqRead(b.page, &d.request, "mq.brokerConfig", map[string]any{"brokerId": d.broker}, func(answer struct {
		Supported *bool                   `json:"configSupported"`
		Reason    string                  `json:"unsupportedReason"`
		Configs   map[string]kafkaSetting `json:"configs"`
	}) {
		d.known, d.refused, d.all = answer.Supported == nil || *answer.Supported, answer.Reason, answer.Configs
		d.arrange()
	})
}

func (d *kafkaConfigDialog) arrange() {
	word := strings.ToLower(strings.TrimSpace(d.search))
	d.shown = d.shown[:0]
	for _, name := range slices.Sorted(maps.Keys(d.all)) {
		if strings.Contains(strings.ToLower(name), word) {
			d.shown = append(d.shown, name)
		}
	}
}

func (d *kafkaConfigDialog) declare(b *mqBrokers) {
	if !d.open {
		return
	}
	dismissed, closed := dialog{title: tr("Broker configuration"), width: 820, height: 660}.declare(func() {
		ui.Text(tr("Node ID") + ": " + strconv.Itoa(d.broker)).FontSize(13).Color(mutedInk)
		ui.Row().FillWidth().Shrink(0).Gap(8).PadY(10).Items(ui.Center).Children(func() {
			if ui.TextField(&d.search, tr("Search configuration names"), tr("Search configuration names")).Basis(0).Grow(1).Height(32).AutoFocus().Changed() {
				d.arrange()
				ui.Canvas().RequestFrame()
			}
			if enabled(squareButton(tr("Refresh"), lucide.RefreshCw), !d.request.busy).Clicked() {
				ui.After(func() { d.load(b) })
			}
		})
		switch {
		case d.request.failure == "Agent RPC error (-1): Unknown method: mq_get_broker_config":
			mqNotice(tr("The installed Kafka driver does not support broker configuration lookup. Check for a driver update in Driver Manager, then reconnect."))
		case d.request.failure != "":
			mqFailure(d.request.failure)
		case d.all == nil && d.request.busy:
			mqNotice(tr("Loading..."))
		case !d.known:
			mqNotice(strings.TrimSpace(tr("This Kafka broker does not support configuration lookup.") + "\n" + d.refused))
		case len(d.shown) == 0:
			mqNotice(tr("No matching configuration entries"))
		default:
			d.table.columns = []mqColumn{{name: "Name", width: 330, least: 120}, {name: "Value", width: 200, least: 100, grows: 1}, {name: "Source", width: 190, least: 80}}
			d.table.declare(b.page.workspace, tr("Broker configuration"), len(d.shown), 32, nil, func(i, column int) {
				setting := d.all[d.shown[i]]
				switch column {
				case 0:
					mqCellText(d.shown[i]).Mono().FontSize(12)
				case 1:
					value := "—"
					if setting.Sensitive {
						value = "••••"
					} else if setting.Value != nil {
						value = *setting.Value
					}
					mqCellText(value).Mono().FontSize(12)
				case 2:
					mqQuietText(setting.Source).FontSize(12)
				}
			})
		}
	}, nil)
	if dismissed || closed {
		d.open = false
	}
}
