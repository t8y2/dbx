package main

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const mqTopicRow = 44

// mqTopics lists the topics of a namespace (TopicsPanel.vue).
type mqTopics struct {
	page    *mqPage
	request mqRequest
	all     []mqTopic
	shown   []int // in all, of those the search finds
	stale   bool

	search  string
	system  bool // the topics of the server itself are shown too
	memory  bool // those that are not stored are too
	started bool // the topics were asked for
	table   mqTable

	counts   map[string]*int64 // of messages in Kafka; nil when it could not be told
	counting mqRequest
	retrying string

	create mqTopicForm
	grow   mqGrowForm

	pager     mqPager // of RabbitMQ, which hands its queues out in pages
	pause     mqPause
	sort      string       // by messages: "", "asc" or "desc"
	exchanges *mqExchanges // shown instead of the queues

	// For RocketMQ.
	kinds   map[string]bool // that are shown
	cluster mqCluster
	brokers mqRequest
	rocket  rocketTopicDialog
}

func newMqTopics(p *mqPage) *mqTopics {
	return &mqTopics{page: p, table: mqTable{name: "topics " + p.look().System}, counts: map[string]*int64{}, pager: newMqPager(), kinds: rocketFirstKinds()}
}

// load reads the topics when the tab is opened, unless the user wants to ask for them.
func (t *mqTopics) load() {
	p := t.page
	if p.is(kafkaQueue) && p.workspace.mqLayout().Manual[p.at.ConnectionID] {
		return
	}
	if p.is(rocketQueue) && p.can.BrokerAdmin { // for the brokers a topic can be made on
		mqRead(p, &t.brokers, "mq.cluster", nil, func(cluster mqCluster) { t.cluster = cluster })
	}
	t.read()
}

func (t *mqTopics) read() {
	p := t.page
	if !p.where().whole() {
		return
	}
	t.started = true
	clear(t.counts)
	t.counting = mqRequest{turn: t.counting.turn + 1}
	if p.is(rabbitQueue) {
		t.readPage()
		return
	}
	fields := map[string]any{"ns": p.where(), "opts": map[string]any{"includeNonPersistent": t.memory}}
	mqRead(p, &t.request, "mq.topics", fields, func(topics []mqTopic) {
		t.all, t.stale = topics, true
	})
}

func (t *mqTopics) arrange() {
	query := strings.ToLower(strings.TrimSpace(t.search))
	t.stale, t.shown = false, t.shown[:0]
	for i := range t.all {
		topic := &t.all[i]
		if !t.lists(topic) {
			continue
		}
		if strings.Contains(strings.ToLower(topic.Name), query) || strings.Contains(strings.ToLower(topic.Short), query) {
			t.shown = append(t.shown, i)
		}
	}
}

// lists reports whether topics of this kind are shown.
func (t *mqTopics) lists(topic *mqTopic) bool {
	switch {
	case t.page.is(rocketQueue):
		return t.kinds[topic.rocketKind()]
	case t.page.is(pulsarQueue):
		return true
	}
	return !topic.Internal || t.system
}

func (t *mqTopics) declare() {
	p := t.page
	if t.stale {
		t.arrange()
	}
	rabbit := p.is(rabbitQueue)
	if rabbit && p.can.Exchanges {
		t.declareViews()
		if t.exchanges != nil {
			t.exchanges.declare()
			return
		}
	}
	if t.pause.over() {
		t.pager.page = 1
		t.read()
	}
	t.declareBar()
	rocket := p.is(rocketQueue)
	if rocket && rocketKindBar(t.kinds) {
		t.stale = true
		ui.Canvas().RequestFrame()
	}
	switch {
	case !p.where().whole():
		mqNotice(tr("Select a tenant and namespace first"))
	case t.request.failure != "":
		mqFailure(t.request.failure)
	case t.request.busy && len(t.all) == 0:
		mqNotice(tr("Loading..."))
	case !t.started:
		mqNotice(tr("Click Load topics to fetch the list."))
	case len(t.all) == 0 && !(rabbit && strings.TrimSpace(t.search) != ""):
		mqNotice(tr("No topics in this namespace"))
	case len(t.shown) == 0 && (rocket && !slices.ContainsFunc(t.all, func(topic mqTopic) bool { return topic.rocketOwn() }) ||
		p.is(kafkaQueue) && !t.system && !slices.ContainsFunc(t.all, func(topic mqTopic) bool { return !topic.Internal })):
		mqNotice(tr("No user topics. Enable type filters to inspect internal, retry, or DLQ topics."))
	case len(t.shown) == 0:
		mqNotice(tr("No matching topics"))
	default:
		t.declareTable()
	}
	t.create.declare(t)
	t.grow.declare(t)
	t.rocket.declare(t)
}

