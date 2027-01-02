package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// serverSession is a session of the server. What the server does not tell is empty.
type serverSession struct {
	PID         int64  `json:"pid"`
	User        string `json:"user"`
	Database    string `json:"database"`
	Client      string `json:"client"`
	Application string `json:"application"`
	Command     string `json:"command"` // what it does, which only MySQL tells
	State       string `json:"state"`
	Wait        string `json:"wait"`
	Seconds     int64  `json:"seconds"`
	Query       string `json:"query"`
	Own         bool   `json:"own"`    // the one that lists them, which cannot be ended
	Active      bool   `json:"active"` // it runs a statement now
	Locked      bool   `json:"locked"` // it waits for a lock
}

// sessionColumn is a column of the list.
type sessionColumn struct {
	name  string
	kind  sessionColumnKind
	quiet bool
	text  func(s *serverSession) string
}

type sessionColumnKind uint8

const (
	wordColumn  sessionColumnKind = iota
	pidColumn                     // the number of the session
	timeColumn                    // seconds
	queryColumn                   // the statement, which opens in a dialog
)

// numbers are sorted from the highest at first, and set in a fixed width.
func (c *sessionColumn) numbers() bool { return c.kind == pidColumn || c.kind == timeColumn }

var postgresSessions = []sessionColumn{
	{"PID", pidColumn, false, func(s *serverSession) string { return strconv.FormatInt(s.PID, 10) }},
	{"User", wordColumn, false, func(s *serverSession) string { return s.User }},
	{"DB", wordColumn, true, func(s *serverSession) string { return s.Database }},
	{"Client", wordColumn, false, func(s *serverSession) string { return s.Client }},
	{"Application", wordColumn, false, func(s *serverSession) string { return s.Application }},
	{"State", wordColumn, true, func(s *serverSession) string { return s.State }},
	{"Wait", wordColumn, true, func(s *serverSession) string { return s.Wait }},
	{"Time", timeColumn, false, func(s *serverSession) string { return strconv.FormatInt(s.Seconds, 10) }},
	{"Query", queryColumn, true, func(s *serverSession) string { return s.Query }},
}

var mysqlSessions = []sessionColumn{
	{"Id", pidColumn, false, func(s *serverSession) string { return strconv.FormatInt(s.PID, 10) }},
	{"User", wordColumn, false, func(s *serverSession) string { return s.User }},
	{"Host", wordColumn, false, func(s *serverSession) string { return s.Client }},
	{"DB", wordColumn, true, func(s *serverSession) string { return s.Database }},
	{"Command", wordColumn, false, func(s *serverSession) string { return s.Command }},
	{"Time", timeColumn, false, func(s *serverSession) string { return strconv.FormatInt(s.Seconds, 10) }},
	{"State", wordColumn, true, func(s *serverSession) string { return s.State }},
	{"Info", queryColumn, true, func(s *serverSession) string { return s.Query }},
}

// sessionOrder is how the list is sorted. Sessions without a value come last.
type sessionOrder struct {
	column     *sessionColumn
	descending bool
}

func (o sessionOrder) compare(a, b *serverSession) int {
	order := 0
	switch o.column.kind {
	case pidColumn:
		order = cmp.Compare(a.PID, b.PID)
	case timeColumn:
		order = cmp.Compare(a.Seconds, b.Seconds)
	default:
		x, y := o.column.text(a), o.column.text(b)
		if x == "" || y == "" {
			return cmp.Compare(y, x)
		}
		order = compareNatural(x, y)
	}
	if o.descending {
		return -order
	}
	return order
}

func (s *serverSession) matches(columns []sessionColumn, search string) bool {
	return slices.ContainsFunc(columns, func(column sessionColumn) bool {
		return strings.Contains(strings.ToLower(column.text(s)), search)
	})
}

// activeSessions leaves only the sessions that run something now.
type activeSessions struct {
	on      bool
	seconds string // the least they run, as typed
	locks   bool   // only those that wait for a lock
}

func (a activeSessions) shows(s *serverSession) bool {
	if !a.on {
		return true
	}
	least, _ := strconv.ParseInt(strings.TrimSpace(a.seconds), 10, 64) // nothing is typed at first
	return !s.Own && s.Active && s.Seconds >= least && (!a.locks || s.Locked)
}

