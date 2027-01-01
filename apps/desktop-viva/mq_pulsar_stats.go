package main

import (
	"encoding/json"
	"maps"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/plot"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// pulsarStats are the numbers of a topic of Pulsar, or of one of its partitions, as its
// administration tells them.
type pulsarStats struct {
	RateIn        float64                `json:"msgRateIn"`
	RateOut       float64                `json:"msgRateOut"`
	BytesIn       float64                `json:"msgThroughputIn"`
	BytesOut      float64                `json:"msgThroughputOut"`
	BacklogSize   float64                `json:"backlogSize"`
	Backlog       *int64                 `json:"msgBacklog"`
	Producers     []mqProducer           `json:"publishers"`
	Subscriptions map[string]pulsarGroup `json:"subscriptions"`
	Partitions    map[string]pulsarStats `json:"partitions"`
}

type pulsarGroup struct {
	Type      string       `json:"type"`
	Backlog   int64        `json:"msgBacklog"`
	Consumers []mqConsumer `json:"consumers"`
	Acked     int64        `json:"lastAckedTimestamp"`
	Consumed  int64        `json:"lastConsumedTimestamp"`
	Advanced  int64        `json:"lastMarkDeleteAdvancedTimestamp"`
}

func readPulsarStats(raw json.RawMessage) (stats pulsarStats) {
	_ = json.Unmarshal(raw, &stats) // what is missing is not shown
	return stats
}

// waiting is how many messages have not been read yet.
func (s *pulsarStats) waiting() (n int64) {
	if s.Backlog != nil {
		return *s.Backlog
	}
	for _, group := range s.Subscriptions {
		n += group.Backlog
	}
	return n
}

// lag is how long ago the slowest subscription last took a message, in milliseconds.
func (s *pulsarStats) lag(now int64) (slowest int64) {
	for _, group := range s.Subscriptions {
		for _, at := range []int64{group.Acked, group.Consumed, group.Advanced} {
			if at > 0 { // the first that is known counts
				if at <= now {
					slowest = max(slowest, now-at)
				}
				break
			}
		}
	}
	return slowest
}

// pulsarPart is a partition with its name.
type pulsarPart struct {
	name, short string
	pulsarStats
}

func (s *pulsarStats) parts() (parts []pulsarPart) {
	for _, name := range slices.Sorted(maps.Keys(s.Partitions)) {
		parts = append(parts, pulsarPart{name, name[strings.LastIndex(name, "/")+1:], s.Partitions[name]})
	}
	slices.SortStableFunc(parts, func(a, b pulsarPart) int { return partNumber(a.short) - partNumber(b.short) })
	return parts
}

// partNumber is the number at the end of the name of a partition, so that 10 comes after 9.
func partNumber(name string) int {
	n, _ := strconv.Atoi(name[strings.LastIndex(name, "-")+1:])
	return n
}

// pulsarSample is what the charts show of a moment.
type pulsarSample struct {
	at                time.Time
	in, out           float64 // or not a number
	backlog, size, ms float64
}

// pulsarMonitor is what the page about a topic of Pulsar keeps between two looks.
type pulsarMonitor struct {
	stats   pulsarStats
	parts   []pulsarPart
	backlog int64
	samples []pulsarSample
	charts  [4]plot.Plot
	chosen  string // a partition

	table, writers, readers mqTable
}

// loadPulsar reads the numbers of a topic and how many messages wait in it.
func (m *mqMonitor) loadPulsar() {
	p := m.page
	m.request.turn++
	m.request.busy = true
	turn, w := m.request.turn, p.workspace
	parameters := map[string]any{"connectionId": p.at.ConnectionID, "topic": p.ref(p.topic)}
	w.background.run(func() func() {
		var stats mqTopicStats
		var backlog struct {
			Messages int64 `json:"msgBacklog"`
		}
		err := w.core.call("mq.topicStats", parameters, &stats)
		if err == nil {
			err = w.core.call("mq.backlog", parameters, &backlog)
		}
		return func() {
			if m.request.turn != turn {
				return
			}
			if m.request.busy, m.request.failure = false, ""; err != nil {
				m.request.failure = err.Error()
				return
			}
			m.request.done = true
			m.take(stats, backlog.Messages, time.Now())
		}
	})
}

// take keeps what was read, and a sample of it for the charts.
func (m *mqMonitor) take(stats mqTopicStats, backlog int64, now time.Time) {
	s := &m.pulsar
	m.stats, s.stats, s.backlog = stats, readPulsarStats(stats.Raw), backlog
	s.parts = s.stats.parts()
	if !slices.ContainsFunc(s.parts, func(part pulsarPart) bool { return part.name == s.chosen }) {
		if s.chosen = ""; len(s.parts) > 0 {
			s.chosen = s.parts[0].name
		}
	}
	sample := pulsarSample{at: now, in: stats.RateIn, out: stats.RateOut, backlog: float64(backlog), size: stats.BacklogSize, ms: float64(s.stats.lag(now.UnixMilli()))}
	if stats.NoRates {
		sample.in, sample.out = math.NaN(), math.NaN()
	}
	s.samples = append(s.samples, sample)
	s.samples = s.samples[max(len(s.samples)-mostSamples, 0):]
}

const mqHighBacklog = 10 << 20

func (m *mqMonitor) declarePulsar() {
	stats, s := &m.stats, &m.pulsar
	in, out := mqRate(stats.RateIn), mqRate(stats.RateOut)
	if stats.NoRates {
		in, out = "-", "-"
	}
	high := stats.BacklogSize > mqHighBacklog
	mqCards("Message rate", []mqCard{
		{lucide.Download, "Inbound rate", in, false}, {lucide.Upload, "Outbound rate", out, false},
		{lucide.Activity, "Inbound throughput", mqBytes(stats.BytesIn) + "/s", false}, {lucide.ChartColumn, "Outbound throughput", mqBytes(stats.BytesOut) + "/s", false},
	})
	m.declareTrends()
	mqCards("Storage & backlog", []mqCard{
		{lucide.Database, "Storage size", mqBytes(stats.Storage), false}, {lucide.Package, "Backlog size", mqBytes(stats.BacklogSize), high}, {lucide.HardDrive, "Backlog messages", mqNumber(s.backlog), false},
	})
	mqCards("Message counters", []mqCard{{lucide.Send, "Published", mqNumber(stats.Published), false}, {lucide.CircleCheck, "Consumed", mqNumber(stats.Consumed), false}})
	mqCards("Connections", []mqCard{{lucide.Users, "Subscriptions", strconv.Itoa(stats.Subscriptions), false}, {lucide.RadioTower, "Producers", strconv.Itoa(stats.Producers), false}})
	mqSection("Partitions", m.declareParts)
	mqSection("Health", func() {
		ui.Flow().FillWidth().Gap(24).Children(func() {
			for _, sign := range m.health() {
				ui.Key(sign.name)
				ui.Row().Gap(8).Items(ui.Center).Children(func() {
					ui.Text(sign.name + ":").FontSize(13).Color(mutedInk)
					mqBadge(sign.text, sign.tint)
				})
			}
		})
	})
}

type mqSign struct {
	name, text string
	tint       gfx.Color
}

func (m *mqMonitor) health() []mqSign {
	stats := &m.stats
	flow := mqSign{tr("Message flow"), tr("Idle"), mutedInk}
	switch {
	case stats.NoRates:
		flow.text = "-"
	case stats.RateIn > 0 || stats.RateOut > 0:
		flow.text, flow.tint = trIn("mqMonitoring.flowActive", "Active"), green500
	}
	backlog := mqSign{tr("Backlog"), trIn("mqMonitoring.backlogNormal", "Normal"), green500}
	if stats.BacklogSize >= mqHighBacklog {
		backlog.text, backlog.tint = trIn("mqMonitoring.backlogHigh", "High"), amber500
	}
	producers := mqSign{tr("Producers"), trIn("mqMonitoring.producerDisconnected", "None"), mutedInk}
	if stats.Producers > 0 {
		producers.text, producers.tint = trIn("mqMonitoring.producerConnected", "Connected"), green500
	}
	subscriptions := mqSign{tr("Subscriptions"), trIn("mqMonitoring.subscriptionNone", "None"), mutedInk}
	if stats.Subscriptions > 0 {
		subscriptions.text, subscriptions.tint = trIn("mqMonitoring.subscriptionActive", "Active"), green500
	}
	return []mqSign{flow, backlog, producers, subscriptions}
}

func (m *mqMonitor) declareTrends() {
	s := &m.pulsar
	line := func(name string, of func(*pulsarSample) float64) plot.Series {
		series := plot.Series{Name: name}
		for i := range s.samples {
			if y := of(&s.samples[i]); !math.IsNaN(y) {
				series.Points = append(series.Points, plot.Point{X: float64(s.samples[i].at.UnixMilli()), Y: y})
			}
		}
		return series
	}
	chart := func(i int, title string, series ...plot.Series) {
		ui.Key(title)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Pad(12).Gap(8).Radius(8).Border(1, hairline).Background(raised).Children(func() {
			ui.Text(title).FontSize(13).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
			s.charts[i].View(plot.Spec{Label: title, Kind: plot.Lines, Time: true, Smooth: true, Compact: true, Series: series}).FillWidth().Height(170)
		})
	}
	row := func(key string, charts func()) {
		ui.Key(key)
		ui.Row().FillWidth().Gap(12).Children(charts)
	}
	row("rates", func() {
		chart(0, tr("Rate trend")+" (msg/s)", line(trIn("mqMonitoring.chartLegendIn", "In"), func(s *pulsarSample) float64 { return s.in }), line(trIn("mqMonitoring.chartLegendOut", "Out"), func(s *pulsarSample) float64 { return s.out }))
		chart(1, tr("Consumer lag")+" (ms)", line(tr("Consumer lag"), func(s *pulsarSample) float64 { return s.ms }))
	})
	// The web client has both in one chart, each with an axis of its own.
	row("backlog", func() {
		chart(2, tr("Backlog trend"), line(trIn("mqMonitoring.chartLegendMessages", "Messages"), func(s *pulsarSample) float64 { return s.backlog }))
		chart(3, tr("Backlog size"), line(trIn("mqMonitoring.chartLegendBytes", "Bytes"), func(s *pulsarSample) float64 { return s.size }))
	})
}

func (m *mqMonitor) declareParts() {
	p, s := m.page, &m.pulsar
	if len(s.parts) == 0 {
		if p.topic.Partitioned {
			mqHint(tr("No partition metrics from broker"))
		} else {
			mqHint(tr("Non-partitioned topics have no partition details"))
		}
		return
	}
	s.table.columns = []mqColumn{{name: "Partition", width: 180, least: 90, grows: 1}, {name: "In", said: trIn("mqMonitoring.tableInbound", "In"), width: 100, least: 70}, {name: "Out", said: trIn("mqMonitoring.tableOutbound", "Out"), width: 100, least: 70}, {name: "In throughput", width: 110, least: 70}, {name: "Out throughput", width: 110, least: 70},
		{name: "Backlog msgs", width: 100, least: 60}, {name: "Backlog size", width: 100, least: 60}, {name: "Producers", width: 80, least: 50}, {name: "Subscriptions", width: 100, least: 50}}
	mqFramed(len(s.parts), 40, func() {
		s.table.declare(p.workspace, tr("Partitions"), len(s.parts), 40, func(i int, row ui.ListRow) {
			name := s.parts[i].name
			row.Element.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
			if name == s.chosen {
				row.Element.Background(primaryInk.WithAlpha(0.08))
			}
			if row.Element.Clicked() {
				ui.After(func() { s.chosen = name })
			}
		}, func(i, column int) {
			part := &s.parts[i]
			mqCellText([]string{part.short, mqRate(part.RateIn), mqRate(part.RateOut), mqBytes(part.BytesIn) + "/s", mqBytes(part.BytesOut) + "/s", mqNumber(part.waiting()), mqBytes(part.BacklogSize),
				strconv.Itoa(len(part.Producers)), strconv.Itoa(len(part.Subscriptions))}[column])
		})
	})
	at := slices.IndexFunc(s.parts, func(part pulsarPart) bool { return part.name == s.chosen })
	if at < 0 {
		return
	}
	part := &s.parts[at]
	ui.Key("partition")
	ui.Column().FillWidth().Pad(12).Gap(12).Radius(8).Border(1, hairline).Children(func() {
		ui.Text(part.short).FontSize(13).Weight(gfx.WeightSemibold).Color(ink)
		mqSection("Producers", func() {
			if len(part.Producers) == 0 {
				mqHint(tr("No producers"))
				return
			}
			s.writers.columns = []mqColumn{{name: "Name", width: 220, least: 90, grows: 1}, {name: "Rate", width: 110, least: 70}, {name: "Address", width: 200, least: 90, grows: 1}}
			mqFramed(len(part.Producers), 36, func() {
				s.writers.declare(p.workspace, tr("Producers"), len(part.Producers), 36, nil, func(i, column int) {
					one := &part.Producers[i]
					mqCellText([]string{firstText(one.Name, strconv.FormatInt(one.ID, 10)), mqRate(one.RateIn), orDash(one.Address)}[column])
				})
			})
		})
		mqSection("Subscriptions", func() {
			names := slices.Sorted(maps.Keys(part.Subscriptions))
			if len(names) == 0 {
				mqHint(tr("No subscriptions"))
				return
			}
			s.readers.columns = []mqColumn{{name: "Name", width: 220, least: 90, grows: 1}, {name: "Type", width: 120, least: 70}, {name: "Backlog", width: 110, least: 70}, {name: "Consumers", width: 110, least: 70}}
			mqFramed(len(names), 36, func() {
				s.readers.declare(p.workspace, tr("Subscriptions"), len(names), 36, nil, func(i, column int) {
					group := part.Subscriptions[names[i]]
					mqCellText([]string{names[i], orDash(group.Type), mqNumber(group.Backlog), strconv.Itoa(len(group.Consumers))}[column])
				})
			})
		})
	})
}
