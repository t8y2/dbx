package main

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// rocketGroupKinds are what a consumer group can be (rocketmqConsumerGroupTypes.ts).
var rocketGroupKinds = []string{"NORMAL", "FIFO", "SYSTEM", "UNKNOWN"}

func rocketGroupText(value string) string {
	switch value {
	case "FIFO":
		return trIn("mqSubscriptions.rocketmqGroupType.fifo", "Ordered")
	case "SYSTEM":
		return trIn("mqSubscriptions.rocketmqGroupType.system", "System")
	case "UNKNOWN":
		return trIn("mqSubscriptions.rocketmqGroupType.unknown", "Unknown")
	}
	return trIn("mqSubscriptions.rocketmqGroupType.normal", "Normal")
}

func (s *mqSubscription) rocketKind() string {
	switch kind := strings.ToUpper(strings.TrimSpace(firstText(s.GroupType, s.Type))); kind {
	case "FIFO", "ORDER", "ORDERLY":
		return "FIFO"
	case "SYSTEM", "UNKNOWN":
		return kind
	}
	return "NORMAL"
}

func (s *mqSubscription) rocketMode() string {
	if strings.EqualFold(strings.TrimSpace(s.Model), "BROADCASTING") {
		return trIn("mqSubscriptions.rocketmqGroupMode.broadcasting", "Broadcast")
	}
	return trIn("mqSubscriptions.rocketmqGroupMode.clustering", "Cluster")
}

var rocketGroupBar = mqFilterBar("Type filter", func(check func(value, text string)) {
	for _, kind := range rocketGroupKinds {
		check(kind, rocketGroupText(kind))
	}
})

// rocketGroups lists the consumer groups of a cluster (SubscriptionsPanel.vue).
type rocketGroups struct {
	page    *mqPage
	request mqRequest
	richer  mqRequest // who is connected, which takes the server longer
	search  string
	kinds   map[string]bool
	all     []mqSubscription
	shown   []int
	table   mqTable
	detail  rocketGroupDetail
	config  rocketGroupForm
}

func newRocketGroups(p *mqPage) *rocketGroups {
	return &rocketGroups{page: p, kinds: map[string]bool{"NORMAL": true, "FIFO": true, "UNKNOWN": true}, table: mqTable{name: "rocket groups"}}
}

// everywhere stands for all topics.
func (p *mqPage) everywhere() mqTopicRef {
	no := false
	return mqTopicRef{mqPlace: p.where(), Persistent: true, Partitioned: &no}
}

func (g *rocketGroups) load() {
	p := g.page
	fields := map[string]any{"topic": p.everywhere()}
	g.richer = mqRequest{turn: g.richer.turn + 1}
	mqRead(p, &g.request, "mq.subscriptions", fields, func(all []mqSubscription) {
		g.all = all
		g.arrange()
		if name := p.subscription; name != "" { // the user comes from a topic
			for i := range all {
				if p.subscription = ""; all[i].Name == name {
					g.detail.show(g, &all[i])
				}
			}
		}
		mqRead(p, &g.richer, "mq.enrichedSubscriptions", fields, func(richer []mqSubscription) {
			for i := range g.all {
				if at := slices.IndexFunc(richer, func(s mqSubscription) bool { return s.Name == g.all[i].Name }); at >= 0 {
					g.all[i] = richer[at]
				}
			}
			g.arrange()
			if d := &g.detail; d.open {
				for i := range g.all {
					if g.all[i].Name == d.group.Name && !slices.Equal(g.all[i].Topics, d.group.Topics) {
						d.show(g, &g.all[i])
					}
				}
			}
		})
	})
}

func (g *rocketGroups) arrange() {
	word := strings.ToLower(strings.TrimSpace(g.search))
	g.shown = g.shown[:0]
	for i := range g.all {
		if g.kinds[g.all[i].rocketKind()] && strings.Contains(strings.ToLower(g.all[i].Name), word) {
			g.shown = append(g.shown, i)
		}
	}
}