// sessionsPage lists the sessions of a server and ends them. It follows
// ProcessListPanel.vue for the PostgreSQL and MySQL families.
type sessionsPage struct {
	serverPage
	columns     []sessionColumn
	rows, shown []serverSession
	stale       bool
	loading     bool
	silent      bool // the user did not ask for it
	failure     string
	loads       int // tells the reply of the last load from one it replaced

	search    ui.Field
	searching bool
	narrow    bool   // the controls have no room beside the name
	query     string // what shown was made for, as with
	with      activeSessions
	order     sessionOrder
	list      ui.ListState
	widths    []float32
	chosen    map[int64]bool
	anchor    int64 // where a range of choices starts, or 0

	active  activeSessions
	auto    bool
	every   string // seconds, as typed
	clock   pageClock
	reading string // the statement shown in full
	preview sqlPreview
}

// sessionsState is what the user chose, which comes back with the tab.
type sessionsState struct {
	Search     string `json:"search"`
	Column     int    `json:"sortColumn"` // or less than zero for the time
	Descending bool   `json:"sortDescending"`
	Auto       bool   `json:"autoRefresh"`
	Every      string `json:"intervalSeconds"`
}

func (w *workspace) openSessions(connectionID string) {
	at := target{ConnectionID: connectionID}
	showPage(w, at, func() *sessionsPage {
		return newSessionsPage(w, at, sessionsState{Column: -1, Descending: true, Every: "5"})
	})
}

func newSessionsPage(w *workspace, at target, state sessionsState) *sessionsPage {
	columns := postgresSessions
	if w.effectiveType(at) == "mysql" {
		columns = mysqlSessions
	}
	if state.Column < 0 || state.Column >= len(columns) {
		state.Column = slices.IndexFunc(columns, func(c sessionColumn) bool { return c.kind == timeColumn })
	}
	page := &sessionsPage{
		serverPage: w.serverPage(at), columns: columns, order: sessionOrder{&columns[state.Column], state.Descending},
		auto: state.Auto, every: cmp.Or(state.Every, "5"), chosen: map[int64]bool{},
	}
	page.search.SetText(state.Search)
	page.list.Label = func(i int) string { return trf("Session %d", page.shown[i].PID) }
	return page
}

func (p *sessionsPage) snapshot() savedTab {
	column := slices.IndexFunc(p.columns, func(c sessionColumn) bool { return c.name == p.order.column.name })
	state, _ := json.Marshal(sessionsState{p.search.Text(), column, p.order.descending, p.auto, p.every})
	return savedTab{State: state}
}

// mysql reports whether the list is that of a MySQL server, which has other columns.
func (p *sessionsPage) mysql() bool { return &p.columns[0] == &mysqlSessions[0] }

func (p *sessionsPage) icon() (gfx.Icon, gfx.Color) { return lucide.Activity, blue500 }

func (p *sessionsPage) load() { p.read(false) }

func (p *sessionsPage) closed() { p.loads++ }

func (p *sessionsPage) read(silent bool) {
	p.asked = true
	p.loads++
	p.loading, p.silent = true, silent
	load, w := p.loads, p.workspace
	w.background.run(func() func() {
		var rows []serverSession
		err := w.core.call("server.sessions", struct {
			target
			Passive bool `json:"passive"`
		}{p.at, silent}, &rows)
		return func() {
			if p.loads != load {
				return
			}
			p.loading, p.failure = false, ""
			if err != nil {
				p.failure, p.auto = err.Error(), false
				return
			}
			p.rows, p.stale = rows, true
		}
	})
}

// seconds is how often to read again, from what was typed.
func (p *sessionsPage) seconds() int {
	seconds, err := strconv.Atoi(strings.TrimSpace(p.every))
	if err != nil {
		seconds = 5
	}
	return min(max(seconds, 1), 3600)
}