func (t *mqTopics) declareBar() {
	p := t.page
	w, kafka := p.workspace, p.is(kafkaQueue)
	mqBar("Topics", func() {
		if mqSearch(&t.search, "Search topics").Changed() {
			t.stale = true
			if p.is(rabbitQueue) { // it has only a page of them here
				t.pause.start()
			}
			ui.Canvas().RequestFrame()
		}
		if len(t.all) > 0 {
			ui.Text(fmt.Sprintf("%d / %d", len(t.shown), t.countable())).FontSize(13).Color(mutedInk).Shrink(0)
		}
		if kafka {
			if mqCheck(&t.system, "Include system topics").Changed() {
				t.stale = true
				ui.Canvas().RequestFrame()
			}
			automatic := !w.mqLayout().Manual[p.at.ConnectionID]
			if mqCheck(&automatic, "Load topics automatically").Changed() {
				w.keepMqLayout(func(l *mqLayout) {
					if l.Manual == nil {
						l.Manual = map[string]bool{}
					}
					if delete(l.Manual, p.at.ConnectionID); !automatic {
						l.Manual[p.at.ConnectionID] = true
					}
				})
				if automatic && !t.started && !t.request.busy {
					ui.After(t.read)
				}
			}
		} else if !p.is(rocketQueue) && mqCheck(&t.memory, "Include non-persistent topics").Changed() {
			ui.After(t.read)
		}
		ui.Spacer()
		label := "Refresh"
		switch {
		case t.request.busy:
			label = "Refreshing..."
		case kafka && !t.started:
			label = "Load topics"
		}
		if enabled(pageButton(label, nil, outlineButton), !t.request.busy && p.where().whole()).Clicked() {
			ui.After(t.read)
		}
		create := pageButton("Create Topic", &lucide.Plus, primaryButton)
		if p.allHosts() {
			create.Tooltip(tr("Select a specific namespace to create"))
		}
		if enabled(create, !t.request.busy && p.can.CreateTopic && p.where().whole() && !p.allHosts()).Clicked() {
			t.create.show(t)
		}
	})
}

// countable is how many topics there are without those that are left out.
func (t *mqTopics) countable() int {
	if t.page.is(rabbitQueue) {
		return t.pager.total
	}
	n := 0
	for i := range t.all {
		if t.lists(&t.all[i]) {
			n++
		}
	}
	return n
}

