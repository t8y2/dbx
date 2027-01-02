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
	at        time.Time
	status    map[string]float64
	variables [][2]string // all the server told, with MySQL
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

// dashboardPage shows how busy a server is. It follows PostgresDashboard.vue and
// MySqlDashboard.vue.
type dashboardPage struct {
	serverPage
	server  serverVersion
	samples []serverSample
	loading bool
	silent  bool // the user did not ask for it
	failure string
	loads   int // tells the reply of the last load from one it replaced
	every   int // seconds, or zero to read only when asked
	clock   pageClock
	charts  [5]plot.Plot

	found  [][2]string // the variables that are shown
	search ui.Field
	query  string // what found was made for
	folded bool   // the list of the variables
	list   ui.ListState
}

type serverVersion struct {
	Product        string  `json:"product"`
	Version        string  `json:"version"`
	MaxConnections float64 `json:"maxConnections"`
}

// identity is the product and its version as serverIdentityLabel of the web client writes
// them: openGauss and KingbaseES tell both in one text.
func (v serverVersion) identity() string {
	version := strings.TrimSpace(v.Version)
	digits := strings.TrimPrefix(strings.ToLower(version), "v")
	if strings.HasPrefix(strings.ToLower(version), strings.ToLower(v.Product)) || digits == "" || digits[0] < '0' || digits[0] > '9' {
		return version
	}
	return v.Product + " " + version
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
	load, w, first := p.loads, p.workspace, p.server.Version == ""
	w.background.run(func() func() {
		request := struct {
			target
			Passive bool `json:"passive"`
		}{p.at, silent}
		var status struct {
			Counters  map[string]float64 `json:"counters"`
			Variables [][2]string        `json:"variables"`
		}
		err := w.core.call("server.status", request, &status)
		sample := serverSample{time.Now(), status.Counters, status.Variables}
		var version serverVersion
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
			if version.Version != "" {
				p.server = version
			}
			p.samples = append(p.samples, sample)
			p.samples = p.samples[max(len(p.samples)-mostSamples, 0):]
			if n := len(p.samples); n > 1 {
				p.samples[n-2].variables = nil // only the last are shown
			}
			p.find()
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
				if p.mysql() {
					p.declareVariables()
				}
			})
		})
	})
}

var refreshNames = map[int]string{0: "Off", 1: "1s", 2: "2s", 5: "5s", 10: "10s"}

