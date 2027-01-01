package main

import (
	"cmp"
	"encoding/json"
	"fmt"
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

const nacosDashboardKind tabKind = "nacos-dashboard"

// nacosNumbers are measures by their name. Servers tell only some of them.
type nacosNumbers map[string]float64

func (n *nacosNumbers) UnmarshalJSON(text []byte) error {
	var all map[string]any
	if err := json.Unmarshal(text, &all); err != nil {
		return err
	}
	*n = nacosNumbers{}
	for name, value := range all {
		if number, ok := value.(float64); ok {
			(*n)[name] = number
		}
	}
	return nil
}

// nacosNode is a server of a cluster.
type nacosNode struct {
	Address   string   `json:"address"`
	State     string   `json:"state"`
	Alive     *bool    `json:"alive"`
	Site      string   `json:"site"`
	Weight    *float64 `json:"weight"`
	Refreshed string   `json:"lastRefreshTime"`
}

func (n *nacosNode) healthy() bool {
	if n.Alive != nil {
		return *n.Alive
	}
	return slices.Contains([]string{"UP", "ONLINE", "HEALTHY"}, strings.ToUpper(strings.TrimSpace(n.State)))
}

func (n *nacosNode) state() string {
	switch {
	case strings.TrimSpace(n.State) != "":
		return n.State
	case n.Alive == nil:
		return "—"
	case *n.Alive:
		return tr("Healthy")
	}
	return tr("Unhealthy")
}

// nacosSample is what a server says about itself at a time.
type nacosSample struct {
	at         time.Time
	status     string       // is among the metrics
	Namespace  string       `json:"namespace"`
	Namespaces *float64     `json:"namespaceCount"`
	Configs    *float64     `json:"configCount"`
	Services   *float64     `json:"serviceCount"`
	Metrics    nacosNumbers `json:"metrics"`
	Prometheus *struct {
		Source struct {
			Kind        string `json:"kind"`
			Endpoint    string `json:"endpoint"`
			Fingerprint string `json:"fingerprint"`
		} `json:"source"`
		Resource nacosNumbers `json:"resource"`
		Traffic  nacosNumbers `json:"traffic"`
		Config   nacosNumbers `json:"config"`
		Naming   nacosNumbers `json:"naming"`
	} `json:"prometheus"`
	Nodes    []nacosNode `json:"nodes"`
	Warnings []string    `json:"warnings"`
}

func (s *nacosSample) UnmarshalJSON(text []byte) error {
	type plain nacosSample
	if err := json.Unmarshal(text, (*plain)(s)); err != nil {
		return err
	}
	var metrics struct{ Metrics any }
	_ = json.Unmarshal(text, &metrics) // it was read before
	if all, ok := metrics.Metrics.(map[string]any); ok {
		s.status, _ = all["status"].(string)
	}
	return nil
}

// A measure is one of a sample: its group and its name. NaN stands for one that is missing.
func (s *nacosSample) measure(group, name string) float64 {
	numbers := s.Metrics
	if group != "metrics" {
		if s.Prometheus == nil {
			return math.NaN()
		}
		numbers = map[string]nacosNumbers{"resource": s.Prometheus.Resource, "traffic": s.Prometheus.Traffic, "config": s.Prometheus.Config, "naming": s.Prometheus.Naming}[group]
	}
	if number, ok := numbers[name]; ok {
		return number
	}
	return math.NaN()
}

// continues reports whether the counters of both samples are of the same server.
func (s *nacosSample) continues(before *nacosSample) bool {
	if s.Prometheus == nil || before.Prometheus == nil {
		return false
	}
	a, b := &s.Prometheus.Source, &before.Prometheus.Source
	return a.Kind == b.Kind && cmp.Or(a.Fingerprint, a.Endpoint) == cmp.Or(b.Fingerprint, b.Endpoint)
}

// grown is how much a counter grew since the sample before, or NaN when that is not known:
// one that went down was reset.
func (s *nacosSample) grown(before *nacosSample, group, counter string) float64 {
	if !s.continues(before) {
		return math.NaN()
	}
	if grown := s.measure(group, counter) - before.measure(group, counter); grown >= 0 {
		return grown
	}
	return math.NaN()
}

// percent is a share as a server tells it: from 0 to 1, or as percents.
func percent(value float64) float64 {
	switch {
	case !(value >= 0):
		return math.NaN()
	case value <= 1:
		return value * 100
	}
	return min(value, 100)
}

// nacosLine is a line of a chart: of makes its value from a sample and the one before.
type nacosLine struct {
	name  string
	color gfx.Color
	of    func(now, before *nacosSample) float64
}

func gaugeOf(group, name string) func(now, before *nacosSample) float64 {
	return func(now, _ *nacosSample) float64 { return now.measure(group, name) }
}

func rateOf(group, counter string) func(now, before *nacosSample) float64 {
	return func(now, before *nacosSample) float64 {
		return now.grown(before, group, counter) / now.at.Sub(before.at).Seconds()
	}
}

// shareOf is how much one counter grew for each time another did.
func shareOf(part, whole string, scale float64) func(now, before *nacosSample) float64 {
	return func(now, before *nacosSample) float64 {
		all := now.grown(before, "traffic", whole)
		if !(all > 0) {
			return math.NaN()
		}
		return now.grown(before, "traffic", part) / all * scale
	}
}

// either takes the second value where the first is missing.
func either(first, second func(now, before *nacosSample) float64) func(now, before *nacosSample) float64 {
	return func(now, before *nacosSample) float64 {
		if value := first(now, before); !math.IsNaN(value) {
			return value
		}
		return second(now, before)
	}
}

func percentOf(of func(now, before *nacosSample) float64) func(now, before *nacosSample) float64 {
	return func(now, before *nacosSample) float64 { return percent(of(now, before)) }
}

type nacosChart struct {
	title string
	lines []nacosLine
	unit  string
}

func tone(hex uint32) gfx.Color { return gfx.RGB(uint8(hex>>16), uint8(hex>>8), uint8(hex)) }

// nacosCharts are the charts of the page, by their section. The first has no title.
var nacosCharts = []struct {
	title  string
	charts []nacosChart
}{
	{"", []nacosChart{
		{"Service discovery", []nacosLine{
			{"Services", tone(0x3b82f6), either(func(now, _ *nacosSample) float64 { return toldNumber(now.Services) }, gaugeOf("metrics", "serviceCount"))},
			{"Instances", tone(0x22c55e), gaugeOf("metrics", "instanceCount")}, {"Clients", tone(0x8b5cf6), gaugeOf("metrics", "clientCount")},
		}, ""},
		{"Resource utilization", []nacosLine{
			{"CPU", tone(0xf59e0b), percentOf(either(gaugeOf("resource", "cpuRatio"), gaugeOf("metrics", "cpu")))},
			{"Memory", tone(0xef4444), percentOf(either(gaugeOf("resource", "memoryRatio"), gaugeOf("metrics", "mem")))},
		}, "%"},
	}},
	{"Request traffic", []nacosChart{
		{"HTTP / gRPC requests per second", []nacosLine{
			{"HTTP QPS", tone(0x3b82f6), rateOf("traffic", "httpRequestsTotal")}, {"gRPC QPS", tone(0x8b5cf6), rateOf("traffic", "grpcRequestsTotal")},
		}, ""},
		{"Request latency", []nacosLine{
			{"HTTP average", tone(0x3b82f6), shareOf("httpDurationSecondsTotal", "httpDurationCount", 1000)}, {"HTTP P50", tone(0x0ea5e9), gaugeOf("traffic", "httpP50Ms")},
			{"HTTP P95", tone(0x06b6d4), gaugeOf("traffic", "httpP95Ms")}, {"HTTP P99", tone(0x14b8a6), gaugeOf("traffic", "httpP99Ms")},
			{"gRPC average", tone(0x8b5cf6), shareOf("grpcDurationSecondsTotal", "grpcDurationCount", 1000)}, {"gRPC P50", tone(0xa855f7), gaugeOf("traffic", "grpcP50Ms")},
			{"gRPC P95", tone(0xd946ef), gaugeOf("traffic", "grpcP95Ms")}, {"gRPC P99", tone(0xec4899), gaugeOf("traffic", "grpcP99Ms")},
		}, "ms"},
	}},
	{"Reliability", []nacosChart{
		{"Request error rate", []nacosLine{
			{"HTTP errors", tone(0xef4444), percentageOf("httpErrorsTotal", "httpRequestsTotal")}, {"gRPC errors", tone(0xf97316), percentageOf("grpcErrorsTotal", "grpcRequestsTotal")},
		}, "%"},
		{"gRPC executor", []nacosLine{
			{"Pool size", tone(0x3b82f6), gaugeOf("traffic", "executorPoolSize")}, {"Active", tone(0x22c55e), gaugeOf("traffic", "executorActiveCount")},
			{"Queued", tone(0xef4444), gaugeOf("traffic", "executorQueuedTasks")},
		}, ""},
	}},
	{"Configuration center", []nacosChart{
		{"Configuration operations per second", []nacosLine{
			{"Gets", tone(0x3b82f6), rateOf("config", "getConfigTotal")}, {"Publishes", tone(0x22c55e), rateOf("config", "publishTotal")},
		}, ""},
		{"Listeners and pending work", []nacosLine{
			{"Long polling", tone(0x8b5cf6), gaugeOf("config", "longPolling")}, {"Listener clients", tone(0x06b6d4), gaugeOf("config", "listenerClients")},
			{"Listener keys", tone(0x3b82f6), gaugeOf("config", "listenerKeys")}, {"Notify tasks", tone(0xf59e0b), gaugeOf("config", "notifyTasks")},
			{"Client notify tasks", tone(0xef4444), gaugeOf("config", "notifyClientTasks")}, {"Dump tasks", tone(0x64748b), gaugeOf("config", "dumpTasks")},
		}, ""},
	}},
	{"Service discovery", []nacosChart{
		{"Services, instances and clients", []nacosLine{
			{"Services", tone(0x3b82f6), gaugeOf("naming", "serviceCount")}, {"Instances", tone(0x22c55e), gaugeOf("naming", "instanceCount")},
			{"Subscribers", tone(0x8b5cf6), gaugeOf("naming", "subscriberCount")}, {"Clients", tone(0x06b6d4), gaugeOf("naming", "connectionCount")},
		}, ""},
		{"Pushes per second", []nacosLine{
			{"Pushes", tone(0x3b82f6), rateOf("naming", "totalPush")}, {"Failed pushes", tone(0xef4444), rateOf("naming", "failedPush")}, {"Empty pushes", tone(0xf59e0b), rateOf("naming", "emptyPush")},
		}, ""},
		{"Push latency and pending work", []nacosLine{
			{"Average latency", tone(0x3b82f6), gaugeOf("naming", "avgPushCostMs")}, {"Maximum latency", tone(0x8b5cf6), gaugeOf("naming", "maxPushCostMs")},
			{"Pending tasks", tone(0xef4444), gaugeOf("naming", "pushPendingTasks")},
		}, ""},
	}},
}

func percentageOf(part, whole string) func(now, before *nacosSample) float64 {
	share := shareOf(part, whole, 100)
	return func(now, before *nacosSample) float64 { return min(share(now, before), 100) }
}

func toldNumber(number *float64) float64 {
	if number == nil {
		return math.NaN()
	}
	return *number
}

// series are the lines of a chart that have a value.
func (c *nacosChart) series(samples []nacosSample) (series []plot.Series, colors []gfx.Color) {
	for _, line := range c.lines {
		one := plot.Series{Name: tr(line.name)}
		for i := range samples {
			before := &nacosSample{} // the first has none, which only counters need
			if i > 0 {
				before = &samples[i-1]
			}
			if y := line.of(&samples[i], before); !math.IsNaN(y) && !math.IsInf(y, 0) {
				one.Points = append(one.Points, plot.Point{X: float64(samples[i].at.UnixMilli()), Y: y})
			}
		}
		if len(one.Points) > 0 {
			series, colors = append(series, one), append(colors, line.color)
		}
	}
	return series, colors
}

// nacosDashboard shows how busy a server is (NacosDashboard.vue).
type nacosDashboard struct {
	serverPage
	samples []nacosSample
	loading bool
	silent  bool // the user did not ask for it
	failure string
	loads   int
	every   int // seconds, or zero to read only when asked
	clock   pageClock
	plots   map[string]*plot.Plot
	partial bool // the warnings show
	room    float32
}

var nacosPauses = []int{0, 5, 10, 30, 60}

func (w *workspace) openNacosDashboard(connectionID string) {
	at := target{ConnectionID: connectionID}
	showPage(w, at, func() *nacosDashboard { return &nacosDashboard{serverPage: w.serverPage(at), every: 10} })
}

func (w *workspace) reopenNacosDashboard(saved savedTab) tabPage {
	p := &nacosDashboard{serverPage: w.serverPage(saved.place()), every: 10}
	var state struct {
		Every *int `json:"autoRefreshInterval"`
	}
	_ = json.Unmarshal(saved.State, &state) // a tab without a choice is as good
	if p.title = saved.Title; state.Every != nil && slices.Contains(nacosPauses, *state.Every) {
		p.every = *state.Every
	}
	return p
}

func (p *nacosDashboard) snapshot() savedTab {
	state, _ := json.Marshal(map[string]int{"autoRefreshInterval": p.every})
	return savedTab{State: state}
}

func (*nacosDashboard) kind() tabKind               { return nacosDashboardKind }
func (*nacosDashboard) icon() (gfx.Icon, gfx.Color) { return lucide.Gauge, sky }
func (p *nacosDashboard) load()                     { p.read(false) }
func (p *nacosDashboard) closed()                   { p.loads++ }
func (p *nacosDashboard) baseTitle() string {
	return cmp.Or(p.title, p.workspace.connectionName(p.at.ConnectionID)+" - "+tr("Server Dashboard"))
}

func (p *nacosDashboard) read(silent bool) {
	p.asked, p.loading, p.silent = true, true, silent
	p.loads++
	load, w := p.loads, p.workspace
	w.background.run(func() func() {
		var sample nacosSample
		err := w.core.call("nacos.dashboard", map[string]any{"connectionId": p.at.ConnectionID, "passive": silent, "body": struct{}{}}, &sample)
		sample.at = time.Now()
		return func() {
			if p.loads != load {
				return
			}
			p.loading, p.failure = false, ""
			if err != nil {
				p.failure = err.Error()
				return
			}
			p.samples = append(p.samples, sample)
			p.samples = p.samples[max(len(p.samples)-mostSamples, 0):]
		}
	})
}

func (p *nacosDashboard) declare() {
	switch {
	case !p.asked:
		p.load()
	case p.clock.due(time.Duration(p.every)*time.Second) && !p.loading:
		p.read(true)
	}
	ui.Key("nacos dashboard")
	ui.Column().Fill().Background(paper).Children(func() {
		if ui.Shortcut(0, "f5") {
			p.load()
		}
		last := &nacosSample{}
		if n := len(p.samples); n > 0 {
			last = &p.samples[n-1]
		}
		p.declareBar(last)
		if p.failure != "" {
			nacosFailure(p.failure)
		}
		ui.Scroll().FillWidth().Basis(0).Grow(1).Draw(func(d *ui.DrawContext) {
			if p.room != d.Rect.Width {
				p.room = d.Rect.Width
				d.Canvas.RequestFrame()
			}
		}).Children(func() {
			ui.Column().FillWidth().Pad(12).Gap(12).Children(func() {
				p.declareCards(last)
				p.declareCharts()
				p.declareNodes(last.Nodes)
				p.declareWarnings(last.Warnings)
			})
		})
	})
}

func (p *nacosDashboard) declareBar(last *nacosSample) {
	word := func(text string, tint, fill, line gfx.Color) ui.Box {
		return ui.Row().Height(20).MaxWidth(200).PadX(7).Radius(6).Border(1, line).Background(fill).Items(ui.Center).Children(func() {
			ui.Text(text).FontSize(11).Weight(gfx.WeightMedium).Color(tint).Ellipsis()
		})
	}
	pageBar(func() {
		w := p.workspace
		w.connectionLogo(p.at.ConnectionID, true)
		w.connectionBadge(p.at)
		word(tr("Nacos"), ink, muted, muted)
		word(publicNamespace(last.Namespace), ink, gfx.Color{}, hairline)
		if status := last.status; status != "" {
			if strings.EqualFold(status, "UP") {
				word(status, ink, muted, muted)
			} else {
				word(status, danger, danger.WithAlpha(0.1), danger.WithAlpha(0.1))
			}
		}
		source := "OpenAPI"
		if last.Prometheus != nil {
			source = "OpenAPI + Prometheus"
		}
		word(tr(source), ink, gfx.Color{}, hairline)
		ui.Spacer()
		ui.Icon(lucide.Clock).Size(12, 12).Shrink(0).Color(mutedInk)
		ui.Select(&p.every, nacosPauses, func(every int) string {
			if every == 0 {
				return tr("Off")
			}
			return strconv.Itoa(every) + "s"
		}).Label(tr("Auto refresh")).Width(84).Height(28).FontSize(12)
		if enabled(pageButton("Refresh", &lucide.RefreshCw, outlineButton), !p.loading || p.silent).Clicked() {
			ui.After(p.load)
		}
	})
}

// shownCount is a number for a card, or a dash where the server does not tell it.
func shownCount(number float64) string {
	if math.IsNaN(number) {
		return "—"
	}
	return countText(number)
}

func shownSize(bytes float64) string {
	if math.IsNaN(bytes) {
		return "—"
	}
	whole := int64(bytes)
	return formatBytes(&whole)
}

func shownPercent(value float64) string {
	if value = percent(value); math.IsNaN(value) {
		return "—"
	}
	return fmt.Sprintf("%.1f%%", value)
}

type nacosCard struct {
	icon               *gfx.Icon
	name, value, about string
}

func (p *nacosDashboard) declareCards(last *nacosSample) {
	metric := func(name string) float64 { return last.measure("metrics", name) }
	place := publicNamespace(last.Namespace)
	nodes := "—"
	if len(last.Nodes) > 0 {
		healthy := 0
		for i := range last.Nodes {
			if last.Nodes[i].healthy() {
				healthy++
			}
		}
		nodes = fmt.Sprintf("%d / %d", healthy, len(last.Nodes))
	}
	cards := []nacosCard{
		{&lucide.Layers, "Namespaces", shownCount(toldNumber(last.Namespaces)), ""}, {&lucide.Braces, "Configs", shownCount(toldNumber(last.Configs)), place},
		{&lucide.Boxes, "Services", shownCount(toldNumber(last.Services)), place},
	}
	if last.Metrics != nil {
		load := "—"
		if value := metric("load"); !math.IsNaN(value) {
			load = rateNumber(value)
		}
		cards = append(cards, nacosCard{&lucide.Network, "Instances", shownCount(metric("instanceCount")), ""},
			nacosCard{&lucide.Users, "Clients", shownCount(metric("clientCount")), trf("%s connections", shownCount(metric("connectionBasedClientCount")))},
			nacosCard{&lucide.Server, "Healthy nodes", nodes, ""}, nacosCard{&lucide.Cpu, "CPU", shownPercent(metric("cpu")), ""},
			nacosCard{&lucide.HardDrive, "Memory", shownPercent(metric("mem")), trf("Load %s", load)})
	} else {
		cards = append(cards, nacosCard{&lucide.Server, "Healthy nodes", nodes, ""})
	}
	p.declareCardRow(cards)
	cards = nil
	resource := func(name string) float64 { return last.measure("resource", name) }
	add := func(icon *gfx.Icon, name, measure, about string, show func(float64) string) {
		if value := resource(measure); !math.IsNaN(value) {
			cards = append(cards, nacosCard{icon, name, show(value), about})
		}
	}
	add(&lucide.HardDrive, "Heap / memory used", "memoryUsedBytes", trf("Maximum %s", shownSize(resource("memoryMaxBytes"))), shownSize)
	add(&lucide.HardDrive, "RSS memory", "rssBytes", tr("Virtual memory")+" "+shownSize(resource("vmsBytes")), shownSize)
	add(&lucide.Activity, "JVM daemon threads", "jvmDaemonThreads", "", shownCount)
	add(&lucide.Activity, "GC pauses", "gcPauseCount", "", shownCount)
	if len(cards) > 0 {
		p.declareCardRow(cards)
	}
}

func (p *nacosDashboard) declareCardRow(cards []nacosCard) {
	columns := 4
	if p.room < 640 {
		columns = 2
	}
	ui.Column().FillWidth().Gap(12).Children(func() {
		inColumns(columns, len(cards), func(i int) {
			card := &cards[i]
			ui.Column().FillWidth().Height(92).Pad(12).Gap(2).Radius(8).Border(1, hairline).Background(raised).Children(func() {
				ui.Row().Gap(6).Items(ui.Center).Children(func() {
					ui.Icon(*card.icon).Size(14, 14).Shrink(0).Color(mutedInk)
					ui.Text(tr(card.name)).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
				})
				ui.Text(card.value).FontSize(20).LineHeight(28).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
				ui.Text(card.about).FontSize(11).LineHeight(16).Color(mutedInk).Ellipsis()
			})
		})
	})
}

func (p *nacosDashboard) declareCharts() {
	if p.plots == nil {
		p.plots = map[string]*plot.Plot{}
	}
	columns := 1
	if p.room >= 900 {
		columns = 2
	}
	for _, section := range nacosCharts {
		type drawn struct {
			chart  *nacosChart
			series []plot.Series
			colors []gfx.Color
		}
		var charts []drawn
		for i := range section.charts {
			chart := &section.charts[i]
			if series, colors := chart.series(p.samples); len(series) > 0 {
				charts = append(charts, drawn{chart, series, colors})
			}
		}
		if len(charts) == 0 {
			continue
		}
		ui.Key("section " + section.title)
		ui.Column().FillWidth().Gap(12).Children(func() {
			if section.title != "" {
				ui.Text(tr(section.title)).FontSize(12).Weight(gfx.WeightSemibold).Color(ink)
			}
			inColumns(min(columns, len(charts)), len(charts), func(i int) {
				key := section.title + "/" + charts[i].chart.title
				if p.plots[key] == nil {
					p.plots[key] = &plot.Plot{}
				}
				title := tr(charts[i].chart.title)
				if unit := charts[i].chart.unit; unit != "" {
					title += " (" + unit + ")"
				}
				ui.Column().FillWidth().Pad(12).Gap(4).Radius(8).Border(1, hairline).Background(raised).Children(func() {
					ui.Text(title).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk)
					p.plots[key].View(plot.Spec{
						Label: title, Kind: plot.Lines, Time: true, Smooth: true, Compact: true, Series: charts[i].series, Colors: charts[i].colors, Text: mutedInk, Axis: mutedInk, Line: hairline,
					}).FillWidth().Height(160)
				})
			})
		})
	}
}

