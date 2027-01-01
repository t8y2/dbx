package main

import (
	"bytes"
	"encoding/csv"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// traceEvent is something that ran on a SQL Server.
type traceEvent struct {
	Event    string `json:"event"`
	Time     string `json:"time"` // in UTC
	Database string `json:"database"`
	SQL      string `json:"sql"`
	Duration *int64 `json:"duration"` // in microseconds, as CPU
	CPU      *int64 `json:"cpu"`
	Reads    *int64 `json:"reads"`
	Writes   *int64 `json:"writes"`
	Rows     *int64 `json:"rows"`
	Session  *int64 `json:"session"`
	Login    string `json:"login"`
	Host     string `json:"host"`
	Client   string `json:"client"`
	Result   string `json:"result"`
}

// key tells an event from others at the same time. Equal ones are counted.
func (e *traceEvent) key() string {
	return strings.Join([]string{e.Event, countOr(e.Session, ""), countOr(e.Duration, ""), e.SQL}, "\x01")
}

func countOr(value *int64, none string) string {
	if value == nil {
		return none
	}
	return strconv.FormatInt(*value, 10)
}

// traceCursor is how far the events of a trace have been read. The server returns those of
// the last moment again, as more can have come then.
type traceCursor struct {
	time string
	seen map[string]int // the events of that time
}

// take returns the events of a batch that are new.
func (c *traceCursor) take(batch []traceEvent) (fresh []traceEvent) {
	counts := map[string]map[string]int{}
	for _, event := range batch {
		at, key := counts[event.Time], event.key()
		if at == nil {
			at = map[string]int{}
			counts[event.Time] = at
		}
		at[key]++
		if event.Time > c.time || event.Time == c.time && at[key] > c.seen[key] {
			fresh = append(fresh, event)
		}
	}
	if n := len(batch); n > 0 {
		c.time = batch[n-1].Time
		c.seen = counts[c.time]
	}
	return fresh
}

type traceState uint8

const (
	traceReady traceState = iota
	traceStarting
	traceRunning
	tracePaused
	traceStopping
	traceStopped
	traceFailed
)

const (
	leastTraceEvents, mostTraceEvents   = 100, 5000
	leastTraceMinutes, mostTraceMinutes = 1, 60
)

// tracePage watches what runs in a database of SQL Server. It follows
// SqlServerActivityTracePanel.vue.
type tracePage struct {
	serverPage
	databases  []string
	database   string
	events     string // how many at most, as typed
	minutes    string
	statements bool // also what runs inside of procedures
	state      traceState
	failure    string
	session    string // of the server, to be dropped
	traced     target // what session is of
	runs       int    // tells the reply of an old trace from one of this
	started    time.Time
	elapsed    int // seconds
	reading    bool
	clock      pageClock
	cursor     traceCursor
	found      []traceEvent
	most       int

	shown                      []int // the indexes of the events that match
	stale                      bool
	sql, login, client, number string // what they are narrowed to
	with                       [4]string
	list                       ui.ListState
	chosen                     int    // or less than zero
	detail                     string // the statement of it, which can be selected there
}

func (w *workspace) openTrace(connectionID string) {
	at := target{ConnectionID: connectionID}
	showPage(w, at, func() *tracePage { return newTracePage(w, at) })
}

func newTracePage(w *workspace, at target) *tracePage {
	page := &tracePage{serverPage: w.serverPage(at), events: "1000", minutes: "10", chosen: -1}
	page.list.Label = func(i int) string { return page.found[page.shown[i]].SQL }
	return page
}

func (p *tracePage) icon() (gfx.Icon, gfx.Color) { return lucide.Activity, blue500 }

func (p *tracePage) kind() tabKind { return traceKind }

func (p *tracePage) baseTitle() string {
	if p.title != "" {
		return p.title
	}
	return p.workspace.connectionName(p.at.ConnectionID) + " - " + tr("SQL Server Activity Trace")
}

func (p *tracePage) load() {
	p.asked = true
	w := p.workspace
	w.background.run(func() func() {
		databases, err := w.core.browserDatabases(p.at.ConnectionID, false)
		return func() {
			if err != nil {
				p.failure = err.Error()
				return
			}
			p.databases = nil
			for _, database := range databases {
				p.databases = append(p.databases, database.Name)
			}
			system := []string{"master", "model", "msdb", "tempdb"}
			own := slices.IndexFunc(p.databases, func(name string) bool { return !slices.Contains(system, strings.ToLower(name)) })
			connection := w.connection(p.at.ConnectionID)
			switch {
			case p.database != "" && slices.Contains(p.databases, p.database):
			case connection != nil && slices.Contains(p.databases, connection.Database):
				p.database = connection.Database
			case own >= 0:
				p.database = p.databases[own]
			case len(p.databases) > 0:
				p.database = p.databases[0]
			}
		}
	})
}

// active reports whether there is a trace that can be stopped.
func (p *tracePage) active() bool { return p.state == traceRunning || p.state == tracePaused }

func (p *tracePage) busy() bool { return p.state == traceStarting || p.state == traceStopping }

func (p *tracePage) start() {
	p.runs++
	run, w := p.runs, p.workspace
	p.most = typedNumber(p.events, leastTraceEvents, mostTraceEvents, 1000)
	minutes := typedNumber(p.minutes, leastTraceMinutes, mostTraceMinutes, 10)
	p.events, p.minutes = strconv.Itoa(p.most), strconv.Itoa(minutes)
	p.state, p.failure, p.found, p.chosen, p.stale, p.elapsed, p.cursor = traceStarting, "", nil, -1, true, 0, traceCursor{}
	at := target{ConnectionID: p.at.ConnectionID, Database: p.database}
	request := struct {
		target
		Statements bool `json:"statements"`
		Events     int  `json:"events"`
		Minutes    int  `json:"minutes"`
	}{at, p.statements, p.most, minutes}
	w.background.run(func() func() {
		var trace struct {
			Session string   `json:"session"`
			Problem string   `json:"problem"`
			Version string   `json:"version"`
			Missing []string `json:"missing"`
		}
		err := w.core.call("trace.start", request, &trace)
		return func() {
			if p.runs != run { // the tab was closed since
				if trace.Session != "" {
					w.dropTrace(at, trace.Session, nil)
				}
				return
			}
			if err != nil {
				p.state, p.failure = traceFailed, err.Error()
				return
			}
			if trace.Session == "" {
				p.state = traceFailed
				switch trace.Problem {
				case "version":
					p.failure = trf("SQL Server %s does not support this Extended Events trace. SQL Server 2008 or later is required.", trace.Version)
				case "engine":
					p.failure = tr("This SQL Server edition uses database-scoped Extended Events, which are not supported in the first release.")
				case "alter":
					p.failure = tr("The current login lacks ALTER ANY EVENT SESSION permission.")
				case "view":
					p.failure = tr("The current login lacks the server-state permission required to read trace events.")
				default:
					p.failure = trf("This SQL Server instance is missing required Extended Events capabilities: %s.", strings.Join(trace.Missing, ", "))
				}
				return
			}
			p.state, p.session, p.traced, p.started = traceRunning, trace.Session, at, time.Now()
			p.read(nil)
		}
	})
}

// read takes up what ran since. then is called after it, also when it failed.
func (p *tracePage) read(then func()) {
	p.reading = true
	run, w := p.runs, p.workspace
	request := struct {
		target
		Session string `json:"session"`
		After   string `json:"after"`
	}{p.traced, p.session, p.cursor.time}
	w.background.run(func() func() {
		var batch []traceEvent
		err := w.core.call("trace.read", request, &batch)
		return func() {
			if p.runs != run {
				return
			}
			p.reading = false
			fresh := p.cursor.take(batch)
			if room := max(p.most-len(p.found), 0); len(fresh) > 0 && room > 0 {
				p.found, p.stale = append(p.found, fresh[:min(len(fresh), room)]...), true
			}
			switch {
			case then != nil:
				then()
			case err != nil:
				p.failure = err.Error()
				p.drop(traceFailed)
			case p.state == traceRunning && len(p.found) >= p.most:
				p.workspace.toast(tr("Activity trace stopped after reaching the event limit."))
				p.stop()
			}
		}
	})
}

// stop reads what is left and ends the trace.
func (p *tracePage) stop() {
	if p.session == "" || p.state == traceStopping {
		return
	}
	p.state = traceStopping
	p.runs++ // a reading that is under way is not waited for
	p.read(func() { p.drop(traceStopped) })
}

func (p *tracePage) drop(after traceState) {
	run := p.runs
	p.state = traceStopping
	p.workspace.dropTrace(p.traced, p.session, func(err error) {
		if p.runs != run {
			return
		}
		if p.state = after; err != nil {
			p.state, p.failure = traceFailed, err.Error() // it can be tried again
			return
		}
		p.session = ""
	})
}

func (w *workspace) dropTrace(at target, session string, done func(error)) {
	w.background.run(func() func() {
		err := w.core.call("trace.stop", struct {
			target
			Session string `json:"session"`
		}{at, session}, new(any))
		return func() {
			if done != nil {
				done(err)
			}
		}
	})
}

func (p *tracePage) closed() {
	p.runs++
	if p.session != "" {
		p.workspace.dropTrace(p.traced, p.session, nil)
		p.session = ""
	}
}

func (p *tracePage) follow() {
	with := [4]string{p.sql, p.login, p.client, p.number}
	if !p.stale && with == p.with {
		return
	}
	p.stale, p.with, p.shown = false, with, nil
	for i := range with {
		with[i] = strings.ToLower(strings.TrimSpace(with[i]))
	}
	for i := range p.found {
		event := &p.found[i]
		if strings.Contains(strings.ToLower(event.SQL), with[0]) && strings.Contains(strings.ToLower(event.Login), with[1]) &&
			strings.Contains(strings.ToLower(event.Client+" "+event.Host), with[2]) && (with[3] == "" || countOr(event.Session, "") == with[3]) {
			p.shown = append(p.shown, i)
		}
	}
}

// tick reads every second while the trace runs, and stops it when its time is over.
func (p *tracePage) tick() {
	if !p.active() {
		return
	}
	if p.clock.due(time.Second) {
		p.elapsed = int(time.Since(p.started).Seconds())
		switch {
		case p.elapsed >= 60*typedNumber(p.minutes, leastTraceMinutes, mostTraceMinutes, 10):
			p.workspace.toast(tr("Activity trace stopped after reaching the duration limit."))
			p.stop()
		case p.state == traceRunning && !p.reading:
			p.read(nil)
		}
	}
}

func (p *tracePage) declare() {
	if !p.asked {
		p.load()
	}
	p.tick()
	p.follow()
	ui.Key("trace")
	ui.Column().Fill().Background(paper).Children(func() {
		p.declareBar()
		p.declareOptions()
		p.declareFilters()
		if p.failure != "" {
			ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(8).Items(ui.Center).Background(danger.WithAlpha(0.05)).DrawOver(drawLowerEdge).Children(func() {
				ui.Icon(lucide.TriangleAlert).Size(14, 14).Color(danger)
				ui.Wrap(p.failure).FontSize(12).LineHeight(16).Color(danger).Basis(0).Grow(1)
				if browserButton("Close", lucide.X, danger).Clicked() {
					p.failure = ""
				}
			})
		}
		p.declareEvents()
		if p.chosen >= 0 && p.chosen < len(p.found) {
			p.declareEvent(&p.found[p.chosen])
		}
		ui.Row().FillWidth().Height(28).Shrink(0).PadX(12).Items(ui.Center).DrawOver(drawUpperEdge).Children(func() {
			ui.Text(trf("Showing %d / %d events", len(p.shown), len(p.found))).FontSize(11).Color(mutedInk)
			ui.Spacer()
			ui.Text(tr("Requires ALTER ANY EVENT SESSION and server-state viewing permissions")).FontSize(11).Color(mutedInk).Ellipsis()
		})
	})
}

func (p *tracePage) status() string {
	switch p.state {
	case traceStarting:
		return tr("Starting")
	case traceRunning:
		return trIn("sqlServerTrace.statuses.running", "Running")
	case tracePaused:
		return tr("Polling paused")
	case traceStopping:
		return tr("Stopping")
	case traceStopped:
		return trIn("sqlServerTrace.statuses.stopped", "Stopped")
	case traceFailed:
		return trIn("sqlServerTrace.statuses.error", "Error")
	}
	return trIn("sqlServerTrace.statuses.idle", "Ready")
}

func (p *tracePage) declareBar() {
	pageBar(func() {
		ui.Icon(lucide.Activity).Size(16, 16).Color(ink)
		ui.Text(tr("SQL Server Activity Trace")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
		p.workspace.connectionBadge(p.at)
		state := ui.Row().Height(20).Shrink(0).PadX(7).Radius(6).Background(muted).Items(ui.Center)
		tint := ink
		if p.active() {
			state.Background(primaryInk)
			tint = onPrimary
		}
		state.Children(func() { ui.Text(p.status()).FontSize(11).Weight(gfx.WeightMedium).Color(tint) })
		ui.Spacer()
		if p.active() || p.state == traceStopped {
			ui.Text(trf("%ds", p.elapsed)).FontSize(11).Color(mutedInk)
		}
		switch {
		case p.state == traceRunning:
			if pageButton("Pause polling", &lucide.Pause, outlineButton).Clicked() {
				p.state = tracePaused
			}
		case p.state == tracePaused:
			if pageButton(trIn("sqlServerTrace.resume", "Resume"), &lucide.Play, outlineButton).Clicked() {
				p.state = traceRunning
			}
		default:
			if enabled(pageButton(trIn("sqlServerTrace.start", "Start"), &lucide.Play, primaryButton), p.database != "" && !p.busy() && p.session == "").Clicked() {
				ui.After(p.start)
			}
		}
		if enabled(pageButton(trIn("sqlServerTrace.stop", "Stop"), &lucide.Square, outlineButton), p.session != "" && !p.busy()).Clicked() {
			ui.After(p.stop)
		}
		if enabled(browserButton("Clear events", lucide.Eraser, ink), len(p.found) > 0).Clicked() {
			p.found, p.chosen, p.stale = nil, -1, true
		}
		if enabled(browserButton("Export filtered events as CSV", lucide.Download, ink), len(p.shown) > 0).Clicked() {
			ui.After(p.export)
		}
	})
}

func (p *tracePage) declareOptions() {
	still := p.active() || p.busy()
	ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).PadBottom(9).Gap(8).Items(ui.End).DrawOver(drawLowerEdge).Children(func() {
		part := func(name string, grow float32, control func()) {
			ui.Key(name)
			ui.Column().Basis(0).Grow(grow).MinWidth(0).Gap(4).Items(ui.Start).Children(func() {
				ui.Text(name).FontSize(11).LineHeight(15).Color(mutedInk)
				control()
			})
		}
		part(tr("Database"), 1.1, func() {
			ui.Select(&p.database, withChoice(p.databases, p.database), func(name string) string {
				if name == "" {
					return tr("Select a database")
				}
				return name
			}).Label(tr("Database")).Height(28).FontSize(12).Disabled(still)
		})
		part(tr("Event limit"), 0.9, func() {
			ui.TextField(&p.events, tr("Event limit"), "1000").FillWidth().Height(28).FontSize(12).Disabled(still)
		})
		part(tr("Duration (min)"), 0.9, func() {
			ui.TextField(&p.minutes, tr("Duration (min)"), "10").FillWidth().Height(28).FontSize(12).Disabled(still)
		})
		ui.Row().MinWidth(100).Height(28).Shrink(0).Gap(8).Items(ui.Center).Children(func() {
			ui.Switch(&p.statements, "").Label(trIn("sqlServerTrace.statements", "Statements")).Size(32, 18).Disabled(still).
				Tooltip(tr("Capture statements inside stored procedures. This event can add significant overhead."))
			ui.Text(trIn("sqlServerTrace.statements", "Statements")).FontSize(12).Color(ink)
		})
		warning := ""
		if p.statements {
			warning = tr("Higher overhead")
		}
		ui.Text(warning).FontSize(11).Color(noticeInk).Shrink(0).PadBottom(4)
	})
}

func (p *tracePage) declareFilters() {
	ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).PadBottom(9).Gap(8).Background(muted.WithAlpha(muted.Alpha * 0.1)).DrawOver(drawLowerEdge).Children(func() {
		ui.TextField(&p.sql, tr("Filter procedure or SQL text"), tr("Filter procedure or SQL text")).Icon(lucide.Search).Basis(0).Grow(2).MinWidth(0).Height(28).FontSize(12)
		for _, field := range []struct {
			value *string
			name  string
			grow  float32
		}{{&p.login, trIn("sqlServerTrace.filterLogin", "Login"), 0.8}, {&p.client, tr("Client or host"), 1}, {&p.number, tr("Session ID"), 0.75}} {
			ui.Key(field.name)
			ui.TextField(field.value, field.name, field.name).Basis(0).Grow(field.grow).MinWidth(0).Height(28).FontSize(12)
		}
	})
}