func (p *dashboardPage) declareBar() {
	pageBar(func() {
		w := p.workspace
		w.connectionLogo(p.at.ConnectionID, true)
		w.connectionBadge(p.at)
		if p.server.Version != "" {
			ui.Row().Height(20).MaxWidth(256).PadX(7).Radius(6).Background(muted).Items(ui.Center).Children(func() {
				ui.Text(p.server.identity()).FontSize(11).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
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

func (p *dashboardPage) mysql() bool { return p.workspace.effectiveType(p.at) == "mysql" }

type metricCard struct {
	icon        *gfx.Icon
	name, value string
}

func (p *dashboardPage) declareCards() {
	var last, before serverSample
	if n := len(p.samples); n > 0 {
		last = p.samples[n-1]
		before = p.samples[max(n-2, 0)]
	}
	status := last.status
	rate := func(counter string) float64 { return last.rate(before, counter) }
	number := func(count, most float64) string {
		if most > 0 {
			return countText(count) + " / " + countText(most)
		}
		return countText(count)
	}
	share := func(part, all float64) string {
		if all > 0 {
			return fmt.Sprintf("%.2f%%", part/all*100)
		}
		return "—"
	}
	cards := []metricCard{
		{&lucide.Gauge, "Transactions / sec", rateNumber(rate("xact_commit") + rate("xact_rollback"))},
		{&lucide.Users, "Connections", number(status["connections"], status["max_connections"])},
		{&lucide.Activity, "Active queries", countText(status["active_connections"])},
		{&lucide.Database, "Cache hit rate", share(status["blks_hit"], status["blks_hit"]+status["blks_read"])},
		{&lucide.TriangleAlert, "Deadlocks", countText(status["deadlocks"])},
		{&lucide.ArrowDownUp, "Temp files", countText(status["temp_files"])},
		{&lucide.Timer, "Uptime", uptime(status["uptime_seconds"])},
		{&lucide.ArrowDownUp, "WAL rate", byteRate(rate("wal_bytes"))},
	}
	if p.mysql() {
		asked := status["Innodb_buffer_pool_read_requests"]
		cards = []metricCard{
			{&lucide.Gauge, "Queries / sec", rateNumber(rate(last.queries()))},
			{&lucide.Users, "Connections", number(status["Threads_connected"], p.server.MaxConnections)},
			{&lucide.Activity, "Threads running", countText(status["Threads_running"])},
			{&lucide.ArrowDownUp, "Traffic in", byteRate(rate("Bytes_received"))},
			{&lucide.ArrowDownUp, "Traffic out", byteRate(rate("Bytes_sent"))},
			{&lucide.TriangleAlert, "Slow queries", countText(status["Slow_queries"])},
			{&lucide.Timer, "Uptime", uptime(status["Uptime"])},
			{&lucide.Database, "InnoDB hit rate", share(max(asked-status["Innodb_buffer_pool_reads"], 0), asked)},
		}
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

// queries is the counter of all statements. Some servers do not have that of those in
// routines too.
func (s serverSample) queries() string {
	if _, ok := s.status["Queries"]; ok {
		return "Queries"
	}
	return "Questions"
}

var (
	firstSeries  = gfx.RGB(59, 130, 246)
	secondSeries = gfx.RGB(163, 230, 53)
	thirdSeries  = gfx.RGB(239, 68, 68)
	// Those of MySQL have others.
	sessionSeries = []gfx.Color{gfx.RGB(20, 184, 166)}
	trafficSeries = []gfx.Color{firstSeries, gfx.RGB(139, 92, 246)}
	commandSeries = []gfx.Color{firstSeries, gfx.RGB(34, 197, 94), gfx.RGB(245, 158, 11), thirdSeries}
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
	written, colors := rateNumber, []gfx.Color{firstSeries, secondSeries, thirdSeries}
	chart := func(i int, title string, series []plot.Series) {
		ui.Key(title)
		ui.Column().Basis(0).Grow(1).Pad(12).Gap(4).Radius(8).Border(1, hairline).Background(raised).Children(func() {
			ui.Text(tr(title)).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk)
			p.charts[i].View(plot.Spec{
				Label: title, Kind: plot.Lines, Time: true, Smooth: true, Compact: true, Series: series, Format: written,
				Colors: colors, Text: mutedInk, Axis: mutedInk, Line: hairline,
			}).FillWidth().Height(160)
		})
	}
	row := func(charts func()) { ui.Row().FillWidth().Gap(12).Children(charts) }
	if p.mysql() {
		queries := func(now, before serverSample) float64 { return now.rate(before, now.queries()) }
		row(func() {
			chart(0, "Queries per second", p.lines([]string{"QPS"}, queries))
			colors = sessionSeries
			chart(1, "Sessions per second", p.lines([]string{"Sessions"}, rate("Connections")))
		})
		row(func() {
			written, colors = byteText, trafficSeries
			chart(2, "Network traffic /s", p.lines([]string{"In", "Out"}, rate("Bytes_received"), rate("Bytes_sent")))
			written, colors = rateNumber, commandSeries
			chart(3, "Commands per second", p.lines([]string{"SELECT", "INSERT", "UPDATE", "DELETE"}, rate("Com_select"), rate("Com_insert"), rate("Com_update"), rate("Com_delete")))
		})
		return
	}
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

// find looks for the variables with what is typed in their name or value.
func (p *dashboardPage) find() {
	p.query = p.search.Text()
	p.found = nil
	if len(p.samples) == 0 {
		return
	}
	query := strings.ToLower(strings.TrimSpace(p.query))
	for _, variable := range p.samples[len(p.samples)-1].variables {
		if strings.Contains(strings.ToLower(variable[0]), query) || strings.Contains(strings.ToLower(variable[1]), query) {
			p.found = append(p.found, variable)
		}
	}
}

// declareVariables lists everything the server tells of itself.
func (p *dashboardPage) declareVariables() {
	if p.query != p.search.Text() {
		p.find()
	}
	ui.Column().FillWidth().Radius(8).Border(1, hairline).Background(raised).Clip().Children(func() {
		open := !p.folded
		head := ui.DisclosureBase(&open, tr("Status variables")).FillWidth().Height(33).PadX(12).Gap(8).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.4))).Focus(focusLook())
		head.Children(func() {
			icon := lucide.ChevronRight
			if open {
				icon = lucide.ChevronDown
			}
			ui.Icon(icon).Size(14, 14).Color(ink)
			ui.Text(tr("Status variables")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
			ui.Row().Height(16).PadX(5).Radius(4).Background(muted).Items(ui.Center).Children(func() {
				ui.Text(strconv.Itoa(len(p.found))).FontSize(10).Weight(gfx.WeightMedium).Color(ink)
			})
		})
		p.folded = !open
		if !open {
			return
		}
		ui.Row().FillWidth().Height(38).PadX(8).Items(ui.Center).DrawOver(drawUpperEdge).Children(func() {
			ui.TextFieldBase(&p.search, tr("Filter status variables"), tr("Filter status variables")).Icon(lucide.Search).FillWidth().Height(28).FontSize(12).Radius(6).PlaceholderColor(mutedInk)
		})
		const height = 25
		ui.List(&p.list, len(p.found), func(listed ui.ListRow) {
			variable := p.found[listed.Index]
			listed.Element.FillWidth().Height(height).PadX(12).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.4))).Children(func() {
				ui.Text(variable[0]).FontSize(12).Mono().Color(mutedInk).Ellipsis().EllipsisTooltip(true).Width(400).Shrink(1)
				ui.Text(variable[1]).FontSize(12).Mono().Color(ink).Ellipsis().EllipsisTooltip(true).Basis(0).Grow(1)
			})
		}).Label(tr("Status variables")).FillWidth().Height(min(float32(len(p.found))*height, 384)).DrawOver(drawUpperEdge)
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

func byteRate(value float64) string { return trf("%s/s", byteText(value)) }

func byteText(value float64) string {
	units := []string{"B", "KB", "MB", "GB", "TB"}
	unit, decimals := 0, 0
	for value >= 1023.95 && unit < len(units)-1 { // which would be written as 1024.0
		value /= 1024
		unit, decimals = unit+1, 1
	}
	return strconv.FormatFloat(max(value, 0), 'f', decimals, 64) + " " + tr(units[unit])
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