func (p *sessionsPage) follow() {
	query := strings.ToLower(strings.TrimSpace(p.search.Text()))
	if !p.stale && query == p.query && p.active == p.with {
		return
	}
	p.stale, p.query, p.with = false, query, p.active
	p.shown = slices.DeleteFunc(slices.Clone(p.rows), func(s serverSession) bool { return !s.matches(p.columns, query) || !p.active.shows(&s) })
	slices.SortStableFunc(p.shown, func(a, b serverSession) int { return p.order.compare(&a, &b) })
	// Only what is seen can be chosen.
	seen := map[int64]bool{}
	for i := range p.shown {
		seen[p.shown[i].PID] = !p.shown[i].Own
	}
	for pid := range p.chosen {
		if !seen[pid] {
			delete(p.chosen, pid)
		}
	}
	p.widths = nil
}

// choose turns the choice of a row over, and with a range that of all from the last one.
func (p *sessionsPage) choose(i int, ranged bool) {
	on := !p.chosen[p.shown[i].PID]
	from := i
	if anchor := slices.IndexFunc(p.shown, func(s serverSession) bool { return s.PID == p.anchor }); ranged && anchor >= 0 {
		from = anchor
	} else {
		p.anchor = p.shown[i].PID
	}
	for at := min(from, i); at <= max(from, i); at++ {
		if session := &p.shown[at]; on && !session.Own {
			p.chosen[session.PID] = true
		} else {
			delete(p.chosen, session.PID)
		}
	}
}

// end asks before it ends sessions or, unless terminate, what they run. A production
// server asks once more, and a read-only connection has to be unlocked for it.
func (p *sessionsPage) end(sessions []serverSession, terminate bool) {
	w := p.workspace
	type ending struct {
		target
		PID       int64 `json:"pid"`
		Terminate bool  `json:"terminate"`
	}
	first := sessions[0]
	question := changeQuestion{
		at: p.at, source: fromAdmin, keepGoing: true,
		title: "Cancel running query", action: "Cancel query",
		message: trf("Cancel the running query for session %d (%s)? The session will remain connected.", first.PID, first.User),
		write: func() (statements []string, err error) {
			for _, session := range sessions {
				var sql string
				if err := w.core.call("server.stopStatement", ending{p.at, session.PID, terminate}, &sql); err != nil {
					return nil, err
				}
				statements = append(statements, sql+";")
			}
			return statements, nil
		},
		execute: func(i int) error {
			return w.core.call("server.stop", ending{p.at, sessions[i].PID, terminate}, new(any))
		},
	}
	summary := "Termination requests: %d succeeded, %d failed."
	done, failed := trf("Canceled the running query for session %d", first.PID), "Failed to cancel query: "
	if terminate {
		question.title, question.action = "Terminate session", "Terminate session"
		question.message = trf("Terminate session %d (%s)? The connection is closed immediately and any uncommitted transaction is rolled back.", first.PID, first.User)
		done, failed = trf("Terminated session %d", first.PID), "Failed to terminate session: "
	}
	switch many := len(sessions) > 1; {
	case many && !terminate:
		question.title, question.action = "Cancel selected queries", "Cancel selected queries"
		question.message = trf("Cancel running queries in these %d sessions? The sessions will remain connected.", len(sessions))
		summary = "Cancellation requests: %d succeeded, %d failed."
	case many:
		question.title = "Terminate selected sessions"
		question.message = trf("Terminate these %d sessions? The connections are closed immediately and any uncommitted transactions are rolled back.", len(sessions))
	}
	question.done = func(outcome []error) {
		var failures []string
		for i, err := range outcome {
			if err != nil {
				failures = append(failures, fmt.Sprintf("%d: %s", sessions[i].PID, err))
			}
		}
		switch {
		case len(sessions) == 1 && outcome[0] != nil:
			w.toaster.Show(tr(failed)+outcome[0].Error(), "", ui.ToastError)
		case len(sessions) == 1:
			w.toast(done)
		default:
			told := trf(summary, len(outcome)-len(failures), len(failures))
			if len(failures) > 0 {
				w.toaster.Show(told, strings.Join(failures, "\n"), ui.ToastError)
			} else {
				w.toast(told)
			}
			clear(p.chosen)
		}
		p.read(true)
	}
	w.changes.ask(w, question)
}

