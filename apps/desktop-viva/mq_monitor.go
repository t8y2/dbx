package main

import (
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mqPauses are the seconds between two looks at a server.
var mqPauses = []int{0, 5, 10, 30, 60}

// mqTicker reads something again and again.
type mqTicker struct {
	every int // seconds, or 0
	clock pageClock
}

// tick has to be called in every paint.
func (t *mqTicker) tick(request *mqRequest, load func()) {
	if t.clock.due(time.Duration(t.every)*time.Second) && !request.busy {
		load()
	}
}

func (t *mqTicker) declare(request *mqRequest, load func()) {
	ui.Icon(lucide.Clock).Size(12, 12).Shrink(0).Color(mutedInk)
	ui.Select(&t.every, mqPauses, func(every int) string {
		if every == 0 {
			return tr("Off")
		}
		return strconv.Itoa(every) + "s"
	}).Label(tr("Auto refresh")).Width(84).Height(28).FontSize(12)
	if enabled(pageButton("Refresh", &lucide.RefreshCw, outlineButton), !request.busy || t.every > 0).Clicked() {
		ui.After(load)
	}
}

// mqMonitor shows what a topic holds and how busy it is (MonitoringPanel.vue).
type mqMonitor struct {
	page    *mqPage
	request mqRequest
	ticker  mqTicker
	stats   mqTopicStats
	kafka   kafkaTopicStats
	table   mqTable
	browser *mqBrowser
	pulsar  pulsarMonitor
}

func newMqMonitor(p *mqPage) *mqMonitor {
	m := &mqMonitor{page: p, ticker: mqTicker{every: 5}, table: mqTable{name: "partitions " + p.look().System}}
	if p.is(kafkaQueue) {
		m.browser = newMqBrowser(p, true)
	}
	m.pulsar.table, m.pulsar.writers, m.pulsar.readers = mqTable{name: "pulsar partitions"}, mqTable{name: "partition producers"}, mqTable{name: "partition subscriptions"}
	return m
}

func (m *mqMonitor) load() {
	p := m.page
	if p.topic == nil {
		return
	}
	if !p.is(kafkaQueue) {
		m.loadPulsar()
		return
	}
	mqRead(p, &m.request, "mq.topicStats", map[string]any{"topic": p.ref(p.topic)}, func(stats mqTopicStats) {
		m.stats, m.kafka = stats, readKafkaStats(stats.Raw)
	})
}

// readKafkaStats takes the partitions out of the answer about a topic.
func readKafkaStats(raw json.RawMessage) (stats kafkaTopicStats) {
	_ = json.Unmarshal(raw, &stats) // without partitions there is nothing to show
	slices.SortStableFunc(stats.Partitions, func(a, b kafkaPartition) int { return a.ID - b.ID })
	return stats
}

func (m *mqMonitor) declare() {
	p := m.page
	if p.topic != nil {
		m.ticker.tick(&m.request, m.load)
	}
	mqBar("Monitoring", func() {
		ui.Spacer()
		m.ticker.declare(&m.request, m.load)
	})
	switch {
	case p.topic == nil:
		mqNotice(tr("Select a topic first"))
		return
	case m.request.failure != "":
		mqFailure(m.request.failure)
	}
	if !m.request.done {
		if m.request.busy {
			ui.Row().FillWidth().Basis(0).Grow(1).Gap(8).Center().Children(func() {
				ui.Spinner().Size(18, 18)
				ui.Text(tr("Loading monitoring data...")).FontSize(14).Color(mutedInk)
			})
		}
		return
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Pad(16).Gap(20).Children(func() {
			if p.is(kafkaQueue) {
				m.declareKafka()
			} else {
				m.declarePulsar()
			}
		})
	})
}

type mqCard struct {
	icon    gfx.Icon
	label   string
	value   string
	warning bool
}

// mqCards are numbers about a server, each in a frame, below a title.
func mqCards(title string, cards []mqCard) {
	mqSection(title, func() {
		ui.Row().FillWidth().Gap(12).Children(func() {
			for _, card := range cards {
				ui.Key(card.label)
				tint, edge := blue500, hairline
				if card.warning {
					tint, edge = amber500, amber500.WithAlpha(0.5)
				}
				ui.Row().Basis(0).Grow(1).MinWidth(0).Height(72).PadX(16).Gap(14).Items(ui.Center).Radius(8).Border(1, edge).Background(raised).Children(func() {
					ui.Icon(card.icon).Size(21, 21).Shrink(0).Color(tint)
					ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
						ui.Text(tr(card.label)).FontSize(12).Color(mutedInk).Ellipsis()
						ui.Text(card.value).FontSize(18).Weight(gfx.WeightSemibold).Color(ink).Ellipsis().EllipsisTooltip(true)
					})
				})
			}
		})
	})
}

