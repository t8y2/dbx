package main

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/plot"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// pageClock tells a page when to read again what it shows, while it is on screen.
type pageClock struct {
	next time.Duration
	seen time.Duration // the last paint of the page
}

// due reports whether every has passed since the page last read. It has to be called in
// every paint of the page, and asks for the paint in which it will be.
func (c *pageClock) due(every time.Duration) bool {
	now := ui.Canvas().Now()
	if every <= 0 {
		c.next = 0
		return false
	}
	if c.next == 0 || c.next > now+every || now-c.seen > every+time.Second { // new, or the page was not on screen
		c.next = now + every
	}
	c.seen = now
	due := now >= c.next
	if due {
		c.next = now + every
	}
	ui.Canvas().RequestFrameIn(c.next - now)
	return due
}

// serverSample is what the counters of a server were at a time.
type serverSample struct {
	at     time.Time
	status map[string]float64
}

// rate is how much a counter grew in a second since before. A counter that went down was
// reset, which is no rate.
func (s serverSample) rate(before serverSample, counter string) float64 {
	seconds := s.at.Sub(before.at).Seconds()
	grown := s.status[counter] - before.status[counter]
	if seconds <= 0 || grown < 0 {
		return 0
	}
	return grown / seconds
}

// mostSamples are kept for the charts: some minutes.
const mostSamples = 60

// dashboardPage shows how busy a server is. It follows PostgresDashboard.vue.
type dashboardPage struct {
	serverPage
	version string
	samples []serverSample
	loading bool
	silent  bool // the user did not ask for it
	failure string
	loads   int // tells the reply of the last load from one it replaced
	every   int // seconds, or zero to read only when asked
	clock   pageClock
	charts  [5]plot.Plot
}

func (w *workspace) openDashboard(connectionID string) {
	at := target{ConnectionID: connectionID}
	showPage(w, at, func() *dashboardPage { return newDashboardPage(w, at) })
}

func newDashboardPage(w *workspace, at target) *dashboardPage {
	return &dashboardPage{serverPage: w.serverPage(at), every: 5}
}

func (p *dashboardPage) icon() (gfx.Icon, gfx.Color) { return lucide.Gauge, blue500 }

func (p *dashboardPage) load() { p.read(false) }

func (p *dashboardPage) read(silent bool) {
	p.asked = true
	p.loads++
	p.loading, p.silent = true, silent
	load, w, first := p.loads, p.workspace, p.version == ""
	w.background.run(func() func() {
		request := struct {
			target
			Passive bool `json:"passive"`
		}{p.at, silent}
		sample := serverSample{}
		err := w.core.call("server.status", request, &sample.status)
		sample.at = time.Now()
		version := ""
		if err == nil && first {
			_ = w.core.call("server.version", request, &version) // the page does without it
		}
		return func() {
			if p.loads != load {
				return
			}
			p.loading, p.failure = false, ""
			if err != nil {
				p.failure = err.Error()
				return
			}
			if version != "" {
				p.version = version
			}
			p.samples = append(p.samples, sample)
			p.samples = p.samples[max(len(p.samples)-mostSamples, 0):]
		}
	})
}

func (p *dashboardPage) closed() { p.loads++ }

func (p *dashboardPage) declare() {
	switch {
	case !p.asked:
		p.load()
	case p.clock.due(time.Duration(p.every)*time.Second) && !p.loading:
		p.read(true)
	}
	ui.Key("dashboard")
	ui.Column().Fill().Background(paper).Children(func() {
		if ui.Shortcut(0, "f5") {
			p.load()
		}
		p.declareBar()
		if p.failure != "" {
			ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Background(danger.WithAlpha(0.1)).DrawOver(drawLowerEdge).Children(func() {
				ui.Wrap(p.failure).FontSize(12).LineHeight(16).Color(danger).FillWidth()
			})
		}
		ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
			ui.Column().FillWidth().Pad(12).Gap(12).Children(func() {
				p.declareCards()
				p.declareCharts()
			})
		})
	})
}

var refreshNames = map[int]string{0: "Off", 1: "1s", 2: "2s", 5: "5s", 10: "10s"}

func (p *dashboardPage) declareBar() {
	pageBar(func() {
		w := p.workspace
		ui.Icon(lucide.Gauge).Size(16, 16).Color(ink)
		w.connectionBadge(p.at)
		if p.version != "" {
			ui.Row().Height(20).MaxWidth(256).PadX(7).Radius(6).Background(muted).Items(ui.Center).Children(func() {
				ui.Text(trf("PostgreSQL %s", p.version)).FontSize(11).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			})
		}
		ui.Spacer()
		ui.Icon(lucide.Clock).Size(12, 12).Color(mutedInk)
		ui.Select(&p.every, []int{0, 1, 2, 5, 10}, func(every int) string { return tr(refreshNames[every]) }).Label(tr("Auto-refresh")).Width(84).Height(28).FontSize(12)
		if enabled(pageButton("Refresh", &lucide.RefreshCw, outlineButton), !p.loading || p.silent).Clicked() {
			ui.After(p.load)
		}
	})
}

