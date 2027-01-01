package main

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// rocketKinds are what a topic of RocketMQ can be for (rocketmqTopicTypes.ts). Those the
// server makes by itself come last.
var rocketKinds = []struct {
	value string
	own   bool // of the user
}{{"NORMAL", true}, {"DELAY", true}, {"FIFO", true}, {"TRANSACTION", true}, {"UNSPECIFIED", true}, {"RETRY", false}, {"DLQ", false}, {"SYSTEM", false}}

func rocketKindText(value string) string {
	switch value {
	case "NORMAL":
		return trIn("mqTopics.rocketmqType.normal", "Normal")
	case "DELAY":
		return trIn("mqTopics.rocketmqType.delay", "Delay")
	case "FIFO":
		return trIn("mqTopics.rocketmqType.fifo", "Ordered")
	case "TRANSACTION":
		return trIn("mqTopics.rocketmqType.transaction", "Transaction")
	case "UNSPECIFIED":
		return trIn("mqTopics.rocketmqType.unspecified", "Unspecified")
	case "RETRY":
		return trIn("mqTopics.rocketmqType.retry", "Retry")
	case "DLQ":
		return trIn("mqTopics.rocketmqType.dlq", "Dead letter")
	case "SYSTEM":
		return trIn("mqTopics.rocketmqType.system", "System")
	}
	return value
}

// rocketKind is what a topic is for.
func (t *mqTopic) rocketKind() string {
	kind := strings.ToUpper(strings.TrimSpace(t.MessageType))
	if kind == "ORDER" {
		kind = "FIFO"
	}
	for _, known := range rocketKinds {
		if known.value == kind {
			return kind
		}
	}
	if t.Internal {
		return "SYSTEM"
	}
	return "UNSPECIFIED"
}

// rocketOwn reports whether the user made the topic, and may take it away.
func (t *mqTopic) rocketOwn() bool {
	kind := t.rocketKind()
	return kind != "SYSTEM" && kind != "RETRY" && kind != "DLQ"
}

func rocketFirstKinds() map[string]bool {
	shown := map[string]bool{}
	for _, kind := range rocketKinds {
		shown[kind.value] = kind.own
	}
	return shown
}

// mqFilterBar are check boxes for the kinds a list shows.
func mqFilterBar(label string, options func(check func(value, text string))) func(shown map[string]bool) (changed bool) {
	return func(shown map[string]bool) (changed bool) {
		ui.Row().FillWidth().Height(38).Shrink(0).PadX(16).Gap(14).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
			ui.Text(tr(label)).FontSize(12).Color(mutedInk)
			options(func(value, text string) {
				ui.Key(value)
				on := shown[value]
				if mqNamedCheck(&on, text).Changed() {
					shown[value], changed = on, true
				}
			})
		})
		return changed
	}
}

var rocketKindBar = mqFilterBar("Type filters", func(check func(value, text string)) {
	for _, kind := range rocketKinds {
		check(kind.value, rocketKindText(kind.value))
	}
})

// declareRocketActions are the buttons of a row.
func (t *mqTopics) declareRocketActions(topic mqTopic) {
	p := t.page
	action := func(on bool, label string, kind buttonKind, act func()) {
		if enabled(mqAction(label, kind), on).Clicked() {
			ui.After(act)
		}
	}
	open := func(kind string) func() { return func() { t.rocket.show(t, kind, topic) } }
	action(p.can.TopicStats, "Status", outlineButton, open("status"))
	action(p.can.BrokerAdmin, "Route", outlineButton, open("route"))
	action(true, "Consumers", outlineButton, open("consumers"))
	query := func() {
		p.topic, p.subscription = &topic, ""
		p.show(mqMessagesSide)
	}
	if topic.rocketKind() == "DLQ" {
		action(p.can.MessageQuery, "View DLQ messages", outlineButton, query)
	} else {
		action(p.can.MessageQuery, "Query messages", outlineButton, query)
		action(p.can.SendMessage, "Send message", outlineButton, func() {
			p.sending = newMqSender(p)
			p.sending.topic = topic.Short
		})
	}
	action(true, "Config", outlineButton, open("config"))
	action(topic.rocketOwn(), "Reset offset", outlineButton, open("reset"))
	action(topic.rocketOwn(), "Skip backlog", outlineButton, func() {
		ref := p.ref(&topic)
		p.ask("Skip backlog", trf("Skip backlog for all consumer groups on topic \"%s\"?", topic.Short)+"\n"+tr("Resets all subscribed consumer groups to the latest offset for this topic."),
			mqOperation("Skip backlog", "topic", topic.Short, "consumer groups", "all"), "mq.skipAccumulation", map[string]any{"topic": ref}, t.read)
	})
}