func (g *rocketGroups) declare() {
	mqBar("Consumer groups", func() {
		if mqSearch(&g.search, "Search consumer group").Changed() {
			g.arrange()
			ui.Canvas().RequestFrame()
		}
		if len(g.all) > 0 {
			kind := 0
			for i := range g.all {
				if g.kinds[g.all[i].rocketKind()] {
					kind++
				}
			}
			ui.Text(fmt.Sprintf("%d / %d", len(g.shown), kind)).FontSize(13).Color(mutedInk)
		}
		if g.richer.busy {
			ui.Text(tr("Loading online details...")).FontSize(13).Color(mutedInk).Ellipsis()
		}
		ui.Spacer()
		mqRefresh(&g.request, g.load)
	})
	if rocketGroupBar(g.kinds) {
		g.arrange()
		ui.Canvas().RequestFrame()
	}
	if g.richer.failure != "" && g.request.failure == "" {
		ui.Row().FillWidth().Shrink(0).PadX(16).PadY(8).Children(func() {
			ui.Wrap(trf("Online member/topic details could not be loaded (%s). Showing the fast list only.", g.richer.failure)).FontSize(12).LineHeight(18).Color(amber500).FillWidth()
		})
	}
	switch {
	case g.request.failure != "":
		mqFailure(g.request.failure)
	case g.request.busy && len(g.all) == 0:
		mqNotice(tr("Loading..."))
	case len(g.all) == 0:
		mqNotice(tr("No consumer groups"))
	case len(g.shown) == 0:
		mqNotice(tr("No matching consumer groups"))
	default:
		g.declareTable()
	}
	g.detail.declare(g)
	g.config.declare(g)
}

func (g *rocketGroups) declareTable() {
	p := g.page
	g.table.columns = []mqColumn{{name: "Subscription name", width: 240, least: 120, grows: 1.4}, {name: "Type", width: 100, least: 70}, {name: "Mode", width: 110, least: 70}, {name: "Subscribed topics", width: 220, least: 100, grows: 1},
		{name: "Consumers", width: 100, least: 70}, {name: "Actions", width: 220, least: 120}}
	g.table.declare(p.workspace, tr("Consumer groups"), len(g.shown), 42, func(i int, row ui.ListRow) {
		row.Element.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
		if row.Element.Clicked() {
			group := g.all[g.shown[i]]
			ui.After(func() { g.detail.show(g, &group) })
		}
	}, func(i, column int) {
		group := g.all[g.shown[i]]
		switch column {
		case 0:
			mqCellText(group.Name).Weight(gfx.WeightMedium)
		case 1:
			kind, tint := group.rocketKind(), mutedInk
			if kind == "FIFO" {
				tint = blue500
			}
			mqBadge(rocketGroupText(kind), tint)
		case 2:
			mqBadge(group.rocketMode(), mutedInk)
		case 3:
			mqQuietText(orDash(strings.Join(group.Topics, ", ")))
		case 4:
			if group.Online == nil {
				mqQuietText("-")
			} else {
				mqCellText(strconv.Itoa(*group.Online))
			}
		case 5:
			if mqAction("Details", outlineButton).Clicked() {
				ui.After(func() { g.detail.show(g, &group) })
			}
			if mqAction("Config", outlineButton).Clicked() {
				ui.After(func() { g.config.show(g, group.Name) })
			}
			if mqAction("Delete", dangerButton).Clicked() {
				ui.After(func() {
					p.ask("Delete", trf("Delete subscription \"%s\"? This action cannot be undone.", group.Name), mqOperation("Delete consumer group", "consumer group", group.Name),
						"mq.deleteSubscription", map[string]any{"topic": p.everywhere(), "sub": group.Name, "force": false}, g.load)
				})
			}
		}
	})
}

type rocketProgress struct {
	Backlog int64 `json:"msgBacklog"`
	Parts   []struct {
		Queue  int    `json:"partition"`
		At     int64  `json:"currentOffset"`
		End    int64  `json:"endOffset"`
		Lag    int64  `json:"lag"`
		Broker string `json:"brokerName"`
		Last   int64  `json:"lastTimestamp"` // 0 when it is not known
		Client string `json:"consumerClient"`
	} `json:"partitions"`
}