func (t *mqTopics) declareTable() {
	p := t.page
	kafka := p.is(kafkaQueue)
	t.table.columns = []mqColumn{{name: "Name", width: 180, least: 180, grows: 1.6}, {name: "Type", width: 120, least: 80}, {name: "Partitions", width: 140, least: 80}}
	if kafka {
		t.table.columns = append(t.table.columns, mqColumn{name: "Messages", said: trIn("mqTopics.messageCount", "Messages"), width: 120, least: 80, about: "(≈)"})
	}
	t.table.columns = append(t.table.columns, mqColumn{name: "Actions", width: 200, least: 150, grows: 1})
	rabbit := p.is(rabbitQueue)
	rocket := p.is(rocketQueue)
	switch {
	case rabbit:
		t.table.columns = t.queueColumns()
	case rocket: // its queues are told in a dialog
		t.table.columns = []mqColumn{t.table.columns[0], t.table.columns[1], {name: "Actions", width: 760, least: 300}}
	}
	var missing []string
	t.table.declare(p.workspace, tr("Topics"), len(t.shown), mqTopicRow, func(i int, row ui.ListRow) {
		topic := &t.all[t.shown[i]]
		row.Element.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
		if p.topic != nil && p.topic.Name == topic.Name && p.topic.Namespace == topic.Namespace {
			row.Element.Background(primaryInk.WithAlpha(0.08))
		}
		if _, known := t.counts[topic.Name]; kafka && !known && len(missing) < 100 {
			missing = append(missing, topic.Name)
		}
		if row.Element.Clicked() {
			chosen := *topic
			ui.After(func() { p.openTopic(chosen) })
		}
	}, func(i, column int) {
		topic := &t.all[t.shown[i]]
		if rabbit && t.declareQueueCell(topic, t.table.columns[column].name) {
			return
		}
		switch t.table.columns[column].name {
		case "Name":
			mqCellText(topic.Short).Weight(500)
			if !topic.Persistent {
				mqBadge(tr("Non-persistent"), amber500)
			}
		case "Type":
			switch {
			case rocket:
				kind, tint := topic.rocketKind(), mutedInk
				if !topic.rocketOwn() {
					tint = amber500
				} else if kind != "NORMAL" && kind != "UNSPECIFIED" {
					tint = blue500
				}
				mqBadge(rocketKindText(kind), tint)
			case topic.Internal:
				mqBadge(tr("System topic"), amber500)
			case topic.Partitioned:
				mqBadge(tr("Partitioned topic"), blue500)
			default:
				mqBadge(tr("Normal topic"), mutedInk)
			}
		case "Partitions":
			switch {
			case !topic.Partitioned:
				mqQuietText("-")
			case topic.Partitions == 0:
				mqCellText(tr("Unknown partitions"))
			default:
				mqCellText(trf("%d partitions", topic.Partitions))
			}
		case "Messages":
			t.declareCount(topic.Name)
		case "Actions":
			t.declareActions(topic)
		}
	})
	if rabbit {
		t.pager.declare(t.request.busy, t.read)
	}
	if len(missing) > 0 && !t.counting.busy && t.counting.failure == "" && !t.request.busy {
		t.count(missing)
	}
}

// count asks for the number of messages of topics that are on screen.
func (t *mqTopics) count(names []string) {
	t.counting.turn++
	t.counting.busy = true
	turn, p := t.counting.turn, t.page
	w := p.workspace
	parameters := map[string]any{"connectionId": p.at.ConnectionID, "topicNames": names}
	w.background.run(func() func() {
		var counts map[string]int64
		_ = w.core.call("mq.messageCounts", parameters, &counts) // a topic without a count can be asked about again
		return func() {
			if t.counting.turn != turn {
				return
			}
			t.counting.busy, t.retrying = false, ""
			for _, name := range names {
				t.counts[name] = nil
				if count, ok := counts[name]; ok {
					t.counts[name] = &count
				}
			}
		}
	})
}

func (t *mqTopics) declareCount(name string) {
	count, known := t.counts[name]
	if count == nil {
		mqQuietText("-")
		if known {
			retry := ui.ButtonBase(tr("Retry")+": "+name).Size(22, 22).Radius(4).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr("Retry"))
			retry.Children(func() {
				if t.retrying == name {
					ui.Spinner().Size(14, 14)
				} else {
					ui.Icon(lucide.RefreshCw).Size(14, 14).Color(mutedInk)
				}
			})
			if enabled(retry, t.retrying == "").Clicked() {
				t.retrying = name
				ui.After(func() { t.count([]string{name}) })
			}
		}
		return
	}
	text := mqCellText(mqRoughCount(*count))
	if *count >= 10_000 {
		text.Hit(ui.ID(), mqNumber(*count)).Tooltip(mqNumber(*count))
	}
}

func (t *mqTopics) declareActions(topic *mqTopic) {
	p := t.page
	kept := topic.Internal
	if p.is(rocketQueue) {
		kept = !topic.rocketOwn()
		t.declareRocketActions(*topic)
	} else if topic.Partitioned && p.can.PartitionedTopics && !topic.Internal {
		if enabled(mqAction("Adjust partitions", outlineButton), topic.Partitions > 0).Clicked() {
			t.grow.show(topic)
		}
	}
	if enabled(mqAction("Delete", dangerButton), p.can.DeleteTopic && !kept && p.ref(topic).Namespace != rabbitAllHosts).Clicked() {
		name, ref := topic.Name, p.ref(topic)
		ref.Partitioned = nil
		ui.After(func() {
			p.ask("Delete", trf("Delete topic \"%s\"? This action cannot be undone.", ref.Topic), mqOperation("Delete topic", "virtual host", p.hostOf(ref), "topic", ref.Topic),
				"mq.deleteTopic", map[string]any{"topic": ref, "force": false}, func() {
					if p.topic != nil && p.topic.Name == name {
						p.topic = nil
					}
					t.read()
				})
		})
	}
}

