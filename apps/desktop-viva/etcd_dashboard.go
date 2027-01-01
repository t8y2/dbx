package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const etcdDashboardKind tabKind = "etcd-dashboard"

// etcdDashboard shows how a cluster is doing, as EtcdDashboard.vue does.
type etcdDashboard struct {
	serverPage
	status   *etcdStatus
	readings metricsPair
	loading  bool
	outdated bool
	failure  string
	loads    int
	every    int // seconds, or zero to read only when asked
	clock    pageClock
}

var etcdPauses = []int{0, 5, 10, 30, 60}

func (w *workspace) openEtcdDashboard(connectionID string) {
	at := target{ConnectionID: connectionID}
	showPage(w, at, func() *etcdDashboard { return &etcdDashboard{serverPage: w.serverPage(at)} })
}

func (*etcdDashboard) kind() tabKind               { return etcdDashboardKind }
func (*etcdDashboard) icon() (gfx.Icon, gfx.Color) { return lucide.Gauge, blue500 }
func (p *etcdDashboard) closed()                   { p.loads++ }
func (p *etcdDashboard) baseTitle() string {
	return cmp.Or(p.title, p.workspace.connectionName(p.at.ConnectionID)+":dashboard")
}

func (p *etcdDashboard) snapshot() savedTab {
	state, _ := json.Marshal(map[string]int{"refreshSeconds": p.every})
	return savedTab{State: state}
}

func (w *workspace) reopenEtcdDashboard(saved savedTab) tabPage {
	var state struct {
		Every int `json:"refreshSeconds"`
	}
	_ = json.Unmarshal(saved.State, &state) // not to read by itself is as good
	page := &etcdDashboard{serverPage: w.serverPage(saved.place())}
	if slices.Contains(etcdPauses, state.Every) {
		page.every = state.Every
	}
	return page
}

func (p *etcdDashboard) load() {
	p.asked, p.loading = true, true
	p.loads++
	w, id, load := p.workspace, p.at.ConnectionID, p.loads
	w.background.run(func() func() {
		status, err := w.core.etcdStatus(id)
		return func() {
			if p.loads != load {
				return
			}
			w.noteOpenConnections()
			p.loading, p.outdated, p.failure = false, false, ""
			if err != nil {
				if p.outdated = outdatedAgent(err); p.outdated {
					p.status, p.every = nil, 0
				} else {
					p.failure = keyProblem(err, false)
				}
				return
			}
			p.status = &status
			p.readings = metricsPair{status.Metrics, p.readings.now}
		}
	})
}

func (p *etcdDashboard) declare() {
	switch {
	case !p.asked:
		p.load()
	case p.clock.due(time.Duration(p.every)*time.Second) && !p.loading:
		p.load()
	}
	if ui.Shortcut(0, "f5") && !p.loading {
		p.load()
	}
	ui.Key("etcd dashboard")
	ui.Column().Fill().Background(paper).Children(func() {
		p.declareBar()
		switch {
		case p.outdated:
			p.declareOutdated()
			return
		case p.status == nil && p.failure == "":
			declareNotice(tr("Loading cluster observation…"), mutedInk, true)
			return
		}
		ui.Scroll().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
			ui.Column().FillWidth().Pad(16).Gap(12).Children(func() {
				if p.failure != "" {
					ui.Column().FillWidth().Pad(12).Gap(4).Radius(8).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.05)).Children(func() {
						ui.Text(tr("Unable to load etcd Dashboard")).FontSize(13).Weight(gfx.WeightMedium).Color(danger)
						ui.Wrap(p.failure).FontSize(12).LineHeight(20).Color(mutedInk).FillWidth()
					})
				}
				if p.status != nil {
					p.declareStatus()
				}
			})
		})
	})
}

func (p *etcdDashboard) declareBar() {
	pageBar(func() {
		ui.Icon(lucide.Gauge).Size(16, 16).Shrink(0).Color(blue500)
		p.workspace.connectionBadge(p.at)
		if version := p.version(); version != "" {
			ui.Row().Height(20).MaxWidth(256).PadX(7).Radius(6).Background(muted).Items(ui.Center).Children(func() {
				ui.Text(trf("etcd %s", version)).FontSize(11).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			})
		}
		ui.Spacer()
		ui.Icon(lucide.Clock).Size(12, 12).Shrink(0).Color(mutedInk)
		ui.Select(&p.every, etcdPauses, func(every int) string {
			if every == 0 {
				return tr("Off")
			}
			return strconv.Itoa(every) + "s"
		}).Label(tr("Auto-refresh")).Width(84).Height(28).FontSize(12)
		if enabled(pageButtonOf("Refresh", &lucide.RefreshCw), !p.loading).Clicked() {
			ui.After(p.load)
		}
	})
}