func (p *nacosDashboard) declareNodes(nodes []nacosNode) {
	ui.Column().FillWidth().Radius(8).Border(1, hairline).Background(raised).Clip().Children(func() {
		ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Center).Children(func() {
			ui.Icon(lucide.Activity).Size(14, 14).Color(mutedInk)
			ui.Text(tr("Cluster nodes")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
			ui.Row().Height(16).PadX(5).Radius(4).Items(ui.Center).Background(muted).Children(func() { ui.Text(strconv.Itoa(len(nodes))).FontSize(10).Color(ink) })
		})
		line := func(cell func(column int)) {
			for column, share := range []float32{3, 1.4, 1.4, 1, 2} {
				ui.Row().Basis(0).Grow(share).MinWidth(0).PadX(12).PadY(8).Items(ui.Center).Children(func() { cell(column) })
			}
		}
		ui.Row().FillWidth().Background(muted.WithAlpha(muted.Alpha * 0.5)).Children(func() {
			line(func(column int) {
				ui.Text(tr([]string{"Address", "State", "Site", "Weight", "Last refresh"}[column])).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis()
			})
		})
		if len(nodes) == 0 {
			ui.Row().FillWidth().PadY(32).Justify(ui.Center).Children(func() {
				ui.Text(tr("Cluster node details are unavailable")).FontSize(12).Color(mutedInk)
			})
		}
		for i := range nodes {
			node := &nodes[i]
			ui.Key(node.Address)
			ui.Row().FillWidth().DrawOver(drawUpperEdge).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.4))).Children(func() {
				line(func(column int) {
					switch column {
					case 0:
						ui.Text(node.Address).FontSize(12).Mono().Color(ink).Ellipsis()
					case 1:
						if node.healthy() {
							nacosBadge(node.state(), ink, muted).Background(muted)
						} else {
							nacosBadge(node.state(), danger, danger.WithAlpha(0.2)).Background(danger.WithAlpha(0.1))
						}
					default:
						weight := "—"
						if node.Weight != nil {
							weight = shortNumber(*node.Weight)
						}
						refreshed := "—"
						if node.Refreshed != "" {
							refreshed = shownAt(node.Refreshed)
						}
						ui.Text([]string{2: cmp.Or(node.Site, "—"), 3: weight, 4: refreshed}[column]).FontSize(12).Color(mutedInk).Ellipsis()
					}
				})
			})
		}
	})
}

func (p *nacosDashboard) declareWarnings(warnings []string) {
	if len(warnings) == 0 {
		return
	}
	ui.Column().FillWidth().PadX(12).PadY(8).Gap(8).Radius(8).Border(1, amber500.WithAlpha(0.3)).Background(amber500.WithAlpha(0.05)).Children(func() {
		label := trf("%d dashboard sources are unavailable", len(warnings))
		fold := ui.ButtonBase(label).FillWidth().Justify(ui.Start).Gap(6).Items(ui.Center).Radius(3).Focus(focusLook())
		fold.Children(func() {
			icon := lucide.ChevronRight
			if p.partial {
				icon = lucide.ChevronDown
			}
			ui.Icon(icon).Size(12, 12).Color(amberStrong)
			ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(amberStrong)
		})
		if fold.Clicked() {
			p.partial = !p.partial
			ui.Canvas().RequestFrame()
		}
		if p.partial {
			for i, warning := range warnings {
				ui.KeyInt(i)
				ui.Wrap(warning).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
			}
		}
	})
}