// last is when a message was last taken.
func (r *rocketProgress) last() (at int64) {
	for i := range r.Parts {
		at = max(at, r.Parts[i].Last)
	}
	return at
}

func rocketTime(ms int64) string {
	if ms <= 0 {
		return "-"
	}
	return time.UnixMilli(ms).Format("2006-01-02 15:04:05")
}

// rocketTaken is how far a group has read a topic.
type rocketTaken struct {
	topic    string
	progress rocketProgress
	failure  string
	table    mqTable
}

// rocketGroupDetail tells who is in a group and how far it has read
// (RocketMqConsumerGroupDialogs.vue).
type rocketGroupDetail struct {
	open    bool
	group   mqSubscription
	request mqRequest
	members []mqConsumer
	taken   []*rocketTaken
	table   mqTable
}

func (d *rocketGroupDetail) show(g *rocketGroups, group *mqSubscription) {
	*d = rocketGroupDetail{open: true, group: *group, request: mqRequest{turn: d.request.turn}, table: mqTable{name: "rocket members"}}
	d.load(g)
}

func (d *rocketGroupDetail) load(g *rocketGroups) {
	p := g.page
	d.request.turn++
	d.request.busy, d.request.failure = true, ""
	turn, w, id := d.request.turn, p.workspace, p.at.ConnectionID
	all, name, topics := p.everywhere(), d.group.Name, slices.Compact(slices.Sorted(slices.Values(d.group.Topics)))
	w.background.run(func() func() {
		var members []mqConsumer
		err := w.core.call("mq.consumers", map[string]any{"connectionId": id, "topic": all, "sub": name}, &members)
		var taken []*rocketTaken
		for _, topic := range topics {
			if topic = strings.TrimSpace(topic); topic == "" || err != nil {
				continue
			}
			one := &rocketTaken{topic: topic, table: mqTable{name: "rocket progress"}}
			ref := all
			ref.Topic = topic
			if err := w.core.call("mq.backlog", map[string]any{"connectionId": id, "topic": ref, "sub": name}, &one.progress); err != nil {
				one.failure = err.Error() // the others are still good to know
			}
			taken = append(taken, one)
		}
		return func() {
			if d.request.turn != turn {
				return
			}
			if d.request.busy, d.request.done = false, true; err != nil {
				d.request.failure = err.Error()
				return
			}
			d.members, d.taken = members, taken
		}
	})
}

// mqFacts are names and values below each other.
func mqFacts(facts ...string) {
	ui.Column().FillWidth().Gap(6).Children(func() {
		for i := 0; i+1 < len(facts); i += 2 {
			ui.Key(facts[i])
			ui.Row().FillWidth().Gap(12).Items(ui.Start).Children(func() {
				ui.Text(facts[i]).FontSize(13).LineHeight(20).Color(mutedInk).Width(150).Shrink(0).Ellipsis()
				ui.Wrap(orDash(facts[i+1])).FontSize(13).LineHeight(20).Color(ink).Basis(0).Grow(1).MinWidth(0).OverflowWrap(ui.OverflowWrapAnywhere)
			})
		}
	})
}