func (p *sessionsPage) declare() {
	every := time.Duration(0)
	if p.auto {
		every = time.Duration(p.seconds()) * time.Second
	}
	switch {
	case !p.asked:
		p.load()
	case p.clock.due(every) && !p.loading && !p.workspace.changes.question.open: // what is asked about stays in the list
		p.read(true)
	}
	p.follow()
	ui.Key("sessions")
	ui.Column().Fill().Background(paper).Children(func() {
		if ui.Shortcut(0, "f5") {
			p.load()
		}
		p.declareBar()
		if connection := p.workspace.connection(p.at.ConnectionID); connection != nil && hasActivityFilter(connection.DatabaseType, connection.DriverProfile) {
			p.declareActive()
		}
		if p.failure != "" {
			ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Background(danger.WithAlpha(0.1)).DrawOver(drawLowerEdge).Children(func() {
				ui.Wrap(p.failure).FontSize(12).LineHeight(16).Color(danger).FillWidth()
			})
		}
		switch {
		case p.loading && p.rows == nil:
			declareNotice(tr("Loading..."), mutedInk, true)
		case len(p.shown) > 0:
			p.declareTable()
		case p.failure == "" && (p.query != "" || p.active.on && len(p.rows) > 0):
			declareNotice(tr("No matching rows"), mutedInk, false)
		case p.failure == "":
			declareNotice(tr("No active sessions."), mutedInk, false)
		}
	})
	p.declareStatement()
}

func (p *sessionsPage) declareBar() {
	name := func() {
		w := p.workspace
		ui.Icon(lucide.Activity).Size(16, 16).Color(ink)
		ui.Text(tr("Process List")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
		w.connectionBadge(p.at)
		ui.Row().Height(20).PadX(7).Radius(6).Background(muted).Items(ui.Center).Children(func() {
			ui.Text(trf("%d sessions", len(p.shown))).FontSize(11).Weight(gfx.WeightMedium).Color(ink)
		})
	}
	// Where there is no room beside the name the controls are under it, in as many lines as
	// they take.
	bar := ui.Row()
	if p.narrow {
		bar = ui.Column().PadY(4).Gap(4)
	}
	bar.FillWidth().MinHeight(44).Shrink(0).PadX(12).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.2))
	bar.DrawOver(func(d *ui.DrawContext) {
		drawLowerEdge(d)
		room := 970 + wider("Auto-refresh", "Refresh", "Terminate selected sessions (%d)")
		if p.mysql() {
			room += 200 + wider("Cancel selected queries (%d)")
		}
		if narrow := d.Rect.Width < room; narrow != p.narrow {
			p.narrow = narrow
			d.Canvas.RequestFrame()
		}
	})
	bar.Children(func() {
		title := ui.Row().Gap(8).Items(ui.Center)
		controls := ui.Row().Grow(1).Justify(ui.End)
		if p.narrow {
			title.FillWidth()
			controls = ui.Flow().FillWidth().Justify(ui.End)
		}
		title.Children(name)
		controls.Gap(8).Items(ui.Center).Children(p.declareControls)
	})
}

func (p *sessionsPage) declareControls() {
	ending := func(label string, icon *gfx.Icon, terminate bool) {
		if enabled(foldingButton(trf(label, len(p.chosen)), icon, dangerButton, false), len(p.chosen) > 0).Clicked() {
			chosen := slices.DeleteFunc(slices.Clone(p.shown), func(s serverSession) bool { return !p.chosen[s.PID] })
			ui.After(func() { p.end(chosen, terminate) })
		}
	}
	if p.mysql() {
		ending("Cancel selected queries (%d)", &lucide.Ban, false)
	}
	ending("Terminate selected sessions (%d)", &lucide.PlugZap, true)
	search := ui.TextFieldBase(&p.search, tr("Filter sessions"), tr("Filter sessions")).Icon(lucide.Search).Width(198).Height(28).FontSize(12).
		Radius(6).Border(1, hairline).Background(raised).PlaceholderColor(mutedInk)
	if p.searching {
		p.searching = false
		search.RequestFocus()
	}
	ui.Checkbox(&p.auto, tr("Auto-refresh")).FontSize(12).Weight(gfx.WeightRegular).Gap(6)
	ui.TextField(&p.every, tr("Seconds between refreshes"), "").Width(56).Height(28).FontSize(12)
	ui.Text(tr("s")).FontSize(11).Color(mutedInk)
	if enabled(pageButton("Refresh", &lucide.RefreshCw, outlineButton), !p.loading || p.silent).Clicked() {
		ui.After(p.load)
	}
}