func (p *dashboardPage) declareCards() {
	var last, before serverSample
	if n := len(p.samples); n > 0 {
		last = p.samples[n-1]
		before = p.samples[max(n-2, 0)]
	}
	status := last.status
	rate := func(counter string) float64 { return last.rate(before, counter) }
	connections := countText(status["connections"])
	if most := status["max_connections"]; most > 0 {
		connections += " / " + countText(most)
	}
	hits := "—"
	if all := status["blks_hit"] + status["blks_read"]; all > 0 {
		hits = fmt.Sprintf("%.2f%%", status["blks_hit"]/all*100)
	}
	cards := []struct {
		icon        *gfx.Icon
		name, value string
	}{
		{&lucide.Gauge, "Transactions / sec", rateNumber(rate("xact_commit") + rate("xact_rollback"))},
		{&lucide.Users, "Connections", connections},
		{&lucide.Activity, "Active queries", countText(status["active_connections"])},
		{&lucide.Database, "Cache hit rate", hits},
		{&lucide.TriangleAlert, "Deadlocks", countText(status["deadlocks"])},
		{&lucide.ArrowDownUp, "Temp files", countText(status["temp_files"])},
		{&lucide.Timer, "Uptime", uptime(status["uptime_seconds"])},
		{&lucide.ArrowDownUp, "WAL rate", byteRate(rate("wal_bytes"))},
	}
	ui.Column().FillWidth().Gap(12).Children(func() {
		for row := range 2 {
			ui.KeyInt(row)
			ui.Row().FillWidth().Gap(12).Children(func() {
				for _, card := range cards[row*4 : row*4+4] {
					ui.Key(card.name)
					ui.Column().Basis(0).Grow(1).Pad(12).Gap(4).Radius(8).Border(1, hairline).Background(raised).Children(func() {
						ui.Row().Gap(6).Items(ui.Center).Children(func() {
							ui.Icon(*card.icon).Size(14, 14).Color(mutedInk)
							ui.Text(tr(card.name)).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
						})
						ui.Text(card.value).FontSize(20).LineHeight(28).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
					})
				}
			})
		}
	})
}

var (
	firstSeries  = gfx.RGB(59, 130, 246)
	secondSeries = gfx.RGB(163, 230, 53)
	thirdSeries  = gfx.RGB(239, 68, 68)
)

// lines are the series of a chart. Each is what of returns for a sample and the one before.
func (p *dashboardPage) lines(names []string, of ...func(now, before serverSample) float64) []plot.Series {
	series := make([]plot.Series, len(names))
	for i, name := range names {
		series[i].Name = tr(name)
		for n := 1; n < len(p.samples); n++ {
			series[i].Points = append(series[i].Points, plot.Point{X: float64(p.samples[n].at.UnixMilli()), Y: of[i](p.samples[n], p.samples[n-1])})
		}
	}
	return series
}

func (p *dashboardPage) declareCharts() {
	value := func(name string) func(now, before serverSample) float64 {
		return func(now, _ serverSample) float64 { return now.status[name] }
	}
	rate := func(names ...string) func(now, before serverSample) float64 {
		return func(now, before serverSample) (sum float64) {
			for _, name := range names {
				sum += now.rate(before, name)
			}
			return sum
		}
	}
	chart := func(i int, title string, series []plot.Series) {
		ui.Key(title)
		ui.Column().Basis(0).Grow(1).Pad(12).Gap(4).Radius(8).Border(1, hairline).Background(raised).Children(func() {
			ui.Text(tr(title)).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk)
			p.charts[i].View(plot.Spec{
				Label: title, Kind: plot.Lines, Time: true, Smooth: true, Compact: true, Series: series,
				Colors: []gfx.Color{firstSeries, secondSeries, thirdSeries}, Text: mutedInk, Axis: mutedInk, Line: hairline,
			}).FillWidth().Height(160)
		})
	}
	row := func(charts func()) { ui.Row().FillWidth().Gap(12).Children(charts) }
	row(func() {
		chart(0, "Server sessions", p.lines([]string{"Total", "Active", "Idle"}, value("connections"), value("active_connections"), value("idle_connections")))
		chart(1, "Block I/O", p.lines([]string{"Read", trIn("serverDashboard.hits", "Hits")}, rate("blks_read"), rate("blks_hit")))
	})
	row(func() {
		chart(2, "Tuples in", p.lines([]string{"INSERT", "UPDATE", "DELETE"}, rate("tup_inserted"), rate("tup_updated"), rate("tup_deleted")))
		chart(3, "Tuples out", p.lines([]string{"Fetched", "Returned"}, rate("tup_fetched"), rate("tup_returned")))
	})
	row(func() {
		chart(4, "Transactions per second", p.lines([]string{"Total", "Commit", "Rollback"}, rate("xact_commit", "xact_rollback"), rate("xact_commit"), rate("xact_rollback")))
	})
}

func countText(value float64) string {
	whole := int64(math.Round(value))
	return formatCount(&whole)
}

// rateNumber keeps up to three decimals, as counters can grow by less than one a second.
func rateNumber(value float64) string {
	whole, rest, _ := strings.Cut(strconv.FormatFloat(value, 'f', 3, 64), ".")
	number, _ := strconv.ParseInt(whole, 10, 64)
	if rest = strings.TrimRight(rest, "0"); rest != "" {
		rest = "." + rest
	}
	return formatCount(&number) + rest
}

func byteRate(value float64) string {
	units := []string{"B", "KB", "MB", "GB", "TB"}
	if value <= 0 {
		return tr("0 B/s")
	}
	unit, decimals := 0, 0
	for value >= 1023.95 && unit < len(units)-1 { // which would be written as 1024.0
		value /= 1024
		unit, decimals = unit+1, 1
	}
	return trf("%s %s/s", strconv.FormatFloat(value, 'f', decimals, 64), tr(units[unit]))
}

func uptime(seconds float64) string {
	total := int(seconds)
	days, hours, minutes := total/86400, total%86400/3600, total%3600/60
	switch {
	case days > 0:
		return trf("%dd %dh %dm", days, hours, minutes)
	case hours > 0:
		return trf("%dh %dm", hours, minutes)
	case minutes > 0:
		return trf("%dm %ds", minutes, total%60)
	}
	return trf("%ds", max(total, 0))
}