type rocketRoute struct {
	Queues []struct {
		Broker string `json:"brokerName"`
		Read   int    `json:"readQueueNums"`
		Write  int    `json:"writeQueueNums"`
		Perm   int    `json:"perm"`
	} `json:"queueDatas"`
	Brokers []struct {
		Name      string          `json:"brokerName"`
		Cluster   string          `json:"cluster"`
		Addresses json.RawMessage `json:"brokerAddrs"`
	} `json:"brokerDatas"`
}

// rocketTopicDialog shows or changes something about a topic (RocketMqTopicDialogs.vue).
type rocketTopicDialog struct {
	mqDialog
	kind  string
	topic mqTopic
	table mqTable
	lower mqTable

	parts  []kafkaPartition
	route  rocketRoute
	groups []mqSubscription

	read, write string // how many queues
	perm        string

	group string
	place string
	at    mqMoment
}

var rocketPerms = words{{"6", "Read + Write (6)"}, {"4", "Read only (4)"}, {"2", "Write only (2)"}}

func (d *rocketTopicDialog) show(t *mqTopics, kind string, topic mqTopic) {
	dialog := d.mqDialog
	dialog.show()
	*d = rocketTopicDialog{mqDialog: dialog, kind: kind, topic: topic, table: mqTable{name: "rocket " + kind}, lower: mqTable{name: "rocket " + kind + " brokers"},
		read: "8", write: "8", perm: "6", place: "latest", at: newMqMoment()}
	p := t.page
	fields := map[string]any{"topic": p.ref(&topic)}
	switch kind {
	case "status":
		mqRead(p, &d.request, "mq.topicStats", fields, func(stats mqTopicStats) { d.parts = readKafkaStats(stats.Raw).Partitions })
	case "route":
		mqRead(p, &d.request, "mq.topicRoute", fields, func(route rocketRoute) { d.route = route })
	case "config":
		mqRead(p, &d.request, "mq.topicInternals", fields, func(answer struct {
			Configs map[string]json.RawMessage `json:"configs"`
		}) {
			for name, field := range map[string]*string{"readQueueNums": &d.read, "writeQueueNums": &d.write, "perm": &d.perm} {
				if value := rocketSetting(answer.Configs[name]); value != "" {
					*field = value
				}
			}
		})
	case "consumers", "reset":
		d.loadGroups(p)
	}
}

// rocketSetting is a setting of a topic, which comes by itself or with what is known
// about it.
func rocketSetting(raw json.RawMessage) string {
	var whole struct {
		Value any `json:"value"`
	}
	if json.Unmarshal(raw, &whole) == nil && whole.Value != nil {
		return mqArgument(whole.Value)
	}
	var value any
	if json.Unmarshal(raw, &value) != nil || value == nil {
		return ""
	}
	return mqArgument(value)
}

// loadGroups reads who reads the topic. To move them, all groups of the cluster can be
// chosen from when none has read it yet.
func (d *rocketTopicDialog) loadGroups(p *mqPage) {
	d.request.turn++
	d.request.busy = true
	turn, w, ref, reset := d.request.turn, p.workspace, p.ref(&d.topic), d.kind == "reset"
	w.background.run(func() func() {
		ask := func(ref mqTopicRef, methods ...string) (groups []mqSubscription, err error) {
			for _, method := range methods { // the first tells more, but not every server can
				if err = w.core.call(method, map[string]any{"connectionId": p.at.ConnectionID, "topic": ref}, &groups); err == nil {
					break
				}
			}
			return groups, err
		}
		methods := []string{"mq.enrichedSubscriptions", "mq.subscriptions"}
		if reset {
			methods = methods[1:]
		}
		groups, err := ask(ref, methods...)
		if reset && err == nil && len(groups) == 0 {
			everywhere := ref
			everywhere.Topic = ""
			groups, err = ask(everywhere, "mq.enrichedSubscriptions", "mq.subscriptions")
		}
		return func() {
			if d.request.turn != turn {
				return
			}
			d.request.busy, d.request.done = false, true
			if err != nil {
				d.request.failure = err.Error()
				return
			}
			d.groups = groups
			if reset {
				sortRocketGroups(d.groups, ref.Topic)
			}
			if d.group = ""; len(d.groups) > 0 {
				d.group = d.groups[0].Name
			}
		}
	})
}