// mqTopicForm makes a topic.
type mqTopicForm struct {
	open        bool
	name        string
	replicas    string
	persistent  bool
	partitioned bool
	partitions  string
	configs     string
	rocket      rocketTopicFields
	problem     string
	request     mqRequest
}

func (f *mqTopicForm) show(t *mqTopics) {
	*f = mqTopicForm{open: true, replicas: "1", persistent: true, partitioned: !t.page.is(pulsarQueue), partitions: "4", request: mqRequest{turn: f.request.turn + 1}, rocket: newRocketTopicFields(&t.cluster)}
}

// kafkaConfigs reads settings, one on a line.
func kafkaConfigs(text string) (map[string]string, bool) {
	configs := map[string]string{}
	for line := range strings.Lines(text) {
		if strings.TrimSpace(line) == "" {
			continue
		}
		name, value, found := strings.Cut(strings.TrimRight(line, "\r\n"), "=")
		name = strings.TrimSpace(name)
		if _, twice := configs[name]; !found || name == "" || twice {
			return nil, false
		}
		configs[name] = value
	}
	return configs, true
}

func (f *mqTopicForm) submit(t *mqTopics) {
	p := t.page
	kafka := p.is(kafkaQueue)
	f.problem = ""
	ref := mqTopicRef{mqPlace: p.where(), Topic: f.name, Persistent: f.persistent}
	if strings.TrimSpace(f.name) == "" {
		f.problem = tr("Topic name is required")
		return
	}
	if kafka {
		configs, ok := kafkaConfigs(f.configs)
		if !ok {
			f.problem = tr("Enter each setting as key=value and use each key only once.")
			return
		}
		replicas, err := strconv.ParseInt(strings.TrimSpace(f.replicas), 10, 16)
		if err != nil || replicas < 1 {
			f.problem = tr("Replication factor") + ": 1–32767"
			return
		}
		ref.Configs, ref.Replicas = configs, int(replicas)
	}
	rocket := p.is(rocketQueue)
	var partitions *int
	if !rocket && f.partitioned && p.can.PartitionedTopics {
		n, err := strconv.Atoi(strings.TrimSpace(f.partitions))
		if err != nil || n < 1 {
			f.problem = tr("Partition count") + ": ≥ 1"
			return
		}
		partitions = &n
	}
	facts := []string{"virtual host", p.hostOf(ref), "topic", ref.Topic}
	if partitions != nil {
		facts = append(facts, "partitions", strconv.Itoa(*partitions))
	}
	if rocket {
		about, problem := f.rocket.fill(&ref)
		if f.problem = problem; problem != "" {
			return
		}
		facts = append(facts, about...)
	}
	if kafka {
		facts = append(facts, "replication factor", strconv.Itoa(ref.Replicas), "configuration", strings.Join(strings.Fields(f.configs), " "))
	}
	p.workspace.guardMq(p.at, mqOperation("Create topic", facts...), func() {
		p.write(&f.request, "mq.createTopic", map[string]any{"topic": ref, "partitions": partitions}, func() {
			f.open = false
			t.read()
		})
	})
}