func (d *rocketGroupDetail) declare(g *rocketGroups) {
	w := g.page.workspace
	mqSheet(&d.open, "consumer group", trf("Consumer group details: %s", d.group.Name), 960, func() {
		online := "-"
		if d.group.Online != nil {
			online = strconv.Itoa(*d.group.Online)
		}
		mqSection("Overview", func() {
			mqFacts(tr("Type"), rocketGroupText(d.group.rocketKind()), tr("Mode"), d.group.rocketMode(), tr("Consumers"), online, tr("Subscribed topics"), strings.Join(d.group.Topics, ", "))
		})
		mqProblem(d.request.failure)
		ui.Key("members")
		ui.Column().FillWidth().Gap(10).Children(func() {
			ui.Row().FillWidth().Items(ui.Center).Children(func() {
				ui.Text(tr("Online terminals")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
				ui.Spacer()
				mqRefresh(&d.request, func() { d.load(g) })
			})
			switch {
			case len(d.members) == 0 && d.request.busy:
				mqHint(tr("Loading..."))
			case len(d.members) == 0:
				mqHint(tr("No online consumers"))
			default:
				d.table.columns = []mqColumn{{name: "Name", width: 400, least: 100, grows: 1}, {name: "Address", width: 260, least: 100, grows: 1}}
				mqFramed(len(d.members), 36, func() {
					d.table.declare(w, tr("Online terminals"), len(d.members), 36, nil, func(i, column int) {
						mqCellText([]string{d.members[i].Name, orDash(d.members[i].Address)}[column])
					})
				})
			}
		})
		mqSection("Consumption details", func() {
			if len(d.taken) == 0 {
				if d.request.busy {
					mqHint(tr("Loading..."))
				} else {
					mqHint(tr("No consumption details"))
				}
			}
			for _, one := range d.taken {
				ui.Key(one.topic)
				ui.Column().FillWidth().Gap(8).Children(func() { one.declare(w) })
			}
		})
	})
}

func (t *rocketTaken) declare(w *workspace) {
	backlog := "-"
	if t.failure == "" {
		backlog = mqNumber(t.progress.Backlog)
	}
	ui.Row().FillWidth().Gap(20).Items(ui.Center).Children(func() {
		for _, fact := range [][2]string{{tr("Topic"), t.topic}, {trIn("mqSubscriptions.consumeDelay", "Backlog"), backlog}, {tr("Last consumption time"), rocketTime(t.progress.last())}} {
			ui.Key(fact[0])
			ui.Text(fact[0] + ": " + fact[1]).FontSize(13).Color(ink).Ellipsis()
		}
	})
	switch {
	case t.failure != "":
		mqProblem(t.failure)
		return
	case len(t.progress.Parts) == 0:
		mqHint(tr("No queue consumption progress"))
		return
	}
	// The web client has the names of the program of RocketMQ here, in every language.
	t.table.columns = []mqColumn{{name: "broker", said: "broker", width: 120, least: 70, grows: 1}, {name: "queue", said: "queue", width: 70, least: 50}, {name: "consumerClient", said: "consumerClient", width: 200, least: 90, grows: 2},
		{name: "brokerOffset", said: "brokerOffset", width: 110, least: 70}, {name: "consumerOffset", said: "consumerOffset", width: 120, least: 70}, {name: "diffTotal", said: "diffTotal", width: 90, least: 60}, {name: "lastTimestamp", said: "lastTimestamp", width: 150, least: 90}}
	mqFramed(len(t.progress.Parts), 34, func() {
		t.table.declare(w, t.topic, len(t.progress.Parts), 34, nil, func(i, column int) {
			part := &t.progress.Parts[i]
			mqCellText([]string{orDash(part.Broker), strconv.Itoa(part.Queue), orDash(part.Client), mqNumber(part.End), mqNumber(part.At), mqNumber(part.Lag), rocketTime(part.Last)}[column]).FontSize(12)
		})
	})
}

// rocketGroupConfig is how a group takes messages.
type rocketGroupConfig struct {
	Name      string `json:"groupName,omitempty"`
	Enabled   *bool  `json:"consumeEnable"`
	FromMin   *bool  `json:"consumeFromMinEnable"`
	Broadcast *bool  `json:"consumeBroadcastEnable"`
	Ordered   *bool  `json:"consumeMessageOrderly"`
	Queues    *int   `json:"retryQueueNums"`
	Times     *int   `json:"retryMaxTimes"`
	Broker    *int   `json:"brokerId"`
	Slowly    *int   `json:"whichBrokerWhenConsumeSlowly"`
}

type rocketGroupForm struct {
	mqDialog
	name                                 string
	loading                              mqRequest
	enabled, fromMin, broadcast, ordered bool
	queues, times, broker, slowly        string
}

func (f *rocketGroupForm) show(g *rocketGroups, name string) {
	dialog, loading := f.mqDialog, mqRequest{turn: f.loading.turn}
	dialog.show()
	*f = rocketGroupForm{mqDialog: dialog, loading: loading, name: name, enabled: true, queues: "1", times: "16", broker: "0", slowly: "0"}
	mqRead(g.page, &f.loading, "mq.groupConfig", map[string]any{"groupId": name}, func(c rocketGroupConfig) {
		for _, flag := range []struct {
			into *bool
			from *bool
		}{{&f.enabled, c.Enabled}, {&f.fromMin, c.FromMin}, {&f.broadcast, c.Broadcast}, {&f.ordered, c.Ordered}} {
			if flag.from != nil {
				*flag.into = *flag.from
			}
		}
		for _, number := range []struct {
			into *string
			from *int
		}{{&f.queues, c.Queues}, {&f.times, c.Times}, {&f.broker, c.Broker}, {&f.slowly, c.Slowly}} {
			if number.from != nil {
				*number.into = strconv.Itoa(*number.from)
			}
		}
	})
}

func (f *rocketGroupForm) submit(g *rocketGroups) {
	if !f.loading.done { // what the form begins with is not what the group has
		return
	}
	config := map[string]any{"consumeEnable": f.enabled, "consumeFromMinEnable": f.fromMin, "consumeBroadcastEnable": f.broadcast, "consumeMessageOrderly": f.ordered}
	facts := []string{"consumer group", f.name, "consumeEnable", fmt.Sprint(f.enabled), "consumeBroadcastEnable", fmt.Sprint(f.broadcast), "consumeFromMinEnable", fmt.Sprint(f.fromMin), "consumeMessageOrderly", fmt.Sprint(f.ordered)}
	for _, number := range []struct {
		name, label, value string
		least              int
	}{{"retryQueueNums", "Retry queue count", f.queues, 1}, {"retryMaxTimes", "Max retry times", f.times, 0}, {"brokerId", "Broker ID", f.broker, 0}, {"whichBrokerWhenConsumeSlowly", "Slow-consume broker ID", f.slowly, 0}} {
		n, err := strconv.Atoi(strings.TrimSpace(number.value))
		if err != nil || n < number.least {
			f.problem = tr(number.label) + ": ≥ " + strconv.Itoa(number.least)
			return
		}
		config[number.name] = n
		facts = append(facts, number.name, strconv.Itoa(n))
	}
	f.send(g.page, mqOperation("Change consumer group configuration", facts...), "mq.setGroupConfig", map[string]any{"groupId": f.name, "config": config}, g.load)
}

func (f *rocketGroupForm) declare(g *rocketGroups) {
	f.mqDialog.declare("group config", trf("Consumer group config: %s", f.name), "Save", func(func()) {
		mqProblem(f.loading.failure)
		mqFixed(tr("Subscription name"), f.name)
		ui.Flow().FillWidth().Gap(16).Children(func() {
			mqCheck(&f.enabled, "Consume enabled")
			mqCheck(&f.broadcast, "Broadcast consume enabled")
			mqCheck(&f.fromMin, "Consume from min offset")
			mqCheck(&f.ordered, "Orderly consume")
		})
		pair := func(left string, a *string, right string, b *string) {
			ui.Key(left)
			ui.Row().FillWidth().Gap(12).Children(func() {
				for _, field := range []struct {
					label string
					value *string
				}{{left, a}, {right, b}} {
					ui.Key(field.label)
					ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
						mqField(field.label, func() { ui.TextField(field.value, field.label, "").FillWidth() })
					})
				}
			})
		}
		pair(tr("Retry queue count"), &f.queues, tr("Max retry times"), &f.times)
		pair(tr("Broker ID"), &f.broker, tr("Slow-consume broker ID"), &f.slowly)
	}, func() { f.submit(g) })
}