// sortRocketGroups puts the groups that read the topic first.
func sortRocketGroups(groups []mqSubscription, topic string) {
	slices.SortFunc(groups, func(a, b mqSubscription) int {
		left, right := slices.Contains(a.Topics, topic), slices.Contains(b.Topics, topic)
		switch {
		case left == right:
			return compareLocale(a.Name, b.Name)
		case left:
			return -1
		}
		return 1
	})
}

func (d *rocketTopicDialog) submit(t *mqTopics) {
	p, ref := t.page, t.page.ref(&d.topic)
	if !d.request.done { // what the form begins with is not what the topic has
		return
	}
	if d.kind == "config" {
		var configs []map[string]any
		var facts []string
		for _, setting := range []struct{ name, value string }{{"readQueueNums", d.read}, {"writeQueueNums", d.write}, {"perm", d.perm}} {
			value := strings.TrimSpace(setting.value)
			if n, err := strconv.Atoi(value); err != nil || n < 1 {
				d.problem = setting.name + ": ≥ 1"
				return
			}
			configs = append(configs, map[string]any{"key": setting.name, "value": value, "op": "set"})
			facts = append(facts, setting.name, value)
		}
		d.send(p, mqOperation("Change topic configuration", append([]string{"topic", ref.Topic}, facts...)...), "mq.setTopicConfig", map[string]any{"topic": ref, "configs": configs}, t.read)
		return
	}
	position, told := map[string]any{"kind": d.place}, d.place
	if d.place == "timestamp" {
		at, ok := d.at.value()
		if !ok {
			d.problem = tr("Enter a valid time")
			return
		}
		position["timestampMs"], told = at, time.UnixMilli(at).Format("2006-01-02 15:04:05")
	}
	if d.group == "" {
		d.problem = tr("No consumer groups")
		return
	}
	d.send(p, mqOperation("Reset offset", "topic", ref.Topic, "consumer group", d.group, "to", told), "mq.resetCursor", map[string]any{"topic": ref, "sub": d.group, "pos": position}, t.read)
}

var rocketTopicTitles = map[string]string{
	"status": "Topic status: %s", "route": "Topic route: %s", "consumers": "Consumers: %s", "config": "Topic config: %s", "reset": "Reset offset: %s",
}

func (d *rocketTopicDialog) declare(t *mqTopics) {
	title := trf(rocketTopicTitles[d.kind], d.topic.Short)
	switch d.kind {
	case "config":
		d.mqDialog.declare("rocket topic", title, "Save config", func(func()) {
			mqHint(tr("Same as RocketMQ Dashboard: only read/write queue counts and permissions are editable. Message type is set when creating the topic."))
			mqField(tr("Read queues"), func() { ui.TextField(&d.read, tr("Read queues"), "8").FillWidth() })
			mqField(tr("Write queues"), func() { ui.TextField(&d.write, tr("Write queues"), "8").FillWidth() })
			mqField(trIn("mqTopics.perm", "Permission"), func() { d.perm = rocketPermission(d.perm) })
		}, func() { d.submit(t) })
	case "reset":
		d.mqDialog.declare("rocket topic", title, "Reset offset", func(func()) {
			mqField(tr("Subscription name"), func() {
				names := make([]string, len(d.groups))
				for i := range d.groups {
					names[i] = d.groups[i].Name
				}
				enabled(ui.Combobox(&d.group, names, func(name string) string { return name }, tr("Subscription name")).Placeholder(tr("No consumer groups")).FillWidth(), len(names) > 0)
			})
			mqField(tr("Reset position"), func() {
				place, box := choose("Reset position", d.place, words{{"latest", "Latest"}, {"earliest", "Earliest"}, {"timestamp", "By time"}}.options())
				if box.FillWidth(); place != d.place {
					if d.place = place; place == "timestamp" && d.at.empty() {
						d.at.set(time.Now())
					}
				}
			})
			if d.place == "timestamp" {
				mqField(tr("Time"), func() {
					ui.Row().Gap(8).Children(func() { d.at.declare("Time", false) })
				})
			}
		}, func() { d.submit(t) })
	default:
		mqSheet(&d.open, "rocket topic", title, 860, func() { d.declareAnswer(t) })
	}
}