// traceColumn is a column of the list. The statement gets what the others leave.
type traceColumn struct {
	name  string
	width float32
	right bool
	text  func(e *traceEvent) string
}

func (p *tracePage) columns() []traceColumn {
	count := func(of func(e *traceEvent) *int64) func(e *traceEvent) string {
		return func(e *traceEvent) string {
			if value := of(e); value != nil {
				return formatCount(value)
			}
			return "-"
		}
	}
	return []traceColumn{
		{trIn("sqlServerTrace.columns.time", "Time"), 160, false, func(e *traceEvent) string { return localTrace(e.Time) }},
		{trIn("sqlServerTrace.columns.event", "Event"), 128, false, func(e *traceEvent) string { return e.Event }},
		{tr("Procedure / SQL and parameters"), 0, false, func(e *traceEvent) string { return strings.Join(strings.Fields(e.SQL), " ") }},
		{tr("Duration ms"), 80, true, func(e *traceEvent) string { return milliseconds(e.Duration) }},
		{tr("CPU ms"), 80, true, func(e *traceEvent) string { return milliseconds(e.CPU) }},
		{trIn("sqlServerTrace.columns.reads", "Reads"), 80, true, count(func(e *traceEvent) *int64 { return e.Reads })},
		{trIn("sqlServerTrace.columns.writes", "Writes"), 64, true, count(func(e *traceEvent) *int64 { return e.Writes })},
		{trIn("sqlServerTrace.columns.rows", "Rows"), 80, true, count(func(e *traceEvent) *int64 { return e.Rows })},
		{trIn("sqlServerTrace.columns.session", "Session"), 80, true, func(e *traceEvent) string { return countOr(e.Session, "-") }},
		{trIn("sqlServerTrace.columns.login", "Login"), 112, false, func(e *traceEvent) string { return e.Login }},
		{trIn("sqlServerTrace.columns.client", "Client"), 144, false, func(e *traceEvent) string {
			if e.Client == "" {
				return e.Host
			}
			return e.Client
		}},
	}
}