func (f *mqTopicForm) declare(t *mqTopics) {
	if !f.open {
		return
	}
	p := t.page
	cancelled, agreed := false, false
	dismissed, closed := dialog{title: tr("Create Topic"), width: 500, fills: true}.declare(func() {
		ui.Column().FillWidth().PadBottom(4).Gap(14).Children(func() {
			if p.is(pulsarQueue) {
				mqField(tr("Tenant / Namespace"), func() {
					place := p.tenant + " / " + p.namespace
					ui.TextField(&place, tr("Tenant / Namespace"), "").FillWidth().Disabled(true)
				})
			}
			mqField(tr("Topic name")+"*", func() {
				if ui.TextField(&f.name, tr("Topic name"), tr("e.g. my-topic")).FillWidth().AutoFocus().Submitted() {
					agreed = true
				}
			})
			if p.is(rocketQueue) {
				f.rocket.declare(&t.cluster)
			} else if p.is(kafkaQueue) {
				mqField(tr("Replication factor")+"*", func() { ui.TextField(&f.replicas, tr("Replication factor"), "1").FillWidth() })
			} else {
				mqCheck(&f.persistent, "Persistent topic (recommended)")
				mqHint(tr("Persistent topics store messages on disk; non-persistent topics only keep them in memory."))
			}
			if p.can.PartitionedTopics && !p.is(rocketQueue) {
				mqCheck(&f.partitioned, "Enable partitions")
				if f.partitioned {
					mqField(tr("Partition count")+"*", func() {
						ui.TextField(&f.partitions, tr("Partition count"), "4").FillWidth()
						mqHint(tr("Partitions can improve concurrency but increase resource usage."))
					})
				}
			}
			if p.is(kafkaQueue) {
				mqField(tr("Topic configuration (optional)"), func() {
					ui.TextArea(&f.configs, tr("Topic configuration (optional)"), "retention.ms=3600000").FillWidth().Height(76)
					mqHint(tr("Enter one key=value pair per line. Leave blank to use Kafka defaults."))
				})
			}
			mqProblem(firstText(f.problem, f.request.failure))
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton("Cancel", outlineButton, nil).Clicked()
		if enabled(textButton("Create", primaryButton, nil), !f.request.busy).Clicked() {
			agreed = true
		}
	})
	if agreed && !f.request.busy {
		ui.After(func() { f.submit(t) })
	}
	if cancelled || dismissed || closed {
		f.open = false
	}
}

// mqGrowForm gives a topic more partitions. A topic cannot have fewer again.
type mqGrowForm struct {
	open    bool
	topic   mqTopic
	count   string
	problem string
	request mqRequest
}

func (f *mqGrowForm) show(topic *mqTopic) {
	*f = mqGrowForm{open: true, topic: *topic, count: strconv.Itoa(topic.Partitions + 1), request: mqRequest{turn: f.request.turn + 1}}
}

func (f *mqGrowForm) submit(t *mqTopics) {
	p := t.page
	count, err := strconv.Atoi(strings.TrimSpace(f.count))
	if f.problem = ""; err != nil || count <= f.topic.Partitions {
		f.problem = tr("New partition count must be greater than the current partition count.")
		return
	}
	ref := p.ref(&f.topic)
	ref.Partitioned = nil
	operation := mqOperation("Adjust partitions", "topic", ref.Topic, "partitions", fmt.Sprintf("%d → %d", f.topic.Partitions, count))
	p.workspace.guardMq(p.at, operation, func() {
		p.write(&f.request, "mq.setPartitions", map[string]any{"topic": ref, "partitions": count}, func() {
			f.open = false
			t.read()
		})
	})
}

func (f *mqGrowForm) declare(t *mqTopics) {
	if !f.open {
		return
	}
	cancelled, agreed := false, false
	dismissed, closed := dialog{name: "partitions", title: trf("Adjust partitions: %s", f.topic.Short), width: 500, fills: true}.declare(func() {
		ui.Column().FillWidth().PadBottom(4).Gap(14).Children(func() {
			mqField(tr("Current partitions"), func() {
				current := strconv.Itoa(f.topic.Partitions)
				ui.TextField(&current, tr("Current partitions"), "").FillWidth().Disabled(true)
			})
			mqField(tr("New partitions")+"*", func() {
				if ui.TextField(&f.count, tr("New partitions"), "").FillWidth().AutoFocus().Submitted() {
					agreed = true
				}
				mqHint(trf("Partitions can only be increased, not decreased. Minimum: %d", f.topic.Partitions+1))
			})
			mqProblem(firstText(f.problem, f.request.failure))
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton("Cancel", outlineButton, nil).Clicked()
		if enabled(textButton("Update", primaryButton, nil), !f.request.busy).Clicked() {
			agreed = true
		}
	})
	if agreed && !f.request.busy {
		ui.After(func() { f.submit(t) })
	}
	if cancelled || dismissed || closed {
		f.open = false
	}
}