func mqSection(title string, content func()) {
	ui.Key(title)
	ui.Column().FillWidth().Gap(10).Children(func() {
		if title != "" { // it goes on with the last one
			ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
		}
		content()
	})
}

func (m *mqMonitor) declareKafka() {
	p, stats := m.page, &m.kafka
	var messages, begin, end int64
	healthy, offline, replicas := 0, 0, 0
	leaders := map[int]bool{}
	for i := range stats.Partitions {
		part := &stats.Partitions[i]
		messages, begin, end = messages+part.Messages, begin+part.Begin, end+part.End
		replicas = max(replicas, len(part.Replicas))
		if part.leader() < 0 {
			offline++
			continue
		}
		leaders[part.leader()] = true
		if !part.lagging() {
			healthy++
		}
	}
	count := len(stats.Partitions)
	if stats.Count != nil {
		count = *stats.Count
	}
	if stats.Replicas != nil {
		replicas = *stats.Replicas
	}
	if stats.Messages != nil {
		messages = *stats.Messages
	}
	mqCards("Kafka topic overview", []mqCard{
		{lucide.Layers, "Partitions", strconv.Itoa(count), false}, {lucide.Boxes, "Replication factor", strconv.Itoa(replicas), false},
		{lucide.Hash, "Messages", mqNumber(messages), false}, {lucide.ChartColumn, "Log end offset", mqNumber(end), false},
	})
	mqCards("Offsets & replicas", []mqCard{
		{lucide.Gauge, "Begin offset", mqNumber(begin), false}, {lucide.RadioTower, "Leaders", strconv.Itoa(len(leaders)), false},
		{lucide.ShieldCheck, "ISR healthy", fmt.Sprintf("%d / %d", healthy, count), healthy < count-offline}, {lucide.TriangleAlert, "No leader", strconv.Itoa(offline), offline > 0},
	})
	mqSection("Kafka partitions", func() {
		declareKafkaPartitions(p.workspace, &m.table, stats.Partitions, 48, false)
	})
	ui.Key("messages")
	ui.Column().FillWidth().Gap(10).Children(func() {
		ui.Row().FillWidth().Items(ui.Center).Children(func() {
			ui.Text(tr("Messages")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
			ui.Spacer()
			if mqAction("Message query", outlineButton).Clicked() {
				ui.After(func() { p.show(mqMessagesSide) })
			}
		})
		ui.Column().FillWidth().Height(560).Radius(6).Border(1, hairline).Clip().Children(m.browser.declare)
	})
}

// mqFramed gives a table in a page that scrolls as much room as its rows need, up to a
// point.
func mqFramed(rows int, height float32, table func()) {
	ui.Column().FillWidth().Height(min(float32(rows)*height+36+2, 420)).Radius(6).Border(1, hairline).Clip().Children(table)
}

func declareKafkaPartitions(w *workspace, table *mqTable, parts []kafkaPartition, height float32, brief bool) {
	if len(parts) == 0 {
		mqHint(tr("No partition metrics in the Kafka response"))
		return
	}
	table.columns = []mqColumn{
		{name: "Partition", width: 90, least: 60}, {name: "Begin offset", width: 130, least: 80, grows: 1}, {name: "Log end offset", width: 130, least: 80, grows: 1},
		{name: "Messages", said: trIn("mqMonitoring.tableMessageCount", "Messages"), width: 120, least: 80, grows: 1}, {name: "Leader", width: 80, least: 60}, {name: "Replicas", width: 120, least: 70}, {name: "ISR", width: 120, least: 70}, {name: "Status", width: 130, least: 80},
	}
	if brief { // as the page about clients has them
		table.columns = table.columns[:len(table.columns)-1]
		table.columns[2].name = "Latest offset"
	}
	mqFramed(len(parts), height, func() {
		table.declare(w, tr("Kafka partitions"), len(parts), height, nil, func(i, column int) {
			part := &parts[i]
			switch column {
			case 0:
				mqCellText(strconv.Itoa(part.ID))
			case 1:
				mqCellText(mqNumber(part.Begin))
			case 2:
				mqCellText(mqNumber(part.End))
			case 3:
				mqCellText(mqNumber(part.Messages))
			case 4:
				if part.leader() < 0 {
					mqQuietText("-")
				} else {
					mqCellText(strconv.Itoa(part.leader()))
				}
			case 5:
				mqQuietText(mqList(part.Replicas))
			case 6:
				mqQuietText(mqList(part.InSync))
			case 7:
				switch {
				case part.leader() < 0:
					mqBadge(trIn("mqMonitoring.statusNoLeader", "No leader"), amber500)
				case part.lagging():
					mqBadge(tr("ISR incomplete"), amber500)
				default:
					mqBadge(tr("Healthy"), green500)
				}
			}
		})
	})
}