func milliseconds(microseconds *int64) string {
	if microseconds == nil {
		return "-"
	}
	return rateNumber(math.Round(float64(*microseconds)/10) / 100)
}

// localTrace is a time of the server, which is in UTC, as the clock here had it. It is
// written as the browser of the web client does.
func localTrace(utc string) string {
	at, err := time.Parse("2006-01-02 15:04:05.9999999", utc)
	if err != nil {
		return utc
	}
	return at.Local().Format("1/2/2006, 15:04:05")
}

const traceRowHeight = 29

func (p *tracePage) declareEvents() {
	if len(p.shown) == 0 {
		text := "Start tracing, then execute SQL or a stored procedure in another session."
		if len(p.found) > 0 {
			text = "No events match the current filters."
		}
		declareNotice(tr(text), mutedInk, p.state == traceStarting)
		return
	}
	columns := p.columns()
	cells := func(declare func(column *traceColumn), padY float32) {
		for i := range columns {
			column := &columns[i]
			ui.KeyInt(i)
			cell := ui.Row().Shrink(0).PadX(8).PadY(padY).Items(ui.Center)
			if column.width == 0 {
				cell.Width(0).Grow(1) // a long statement must not widen the list
			} else {
				cell.Width(column.width)
			}
			if column.right {
				cell.Justify(ui.End)
			}
			cell.Children(func() { declare(column) })
		}
	}
	ui.Scroll().Sideways().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().MinWidth(1180).Grow(1).FillHeight().Children(func() {
			ui.Row().FillWidth().MinHeight(28).Shrink(0).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.6)).DrawOver(drawLowerEdge).Children(func() {
				cells(func(column *traceColumn) {
					ui.Wrap(column.name).FontSize(11).LineHeight(15).Weight(gfx.WeightMedium).Color(mutedInk)
				}, 6)
			})
			ui.List(&p.list, len(p.shown), func(listed ui.ListRow) {
				at := p.shown[listed.Index]
				row := listed.Element.FillWidth().Height(traceRowHeight).DrawOver(drawLowerEdge).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.35)))
				if at == p.chosen {
					row.Background(primaryInk.WithAlpha(0.05))
				}
				row.Children(func() {
					cells(func(column *traceColumn) {
						value := ui.Text(column.text(&p.found[at])).FontSize(12).Color(ink).Ellipsis()
						if column.width == 0 {
							value.Mono()
						}
					}, 0)
				})
				if row.Clicked() {
					p.chosen = at
				}
			}).Label(tr("SQL Server Activity Trace")).FillWidth().Basis(0).Grow(1)
			if p.list.Changed() {
				if i := p.list.Selected(); i >= 0 && i < len(p.shown) {
					p.chosen = p.shown[i]
				}
			}
		})
	})
}