// mqSheet is a dialog that only shows something.
func mqSheet(open *bool, name, title string, width float32, body func()) {
	if !*open {
		return
	}
	finished := false
	dismissed, closed := dialog{name: name, title: title, width: width, fills: true}.declare(func() {
		ui.Column().FillWidth().PadBottom(8).Gap(14).Children(body)
	}, func() {
		ui.Spacer()
		finished = textButton("Close", outlineButton, nil).Clicked()
	})
	if finished || dismissed || closed {
		*open = false
	}
}

func rocketPermission(perm string) string {
	chosen, box := choose("Permission", perm, rocketPerms.options())
	box.FillWidth()
	return chosen
}

func (d *rocketTopicDialog) declareAnswer(t *mqTopics) {
	p := t.page
	w := p.workspace
	switch {
	case d.request.failure != "":
		mqFailure(d.request.failure)
		return
	case !d.request.done:
		mqNotice(tr("Loading..."))
		return
	}
	switch d.kind {
	case "status":
		if len(d.parts) == 0 {
			mqNotice(tr("No queue statistics"))
			return
		}
		d.table.columns = []mqColumn{{name: "Queue", width: 90, least: 60}, {name: "Broker", width: 180, least: 80, grows: 1}, {name: "Min offset", width: 130, least: 70}, {name: "Max offset", width: 130, least: 70}, {name: "Messages", said: trIn("mqTopics.messageCount", "Messages"), width: 130, least: 70}}
		mqFramed(len(d.parts), 38, func() {
			d.table.declare(w, d.topic.Short, len(d.parts), 38, nil, func(i, column int) {
				part := &d.parts[i]
				mqCellText([]string{strconv.Itoa(part.ID), orDash(part.Broker), mqNumber(part.Begin), mqNumber(part.End), mqNumber(part.Messages)}[column])
			})
		})
	case "route":
		mqSection("Queue data", func() {
			if len(d.route.Queues) == 0 {
				mqHint(tr("No route data"))
				return
			}
			d.table.columns = []mqColumn{{name: "Broker", width: 220, least: 80, grows: 1}, {name: "Read queues", width: 130, least: 70}, {name: "Write queues", width: 130, least: 70}, {name: "Permission", said: trIn("mqTopics.perm", "Permission"), width: 170, least: 70}}
			mqFramed(len(d.route.Queues), 38, func() {
				d.table.declare(w, tr("Queue data"), len(d.route.Queues), 38, nil, func(i, column int) {
					queue := &d.route.Queues[i]
					mqCellText([]string{queue.Broker, strconv.Itoa(queue.Read), strconv.Itoa(queue.Write), strconv.Itoa(queue.Perm)}[column])
				})
			})
		})
		mqSection("Broker data", func() {
			if len(d.route.Brokers) == 0 {
				mqHint(tr("No route data"))
				return
			}
			d.lower.columns = []mqColumn{{name: "Broker", width: 180, least: 80, grows: 1}, {name: "Cluster", said: trIn("mqTopics.clusterName", "Cluster"), width: 180, least: 80, grows: 1}, {name: "Broker addresses", width: 260, least: 100, grows: 2}}
			mqFramed(len(d.route.Brokers), 38, func() {
				d.lower.declare(w, tr("Broker data"), len(d.route.Brokers), 38, nil, func(i, column int) {
					broker := &d.route.Brokers[i]
					text := mqCellText([]string{broker.Name, broker.Cluster, orDash(string(broker.Addresses))}[column])
					if column == 2 {
						text.Mono().FontSize(12)
					}
				})
			})
		})
	case "consumers":
		if len(d.groups) == 0 {
			mqNotice(tr("No consumer groups subscribed to this topic"))
			return
		}
		d.table.columns = []mqColumn{{name: "Subscription name", width: 260, least: 100, grows: 1}, {name: "Type", width: 130, least: 70}, {name: "Backlog", width: 110, least: 70}, {name: "Actions", width: 120, least: 80}}
		mqFramed(len(d.groups), 42, func() {
			d.table.declare(w, d.topic.Short, len(d.groups), 42, nil, func(i, column int) {
				group := d.groups[i]
				switch column {
				case 0:
					mqCellText(group.Name).Weight(gfx.WeightMedium)
				case 1:
					mqCellText(orDash(group.Type))
				case 2:
					mqCellText(mqNumber(group.Backlog))
				case 3:
					if mqAction("Manage", outlineButton).Clicked() {
						ui.After(func() {
							d.open = false
							topic := d.topic
							p.topic, p.subscription = &topic, group.Name
							p.show(mqSubscriptionsSide)
						})
					}
				}
			})
		})
	}
}