func pageButtonOf(label string, icon *gfx.Icon) ui.Box { return pageButton(label, icon, outlineButton) }

func (p *etcdDashboard) version() string {
	if p.status == nil {
		return ""
	}
	if m := p.status.Metrics; m != nil && m.texts["serverVersion"] != "" {
		return m.texts["serverVersion"]
	}
	for i := range p.status.Members {
		if member := &p.status.Members[i]; member.Version != "" {
			return member.Version
		}
	}
	return ""
}

func (p *etcdDashboard) declareOutdated() {
	ui.Column().FillWidth().PadX(24).PadTop(80).Items(ui.Center).Children(func() {
		ui.Column().Width(600).Pad(24).Gap(12).Items(ui.Start).Radius(10).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				ui.Icon(lucide.TriangleAlert).Size(18, 18).Color(amber500)
				ui.Text(tr("Dashboard is unavailable with the current etcd Agent")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
			})
			hint("This connection is still using an older Agent that cannot read cluster status. Key browsing and editing remain available.")
			hint("Update the etcd Agent in Driver Manager, then disconnect and reconnect this etcd connection. Select “Check again” when finished.")
			if enabled(compactButton("Check again", &lucide.RefreshCw), !p.loading).Clicked() {
				ui.After(p.load)
			}
		})
	})
}

// dashboardCard is a figure with what it is, and what is beside it.
type dashboardCard struct {
	icon          *gfx.Icon
	name, value   string
	about, second string
	tint          gfx.Color
}

// declareCardRow shows cards side by side, as wide as each other.
func declareCardRow(cards []dashboardCard, large bool) {
	ui.Row().FillWidth().Gap(12).Children(func() {
		for _, card := range cards {
			ui.Key(card.name)
			ui.Column().Basis(0).Grow(1).MinWidth(0).Pad(12).Gap(4).Radius(8).Border(1, hairline).Background(raised).Children(func() {
				ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
					if card.icon != nil {
						ui.Icon(*card.icon).Size(14, 14).Shrink(0).Color(mutedInk)
					}
					ui.Text(card.name).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
				})
				tint := card.tint
				if tint == (gfx.Color{}) {
					tint = ink
				}
				size, line := float32(13), float32(20)
				if large {
					size, line = 20, 28
				}
				ui.Text(card.value).FontSize(size).LineHeight(line).Weight(gfx.WeightSemibold).Color(tint).Ellipsis().EllipsisTooltip(true)
				for _, more := range []string{card.about, card.second} {
					if more != "" {
						ui.Text(more).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis().EllipsisTooltip(true)
					}
				}
			})
		}
	})
}

func (p *etcdDashboard) declareStatus() {
	s := p.status
	health := s.health(p.readings)
	icon, tint := lucide.CircleCheck, newLineInk
	if health != clusterHealthy {
		if icon, tint = lucide.TriangleAlert, changedLineInk; health == clusterCritical {
			tint = danger
		}
	}
	var size, used float64
	for i := range s.Members {
		size += s.Members[i].Size.figure().value
		used += s.Members[i].InUse.figure().value
	}
	fragments := known(0)
	if size > 0 {
		fragments = known(max(0, 1-used/size) * 100)
	}
	declareCardRow([]dashboardCard{
		{icon: &icon, name: tr("Observed health"), value: tr(health), tint: tint},
		{icon: &lucide.Server, name: tr("Reachable members"), value: fmt.Sprintf("%d / %d", s.reachable(), len(s.Members))},
		{icon: &lucide.KeyRound, name: tr("Key count"), value: s.Keys.figure().count()},
		{icon: &lucide.Database, name: tr("Backend size"), value: known(size).bytes()},
		{name: tr("Fragmentation estimate"), value: fragments.percent()},
	}, true)
	ui.Flow().FillWidth().Gap(8).Children(func() {
		pill(tr("cluster")+" "+s.Cluster.shown(), ink)
		pill(tr("revision")+" "+s.Revision.shown(), ink)
		pill(tr("leader")+" "+s.Leader.shown(), ink)
		for _, alarm := range s.Alarms {
			pill(alarm, danger)
		}
		if len(s.Alarms) == 0 {
			pill(tr("No active alarms observed"), mutedInk)
		}
	})
	if m := s.Metrics; m != nil && m.available {
		p.declareMetrics(m)
	} else if m != nil {
		ui.Column().FillWidth().Pad(12).Gap(4).Radius(8).Border(1, amber500.WithAlpha(0.3)).Background(amber500.WithAlpha(0.05)).Children(func() {
			ui.Text(tr("Prometheus metrics are unavailable")).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
			hint("Cluster status remains available. DBX requests /metrics directly from the current etcd endpoint; verify that the resulting URL is reachable from the DBX application.")
			if text := m.texts["error"]; text != "" {
				ui.Wrap(text).FontSize(12).LineHeight(18).Mono().Color(mutedInk).FillWidth()
			}
		})
	}
	p.declareMembers()
}