// declareEvent shows all of the event that was chosen. It is as high as its facts, and
// higher for a long statement.
func (p *tracePage) declareEvent(event *traceEvent) {
	p.detail = event.SQL
	height := min(max(float32(strings.Count(event.SQL, "\n")+1)*16+24, 101), 160)
	ui.Row().FillWidth().Height(height).Shrink(0).Background(muted.WithAlpha(muted.Alpha * 0.1)).DrawOver(drawUpperEdge).Children(func() {
		text := ui.Row().Basis(0).Grow(2).FillHeight().Pad(12)
		text.DrawOver(drawRightEdge)
		text.Children(func() {
			ui.TextArea(&p.detail, tr("Procedure / SQL and parameters"), "").ReadOnly(true).FillWidth().FillHeight().MinHeight(1).Pad(0).
				Border(0, gfx.Color{}).Radius(0).Background(gfx.Color{}).Shadow(gfx.ShadowNone).FontSize(12).LineHeight(16).Mono().Color(ink)
		})
		ui.Column().Basis(0).Grow(1).MinWidth(0).Pad(12).Gap(4).Children(func() {
			fact := func(name, value string) {
				if value == "" {
					value = "-"
				}
				ui.Key(name)
				ui.Row().FillWidth().Gap(8).Children(func() {
					ui.Text(name).FontSize(12).LineHeight(16).Color(mutedInk).Width(90).Shrink(0)
					ui.Text(value).FontSize(12).LineHeight(16).Color(ink).Ellipsis().EllipsisTooltip(true)
				})
			}
			fact(tr("Database"), event.Database)
			fact(trIn("sqlServerTrace.columns.host", "Host"), event.Host)
			fact(trIn("sqlServerTrace.columns.client", "Client"), event.Client)
			fact(trIn("sqlServerTrace.columns.result", "Result"), event.Result)
		})
	})
}