// rocketTopicFields are what a new topic of RocketMQ has besides its name.
type rocketTopicFields struct {
	kind        string
	broker      string
	read, write string
	perm        string
}

func newRocketTopicFields(cluster *mqCluster) rocketTopicFields {
	f := rocketTopicFields{kind: "NORMAL", read: "8", write: "8", perm: "6"}
	if brokers := cluster.masters(); len(brokers) > 0 {
		f.broker = brokers[0]
	}
	return f
}

// masters are the brokers a topic can be made on.
func (c *mqCluster) masters() []string {
	names := map[string]bool{}
	for _, broker := range c.Brokers {
		if broker.Name != "" && (broker.Role == "" || broker.Role == "MASTER") {
			names[broker.Name] = true
		}
	}
	return slices.Sorted(maps.Keys(names))
}

// fill writes the fields into what is asked for, and tells them.
func (f *rocketTopicFields) fill(ref *mqTopicRef) (facts []string, problem string) {
	for _, count := range []struct {
		name, value string
		into        *int
	}{{"Read queues", f.read, &ref.ReadQueues}, {"Write queues", f.write, &ref.WriteQueues}} {
		n, err := strconv.Atoi(strings.TrimSpace(count.value))
		if err != nil || n < 1 || n > 256 {
			return nil, tr(count.name) + ": 1–256"
		}
		*count.into = n
	}
	ref.MessageType, ref.Broker = f.kind, f.broker
	ref.Perm, _ = strconv.Atoi(f.perm)
	return []string{"message type", f.kind, "broker", firstText(f.broker, "all"), "queues", fmt.Sprintf("read %d, write %d", ref.ReadQueues, ref.WriteQueues), "permission", f.perm}, ""
}

func (f *rocketTopicFields) declare(cluster *mqCluster) {
	mqField(trIn("mqTopics.brokerName", "Broker")+"*", func() {
		ui.Select(&f.broker, append([]string{""}, cluster.masters()...), func(name string) string { return firstText(name, tr("All master brokers")) }).Label(trIn("mqTopics.brokerName", "Broker")).FillWidth()
	})
	mqField(tr("Message type")+"*", func() {
		var kinds []string
		for _, kind := range rocketKinds[:4] { // the others are made by the server
			kinds = append(kinds, kind.value)
		}
		ui.Select(&f.kind, kinds, rocketKindText).Label(tr("Message type")).FillWidth()
		mqHint(tr("Persists RocketMQ message.type on the broker topic config, matching RocketMQ Dashboard."))
	})
	ui.Row().FillWidth().Gap(12).Children(func() {
		part := func(label string, field func()) {
			ui.Key(label)
			ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() { mqField(label+"*", field) })
		}
		part(tr("Read queues"), func() { ui.TextField(&f.read, tr("Read queues"), "8").FillWidth() })
		part(tr("Write queues"), func() { ui.TextField(&f.write, tr("Write queues"), "8").FillWidth() })
		part(trIn("mqTopics.perm", "Permission"), func() { f.perm = rocketPermission(f.perm) })
	})
}