// declareActive has what the list is narrowed to besides the search.
func (p *sessionsPage) declareActive() {
	a := &p.active
	ui.Flow().FillWidth().PadX(12).PadY(5).PadBottom(6).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		smallCheck(&a.on, "Active SQL only")
		if !a.on {
			return
		}
		label := tr("Query duration")
		if p.mysql() { // which counts from the last change of the state
			label = tr("Time in current state")
		}
		ui.Row().Gap(6).Items(ui.Center).Children(func() {
			ui.Text(label + " ≥").FontSize(12).Color(mutedInk)
			ui.TextField(&a.seconds, label, "0").Width(80).Height(24).FontSize(12)
			ui.Text(tr("s")).FontSize(12).Color(mutedInk)
		})
		smallCheck(&a.locks, "Lock waits only")
	})
}

const (
	sessionRowHeight = 37
	sessionCheck     = 38 // the width of the column with the check boxes
	sessionActions   = 250
	mostQueryWidth   = 448
)

// measure makes the columns as wide as what is in them.
func (p *sessionsPage) measure() {
	canvas := ui.Canvas()
	p.widths = make([]float32, len(p.columns))
	for i := range p.columns {
		column := &p.columns[i]
		width := canvas.TextWidthWeight(tr(column.name), 12, gfx.WeightMedium) + 16
		for at := range p.shown {
			text := column.text(&p.shown[at])
			size := canvas.TextWidth(text, 12)
			if column.kind != wordColumn { // in a fixed width
				size = float32(textCells(text)) * 7.3
			}
			if column.kind == pidColumn && p.shown[at].Own {
				size += 36
			}
			width = max(width, size)
		}
		if column.kind == queryColumn {
			width = min(width, mostQueryWidth-24)
		}
		p.widths[i] = width + 24
	}
}

func (p *sessionsPage) declareTable() {
	if p.widths == nil {
		p.measure()
	}
	width := float32(sessionCheck + sessionActions)
	for _, column := range p.widths {
		width += column
	}
	ui.Scroll().Sideways().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().MinWidth(width).Grow(1).FillHeight().Children(func() {
			p.declareHeadings()
			ui.List(&p.list, len(p.shown), p.declareRow).Label(tr("Process List")).FillWidth().Basis(0).Grow(1)
		})
	})
}

func (p *sessionsPage) declareHeadings() {
	ui.Row().FillWidth().Height(34).Shrink(0).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.4)).DrawOver(drawLowerEdge).Children(func() {
		selectable := len(p.shown)
		if slices.ContainsFunc(p.shown, func(s serverSession) bool { return s.Own }) {
			selectable--
		}
		all := selectable > 0 && len(p.chosen) == selectable
		ui.Row().Width(sessionCheck).Shrink(0).PadLeft(12).Children(func() {
			box := ui.Checkbox(&all, "").Label(tr("Select eligible loaded sessions in the current filter")).Size(14, 14)
			if box.Changed() {
				clear(p.chosen)
				p.anchor = 0
				for i := range p.shown {
					if all && !p.shown[i].Own {
						p.chosen[p.shown[i].PID] = true
					}
				}
			}
		})
		for i := range p.columns {
			column := &p.columns[i]
			ui.Key(column.name)
			heading := ui.ButtonBase(tr(column.name)).Width(p.widths[i]).Shrink(0).FillHeight().PadX(12).Gap(4).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(accent))
			heading.Children(func() {
				ui.Text(tr(column.name)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
				if p.order.column == column {
					icon := lucide.ArrowUp
					if p.order.descending {
						icon = lucide.ArrowDown
					}
					ui.Icon(icon).Size(12, 12).Color(ink)
				}
			})
			if heading.Clicked() {
				if p.order.column == column {
					p.order.descending = !p.order.descending
				} else {
					p.order = sessionOrder{column, column.numbers()}
				}
				p.stale = true
				ui.Canvas().RequestFrame()
			}
		}
		ui.Spacer()
		ui.Text(tr("Actions")).FontSize(12).Weight(gfx.WeightMedium).Color(ink).MarginRight(12)
	})
}