// traceCSV are the events as a spreadsheet opens them.
func traceCSV(events []traceEvent, shown []int) []byte {
	out := bytes.NewBufferString("\ufeff")
	table := csv.NewWriter(out)
	table.UseCRLF = true
	safe := func(text string) string { // what starts like a formula would be one
		if strings.IndexFunc(strings.TrimLeft(text, "\t\r"), func(r rune) bool { return strings.ContainsRune("=+-@", r) }) == 0 {
			return "'" + text
		}
		return text
	}
	part := func(microseconds *int64) string {
		if microseconds == nil {
			return ""
		}
		return strconv.FormatFloat(float64(*microseconds)/1000, 'f', -1, 64)
	}
	_ = table.Write([]string{"time_utc", "event", "database", "sql_text", "duration_ms", "cpu_ms", "logical_reads", "writes", "row_count", "session_id", "login", "host", "client_app", "result"})
	for _, i := range shown {
		e := &events[i]
		_ = table.Write([]string{
			e.Time, e.Event, safe(e.Database), safe(e.SQL), part(e.Duration), part(e.CPU), countOr(e.Reads, ""), countOr(e.Writes, ""), countOr(e.Rows, ""),
			countOr(e.Session, ""), safe(e.Login), safe(e.Host), safe(e.Client), safe(e.Result),
		})
	}
	table.Flush()
	return out.Bytes()
}

func (p *tracePage) export() {
	w := p.workspace
	name := safeFileName(strings.Join([]string{w.connectionName(p.at.ConnectionID), p.database, "activity-trace", time.Now().Format("20060102-150405")}, "-"))
	path, ok := w.askForFile(app.SaveFileOptions{SuggestedName: name + ".csv", DefaultExtension: "csv", Filters: []app.FileFilter{{Name: "CSV", Pattern: "*.csv"}}})
	if !ok {
		return
	}
	w.writeExport(path, string(traceCSV(p.found, p.shown)), "Exported to %s")
}