func declareDashboardPart(icon gfx.Icon, title string, body func()) {
	ui.Key(title)
	ui.Column().FillWidth().Gap(8).Children(func() {
		ui.Row().Gap(6).Items(ui.Center).MarginTop(4).Children(func() {
			ui.Icon(icon).Size(14, 14).Color(mutedInk)
			ui.Text(tr(title)).FontSize(13).Weight(gfx.WeightSemibold).Color(ink)
		})
		body()
	})
}

func (p *etcdDashboard) declareMetrics(m *etcdMetrics) {
	r, get := p.readings, m.get
	ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
			ui.Text(tr("Prometheus runtime metrics")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
			hint("Stable metrics collected from etcd /metrics. Rates are calculated from two adjacent samples.")
		})
		ui.Column().Shrink(0).Gap(2).Items(ui.End).Children(func() {
			ui.Text(m.texts["sourceUrl"]).FontSize(12).Mono().Color(mutedInk)
			ui.Text(tr("Collected at") + " " + get("collectedAtMs").say(func(at float64) string { return time.UnixMilli(int64(at)).Format(time.TimeOnly) })).FontSize(12).Color(mutedInk)
		})
	})
	lag := figure{}
	if done, applied := get("proposalsCommittedTotal"), get("proposalsAppliedTotal"); done.known && applied.known {
		lag = known(max(0, done.value-applied.value))
	}
	requests := r.rate("grpcRequestsTotal")
	failures := etcdPercentOf(r.rate("grpcFailuresTotal"), requests)
	uptime := get("processStartTimeSeconds")
	if uptime.known {
		uptime.value = float64(time.Now().Unix()) - uptime.value
	}
	pending := tr("pending") + " " + get("proposalsPending").count()
	declareCardRow([]dashboardCard{
		{icon: &lucide.Activity, name: tr("gRPC request rate"), value: requests.perSecond(), about: tr("Request failure rate") + " " + failures.percent()},
		{icon: &lucide.Gauge, name: tr("Raft proposals"), value: lag.count(), about: tr("Committed-to-applied gap") + " · " + pending},
		{icon: &lucide.Database, name: tr("Backend quota usage"), value: etcdPercentOf(get("dbSizeMetricBytes"), get("quotaBackendBytes")).percent(), about: get("dbSizeMetricBytes").bytes() + " / " + get("quotaBackendBytes").bytes()},
		{icon: &lucide.Clock3, name: tr("Process uptime"), value: uptime.duration(), about: trf("etcd %s · %s", firstText(m.texts["serverVersion"], "-"), firstText(m.texts["goVersion"], "-"))},
	}, true)
	if !requests.known {
		hint("Refresh again to calculate live rates")
	}
	declareDashboardPart(lucide.Gauge, "Consensus and reliability", func() {
		role := "follower"
		if get("isLeader").value == 1 {
			role = "leader"
		}
		declareCardRow([]dashboardCard{
			{name: tr("Leadership"), value: tr(role), about: tr("Leader changes total") + " " + get("leaderChangesTotal").count() + " · " + tr("known peers") + " " + get("knownPeers").count()},
			{name: tr("Proposal state"), value: pending + " · " + tr("Lag") + " " + lag.count(), about: tr("Failed proposals total") + " " + get("proposalsFailedTotal").count() + " · " + r.rate("proposalsFailedTotal").perSecond()},
			{name: tr("Raft failures"), value: trf("Heartbeat %s", get("heartbeatSendFailuresTotal").count()), about: trf("Read index %s · Slow %s", get("readIndexesFailedTotal").count(), get("slowReadIndexesTotal").count())},
			{name: tr("MVCC revision"), value: get("mvccCurrentRevision").count(), about: tr("Compact revision") + " " + get("mvccCompactRevision").count() + " · " + tr("Slow apply") + " " + get("slowApplyTotal").count()},
		}, false)
	})
	declareDashboardPart(lucide.Activity, "Request load", func() {
		p.declareMethods(m)
		cards := make([]dashboardCard, 0, 4)
		for _, one := range [][2]string{{"Range", "mvccRangeTotal"}, {"Put", "mvccPutTotal"}, {"Delete", "mvccDeleteTotal"}, {"Txn", "mvccTxnTotal"}} {
			cards = append(cards, dashboardCard{name: one[0], value: r.rate(one[1]).perSecond(), about: get(one[1]).count()})
		}
		declareCardRow(cards, false)
	})
	declareDashboardPart(lucide.HardDrive, "Storage and disk", func() {
		declareCardRow([]dashboardCard{
			{name: tr("Disk persistence latency"), value: trf("WAL fsync %s", r.average("walFsyncDuration").milliseconds()), about: trf("WAL write %s · %s", r.average("walWriteDuration").milliseconds(), r.rate("walWriteBytesTotal").bytesPerSecond())},
			{name: "Backend", value: trf("Commit %s", r.average("backendCommitDuration").milliseconds()), about: trf("Snapshot %s · Defrag %s", r.average("backendSnapshotDuration").milliseconds(), r.average("backendDefragDuration").milliseconds())},
			{name: tr("Database state"), value: get("dbSizeInUseMetricBytes").bytes() + " " + tr("in use"), about: tr("Open read transactions") + " " + get("openReadTransactions").count() + " · " + tr("Put bytes") + " " + get("mvccTotalPutSizeBytes").bytes()},
			{name: tr("Background tasks"), value: trf("Defrag %s", get("diskDefragInflight").count()), about: trf("Snapshot apply %s", get("snapshotApplyInProgress").count())},
		}, false)
	})
	declareDashboardPart(lucide.Eye, "Watch state", func() {
		declareCardRow([]dashboardCard{
			{name: tr("Watchers"), value: get("mvccWatcherTotal").count()}, {name: tr("Watch streams"), value: get("mvccWatchStreamTotal").count()},
			{name: tr("Event rate"), value: r.rate("mvccEventsTotal").perSecond()},
			{name: tr("Slow / pending"), value: get("mvccSlowWatcherTotal").count() + " / " + get("mvccPendingEventsTotal").count()},
		}, false)
	})
	declareDashboardPart(lucide.Timer, "Lease lifecycle", func() {
		average := figure{}
		if sum, count := get("leaseTtlSecondsSum"), get("leaseTtlSecondsCount"); sum.known && count.value > 0 {
			average = known(sum.value / count.value)
		}
		declareCardRow([]dashboardCard{
			{name: tr("Granted rate"), value: r.rate("leaseGrantedTotal").perSecond()}, {name: tr("Renewed rate"), value: r.rate("leaseRenewedTotal").perSecond()},
			{name: tr("Revoked / expired"), value: r.rate("leaseRevokedTotal").perSecond() + " / " + r.rate("leaseExpiredTotal").perSecond()},
			{name: tr("Average TTL"), value: average.say(func(v float64) string { return fmt.Sprintf("%.1fs", v) })},
		}, false)
	})
	declareDashboardPart(lucide.Zap, "Runtime resources", func() {
		cpu := r.rate("cpuSecondsTotal")
		cpu.value *= 100
		traffic := func(in, out string) string {
			return "↓ " + r.rate(in).bytesPerSecond() + " · ↑ " + r.rate(out).bytesPerSecond()
		}
		declareCardRow([]dashboardCard{
			{name: tr("Memory"), value: trf("RSS %s", get("residentMemoryBytes").bytes()), about: trf("Heap %s / %s", get("goHeapAllocBytes").bytes(), get("goHeapSysBytes").bytes())},
			{name: tr("Go runtime"), value: trf("%s goroutines", get("goroutines").count()), about: trf("%s threads · GOMAXPROCS %s", get("goThreads").count(), get("goMaxProcs").count())},
			{name: tr("Process resources"), value: trf("CPU %s", cpu.percent()), about: trf("FD %s / %s · %s", get("openFds").count(), get("maxFds").count(), etcdPercentOf(get("openFds"), get("maxFds")).percent())},
		}, false)
		declareCardRow([]dashboardCard{
			{icon: &lucide.Network, name: tr("Client network traffic"), value: traffic("clientReceivedBytesTotal", "clientSentBytesTotal"), about: trf("Peer %s", traffic("peerReceivedBytesTotal", "peerSentBytesTotal"))},
			{name: tr("Process network and GC"), value: traffic("processReceivedBytesTotal", "processTransmittedBytesTotal"), about: trf("GC %s · %s objects", r.average("goGcDuration").milliseconds(), get("goHeapObjects").count())},
		}, false)
	})
	ui.Flow().FillWidth().Gap(8).Children(func() {
		pill(trf("Cluster %s", firstText(m.texts["clusterVersion"], "-")), ink)
		pill(trf("Auth revision %s", get("authRevision").count()), ink)
		pill(trf("Keys %s", get("mvccKeysTotal").count()), ink)
		pill(trf("Health %s / %s", get("healthSuccessTotal").count(), get("healthFailuresTotal").count()), ink)
	})
}