func (p *sessionsPage) declareRow(listed ui.ListRow) {
	session := p.shown[listed.Index]
	row := listed.Element.FillWidth().Height(sessionRowHeight).Items(ui.Center).DrawOver(drawLowerEdge).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.4)))
	if session.Own {
		row.Background(primaryInk.WithAlpha(0.05))
	}
	row.Children(func() {
		ui.Row().Width(sessionCheck).Shrink(0).PadLeft(12).Children(func() {
			on := p.chosen[session.PID]
			box := ui.Checkbox(&on, "").Label(trf("Select session %d", session.PID)).Size(14, 14).Disabled(session.Own)
			if box.Changed() {
				p.choose(listed.Index, box.ClickModifiers()&gfx.ModifierShift != 0)
			}
		})
		for i := range p.columns {
			column := &p.columns[i]
			ui.KeyInt(i)
			value := column.text(&session)
			var cell ui.Box
			opens := column.kind == queryColumn && value != ""
			if opens {
				cell = ui.ButtonBase(tr("Statement")).Justify(ui.Start).Tooltip(tr("Statement"))
			} else {
				cell = ui.Row()
			}
			cell.Width(p.widths[i]).Shrink(0).FillHeight().PadX(12).Gap(4).Items(ui.Center).Children(func() {
				shown := strings.Join(strings.Fields(value), " ") // a statement on one line
				if !column.numbers() && column.name != "User" {
					shown = cmp.Or(shown, "—")
				}
				text := ui.Text(shown).FontSize(12).Color(ink).Ellipsis()
				if column.quiet {
					text.Color(mutedInk)
				}
				if column.kind != wordColumn {
					text.Mono()
				}
				if column.kind == pidColumn && session.Own {
					ui.Row().Height(16).PadX(4).Radius(4).Border(1, hairline).Items(ui.Center).Children(func() { ui.Text(tr("you")).FontSize(10).Color(ink) })
				}
			})
			if opens && cell.Clicked() {
				p.reading = value
				p.preview.show(dialectFor(p.workspace.databaseType(p.at)), value)
			}
		}
		ui.Spacer()
		ui.Row().Gap(4).Shrink(0).MarginRight(12).Children(func() {
			for _, ending := range []struct {
				label     string
				icon      *gfx.Icon
				terminate bool
				own       string
			}{
				{"Cancel query", &lucide.Ban, false, "You cannot cancel a query on your own session"},
				{"Terminate session", &lucide.PlugZap, true, "You cannot terminate your own session"},
			} {
				button := ui.ButtonBase(tr(ending.label)).Height(24).PadX(6).Gap(4).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(danger.WithAlpha(0.1))).Focus(focusLook())
				button.Children(func() {
					ui.Icon(*ending.icon).Size(14, 14).Color(danger)
					ui.Text(tr(ending.label)).FontSize(11).Weight(gfx.WeightMedium).Color(danger)
				})
				if session.Own {
					button.Tooltip(tr(ending.own))
				}
				if enabled(button, !session.Own).Clicked() {
					ui.After(func() { p.end([]serverSession{session}, ending.terminate) })
				}
			}
		})
	})
}

// declareStatement shows all of a statement that has no room in its row.
func (p *sessionsPage) declareStatement() {
	if p.reading == "" {
		return
	}
	closeID := dialogPart("session statement", "leave")
	copied, leave := false, false
	dismissed, closed := dialog{title: tr("Statement"), width: 672, focus: closeID}.declare(func() {
		p.preview.declareText(true, p.workspace.height*0.6)
	}, func() {
		ui.Spacer()
		copied = textButton(tr("Copy"), outlineButton, &lucide.Copy).Clicked()
		leave = textButton(tr("Close"), outlineButton, nil).Hit(closeID, tr("Close")).Clicked()
	})
	if copied {
		p.workspace.copyText(p.reading)
	}
	if leave || dismissed || closed {
		p.reading = ""
	}
}