const methodsShown = 12

// busiestMethods are the methods of gRPC with the most requests now, or ever.
func busiestMethods(readings metricsPair) []string {
	totals := readings.now.series["grpcMethodRequestsTotal"]
	methods := slices.Collect(maps.Keys(totals))
	slices.SortFunc(methods, func(a, b string) int {
		rate := func(method string) float64 {
			if f := readings.seriesRate("grpcMethodRequestsTotal", method); f.known {
				return f.value
			}
			return -1
		}
		return cmp.Or(cmp.Compare(rate(b), rate(a)), cmp.Compare(totals[b], totals[a]), cmp.Compare(a, b))
	})
	return methods[:min(len(methods), methodsShown)]
}

func (p *etcdDashboard) declareMethods(m *etcdMetrics) {
	methods := busiestMethods(p.readings)
	if len(methods) == 0 {
		return
	}
	var rows [][]string
	for _, method := range methods {
		failures := seriesFigure(m, "grpcMethodFailuresTotal", method)
		failures.known = true // one that never failed is not listed
		text := failures.count()
		if rate := p.readings.seriesRate("grpcMethodFailuresTotal", method); rate.known {
			text += " (" + rate.perSecond() + ")"
		}
		rows = append(rows, []string{method, seriesFigure(m, "grpcMethodRequestsTotal", method).count(), p.readings.seriesRate("grpcMethodRequestsTotal", method).perSecond(), text, p.readings.latency(method).milliseconds()})
	}
	declareFacts([]listColumn{{"gRPC method", 0}, {"Total", 110}, {"Rate", 110}, {"Failures", 150}, {"Average latency", 120}}, rows, nil)
}

// declareFacts is a table that is only read. tint can color a cell.
func declareFacts(columns []listColumn, rows [][]string, tint func(row, column int) gfx.Color) {
	ui.Column().FillWidth().Radius(8).Border(1, hairline).Clip().Children(func() {
		declareColumns(columns)
		for i, row := range rows {
			ui.KeyInt(i)
			line := ui.Row().FillWidth().Height(32).Shrink(0).PadX(12).Gap(8).Items(ui.Center)
			if i < len(rows)-1 {
				line.DrawOver(drawLowerEdge)
			}
			line.Children(func() {
				for at, column := range columns {
					color := ink
					if tint != nil {
						if own := tint(i, at); own != (gfx.Color{}) {
							color = own
						}
					}
					text := ui.Text(row[at]).FontSize(12).Color(color).Ellipsis().EllipsisTooltip(true)
					if at == 0 {
						text.Mono()
					}
					if column.width > 0 {
						text.Width(column.width).Shrink(0)
					} else {
						text.Basis(0).Grow(1).MinWidth(0)
					}
				}
			})
		}
	})
}

func (p *etcdDashboard) declareMembers() {
	s := p.status
	rows := make([][]string, len(s.Members))
	for i := range s.Members {
		m := &s.Members[i]
		role := "follower"
		switch {
		case m.Learner:
			role = "learner"
		case m.ID != "" && m.ID == s.Leader:
			role = "leader"
		}
		state := tr("unreachable")
		if m.Reachable {
			state = tr("reachable")
		}
		if len(m.Errors) > 0 {
			state = m.Errors[0]
		}
		latency := "-"
		if m.Latency != nil {
			latency = fmt.Sprintf("%d ms", *m.Latency)
		}
		name := m.Endpoint
		if m.Name != "" {
			name = m.Name + " · " + m.Endpoint
		}
		rows[i] = []string{
			name, tr(role), firstText(m.Version, "-"), m.Revision.shown(), m.Term.shown() + " / " + m.Applied.shown(),
			m.Size.figure().bytes() + " / " + m.InUse.figure().bytes(), latency, state,
		}
	}
	declareFacts([]listColumn{{"Endpoint / member", 0}, {"Role", 80}, {"Version", 72}, {"revision", 90}, {"Raft term / applied", 130}, {"DB size / in use", 150}, {"Latency", 70}, {"Status", 130}}, rows, func(row, column int) gfx.Color {
		if m := &s.Members[row]; column == 7 && (!m.Reachable || len(m.Errors) > 0) {
			return danger
		}
		return gfx.Color{}
	})
}
