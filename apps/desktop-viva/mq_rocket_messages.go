package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// rocketMessage is a message as the queries of RocketMQ answer. Its agents have had more
// than one name for some fields (rocketmqMessageUtils.ts).
type rocketMessage struct {
	Topic   string
	ID      string
	Queue   *int64
	Offset  *int64
	Key     string
	Tag     string
	Stored  int64 // in milliseconds, or 0
	Text    string
	Base64  string
	Headers map[string]string
}

func (m *rocketMessage) UnmarshalJSON(data []byte) error {
	var fields map[string]any
	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}
	text := func(names ...string) string {
		for _, name := range names {
			if value, ok := fields[name].(string); ok && strings.TrimSpace(value) != "" {
				return value
			}
		}
		return ""
	}
	number := func(names ...string) *int64 {
		for _, name := range names {
			if value, err := strconv.ParseFloat(strings.TrimSpace(mqArgument(fields[name])), 64); err == nil {
				whole := int64(value)
				return &whole
			}
		}
		return nil
	}
	*m = rocketMessage{
		Topic: text("topic"), ID: text("messageId", "msgId"), Queue: number("partition", "queueId"), Offset: number("offset", "queueOffset"),
		Key: text("key", "keys"), Tag: text("tag", "tags"), Text: text("payloadText"), Base64: text("payloadBase64"), Headers: map[string]string{},
	}
	if stored := number("timestamp", "storeTimestamp"); stored != nil {
		m.Stored = *stored
	}
	headers, _ := fields["headers"].(map[string]any)
	for name, value := range headers {
		m.Headers[name] = mqArgument(value)
	}
	return nil
}

// rocketAnswer has the messages of a query, or the one that was asked for.
type rocketAnswer struct {
	Message  *rocketMessage  `json:"message"`
	Msg      *rocketMessage  `json:"msg"`
	Messages []rocketMessage `json:"messages"`
}

func (a *rocketAnswer) all() []rocketMessage {
	for _, one := range []*rocketMessage{a.Message, a.Msg} {
		if one != nil {
			return []rocketMessage{*one}
		}
	}
	return a.Messages
}

// payload is the content as text, or as Base64 when it is none.
func (m *rocketMessage) payload() string {
	if m.Text != "" || m.Base64 == "" {
		return m.Text
	}
	if data, err := base64.StdEncoding.DecodeString(m.Base64); err == nil && utf8.Valid(data) {
		return string(data)
	}
	return m.Base64
}

// peeked is a message that was read from a queue instead.
func (m *mqMessage) rocket(topic string) rocketMessage {
	message := rocketMessage{Topic: topic, ID: m.ID, Key: m.Key, Tag: firstText(strings.TrimSpace(m.Properties["tag"]), m.Headers["TAGS"]), Base64: m.Base64, Headers: m.Headers}
	if m.Text != nil {
		message.Text = *m.Text
	}
	if stored, err := strconv.ParseFloat(m.Published, 64); err == nil {
		message.Stored = int64(stored)
	}
	if queue, err := strconv.ParseInt(m.Properties["partition"], 10, 64); err == nil {
		message.Queue = &queue
	}
	return message
}

// rocketMessages finds messages and what became of them (MessageQueryPanel.vue).
type rocketMessages struct {
	page    *mqPage
	tracing bool // it is the tab about that, which lets the user choose where traces are
	loading mqRequest
	topics  []mqTopic
	names   []string
	traces  []string // the topics that can have traces
	traced  string

	topic     string
	followed  string // the topic that was last asked about
	by        string // "topic", "key" or "msgId"
	id, key   string
	since     mqMoment
	until     mqMoment
	most      string
	group     string // of a topic with dead letters
	deadByKey bool
	request   mqRequest
	problem   string
	found     []rocketMessage
	table     mqTable
	detail    rocketMessageDetail
	trace     rocketTraceDialog
}

const rocketTraces = "RMQ_SYS_TRACE_TOPIC"

func newRocketMessages(p *mqPage, tracing bool) *rocketMessages {
	m := &rocketMessages{page: p, tracing: tracing, traced: rocketTraces, by: "topic", since: newMqMoment(), until: newMqMoment(), most: "32", table: mqTable{name: "rocket messages"}}
	now := time.Now()
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.Local)
	m.since.set(today)
	m.until.set(today.AddDate(0, 0, 1))
	if p.topic != nil {
		m.topic, m.followed = p.topic.Short, p.topic.Short
	}
	return m
}

func (m *rocketMessages) load() {
	p := m.page
	fields := map[string]any{"ns": p.where(), "opts": map[string]any{"includeNonPersistent": false}}
	mqRead(p, &m.loading, "mq.topics", fields, func(topics []mqTopic) {
		m.topics, m.names, m.traces = topics, topicNames(topics), rocketTraceTopics(topics)
		if m.topic == "" && len(m.names) == 1 {
			m.topic, m.followed = m.names[0], m.names[0]
		}
		if !slices.Contains(m.traces, m.traced) {
			m.traced = rocketTraces
		}
	})
}

// rocketTraceTopics are the topics traces can be kept in.
func rocketTraceTopics(topics []mqTopic) []string {
	names := map[string]bool{}
	for i := range topics {
		name := strings.TrimSpace(topics[i].Short)
		if name != "" && name != rocketTraces && (topics[i].rocketKind() == "SYSTEM" || strings.Contains(strings.ToLower(name), "trace")) {
			names[name] = true
		}
	}
	return append([]string{rocketTraces}, slices.Sorted(maps.Keys(names))...)
}

// dead reports whether the topic has the letters that could not be delivered, which are
// not in the index the queries use.
func (m *rocketMessages) dead() bool {
	if m.tracing {
		return false
	}
	for i := range m.topics {
		if m.topics[i].Short == m.topic {
			return m.topics[i].rocketKind() == "DLQ"
		}
	}
	return strings.HasPrefix(m.topic, "%DLQ%")
}

func (m *rocketMessages) forget() {
	m.request = mqRequest{turn: m.request.turn + 1}
	m.found, m.problem = nil, ""
}

// question is the method that finds what the fields ask for.
func (m *rocketMessages) question() (method string, fields map[string]any, err error) {
	now := time.Now().UnixMilli()
	switch {
	case m.dead() && m.deadByKey && strings.TrimSpace(m.key) != "":
		const week = 7 * 24 * 60 * 60 * 1000
		return "mq.messagesByKey", map[string]any{"key": strings.TrimSpace(m.key), "begin": now - week, "end": now, "maxNum": 64}, nil
	case m.dead():
		return "mq.peek", map[string]any{"sub": firstText(strings.TrimSpace(m.group), "__dbx_rocketmq_dlq__"), "count": 64}, nil
	case m.by == "msgId":
		if strings.TrimSpace(m.id) == "" {
			return "", nil, errors.New(tr("Message ID is required"))
		}
		return "mq.viewMessage", map[string]any{"msgId": strings.TrimSpace(m.id)}, nil
	case m.by == "key":
		if strings.TrimSpace(m.key) == "" {
			return "", nil, errors.New(tr("Message key is required"))
		}
		return "mq.messagesByKey", map[string]any{"key": strings.TrimSpace(m.key), "begin": 0, "end": now, "maxNum": 64}, nil
	}
	since, known := m.since.value()
	until, also := m.until.value()
	switch {
	case !known || !also:
		return "", nil, errors.New(tr("Begin time or end time is invalid"))
	case since >= until:
		return "", nil, errors.New(tr("End time must be later than begin time"))
	}
	most, err := strconv.Atoi(strings.TrimSpace(m.most))
	if err != nil {
		most = 32
	}
	return "mq.messagesByTopic", map[string]any{"begin": since, "end": until, "maxNum": min(max(most, 1), 200)}, nil
}

func (m *rocketMessages) ref() mqTopicRef {
	ref := mqTopicRef{mqPlace: m.page.where(), Topic: m.topic, Persistent: true}
	for i := range m.topics {
		if topic := &m.topics[i]; topic.Short == m.topic {
			ref.Persistent, ref.Partitioned = topic.Persistent, &topic.Partitioned
		}
	}
	return ref
}

func (m *rocketMessages) query() {
	m.forget()
	if m.topic == "" {
		m.problem = tr("Select a topic before loading messages")
		return
	}
	method, fields, err := m.question()
	if err != nil {
		m.problem = err.Error()
		return
	}
	fields["topic"] = m.ref()
	if method == "mq.peek" {
		mqRead(m.page, &m.request, method, fields, func(answer mqMessages) {
			for i := range answer.Messages {
				m.found = append(m.found, answer.Messages[i].rocket(m.topic))
			}
		})
		return
	}
	mqRead(m.page, &m.request, method, fields, func(answer rocketAnswer) { m.found = answer.all() })
}

func (m *rocketMessages) declare() {
	p := m.page
	title := "Message query"
	if m.tracing {
		title = "Message trace"
	}
	mqBar(title, func() {
		if !m.dead() {
			before := m.by
			if mqChoiceBar(&m.by, words{{"topic", "Topic"}, {"key", "Message Key"}, {"msgId", "Message ID"}}); m.by != before {
				m.forget()
				ui.Canvas().RequestFrame()
			}
		}
		ui.Spacer()
		if enabled(squareButton(tr("Refresh topic list"), lucide.RefreshCw), !m.loading.busy).Clicked() {
			ui.After(m.load)
		}
		if !m.tracing && p.can.SendMessage && p.sending == nil {
			if pageButton("Send message", nil, outlineButton).Clicked() {
				p.sending = newMqSender(p)
				p.sending.topic, p.sending.topics = m.topic, m.topics
			}
		}
	})
	m.declareFields()
	failure := firstText(m.problem, m.request.failure, m.loading.failure)
	switch {
	case failure != "":
		mqFailure(failure)
	case m.request.busy:
		mqNotice(tr("Loading messages..."))
	case len(m.found) == 0:
		mqNotice(tr("No results found matching the criteria"))
	default:
		m.declareTable()
	}
	m.detail.declare(m)
	m.trace.declare(p)
}

func (m *rocketMessages) declareFields() {
	busy := m.request.busy
	field := func(label string, control func()) {
		ui.Key(label)
		ui.Column().Gap(4).Shrink(0).Children(func() {
			ui.Text(tr(label)).FontSize(12).Color(mutedInk)
			ui.Row().Gap(6).Children(control)
		})
	}
	submitted := false
	text := func(value *string, label, placeholder string, width float32) {
		if ui.TextField(value, tr(label), tr(placeholder)).Width(width).Height(30).FontSize(13).Disabled(busy).Submitted() {
			submitted = true
		}
	}
	ui.Row().FillWidth().Shrink(0).PadX(16).PadY(10).Gap(12).Items(ui.End).DrawOver(drawLowerEdge).Children(func() {
		ui.Flow().Basis(0).Grow(1).MinWidth(0).Gap(12).Items(ui.End).Children(func() {
			field("Topic", func() {
				enabled(ui.Combobox(&m.topic, m.names, func(name string) string { return name }, tr("Topic")).Placeholder(tr("Select a topic")).Width(260).Height(30).FontSize(13), !busy)
				if m.topic != m.followed { // it also changes between two paints, by a key
					m.followed = m.topic
					for i := range m.topics {
						if m.topics[i].Short == m.topic {
							topic := m.topics[i]
							m.page.topic = &topic
						}
					}
					m.deadByKey = false
					m.query()
					ui.Canvas().RequestFrame()
				}
			})
			if m.tracing {
				field("Trace topic", func() {
					ui.Select(&m.traced, firstList(m.traces, []string{rocketTraces}), func(name string) string { return name }).Label(tr("Trace topic")).MinWidth(200).Height(30).FontSize(13)
				})
			}
			switch {
			case m.dead():
				field("Consumer group", func() { text(&m.group, "Consumer group", "Consumer group (optional)", 200) })
				mqCheck(&m.deadByKey, "Query by key")
				if m.deadByKey {
					field("Message key", func() { text(&m.key, "Message key", "Business key", 200) })
				}
			case m.by == "msgId":
				field("Message ID", func() { text(&m.id, "Message ID", "e.g. 7F000001...", 300) })
			case m.by == "key":
				field("Message key", func() { text(&m.key, "Message key", "Business key", 240) })
			default:
				field("Begin time", func() { m.since.declare("Begin time", busy) })
				field("End time", func() { m.until.declare("End time", busy) })
				field("Max messages", func() { text(&m.most, "Max messages", "32", 80) })
			}
		})
		label := "Query"
		if busy {
			label = "Querying..."
		}
		if enabled(pageButton(label, nil, primaryButton).Height(30), !busy && m.topic != "").Clicked() || submitted {
			ui.After(m.query)
		}
	})
}

// firstList is the first list that has something.
func firstList(lists ...[]string) []string {
	for _, list := range lists {
		if len(list) > 0 {
			return list
		}
	}
	return nil
}

func (m *rocketMessages) declareTable() {
	p := m.page
	m.table.columns = []mqColumn{{name: "Message ID", width: 300, least: 120, grows: 1.5}, {name: "Tag", width: 110, least: 60}, {name: "Key", width: 160, least: 70, grows: 1}, {name: "StoreTime", width: 160, least: 90}, {name: "Operation", width: 170, least: 90}}
	m.table.declare(p.workspace, tr("Messages"), len(m.found), 40, nil, func(i, column int) {
		message := m.found[i]
		switch column {
		case 0:
			mqCellText(orDash(message.ID)).Mono().FontSize(12)
		case 1:
			mqCellText(orDash(message.Tag))
		case 2:
			mqCellText(orDash(message.Key))
		case 3:
			mqCellText(rocketTime(message.Stored))
		case 4:
			if mqAction("View", outlineButton).Clicked() {
				ui.After(func() { m.detail.show(m, message) })
			}
			if !m.dead() {
				if enabled(mqAction("View trace", outlineButton), message.ID != "").Clicked() {
					ui.After(func() { m.trace.show(p, message.ID, m.traced) })
				}
			}
		}
	})
}

// rocketMessageDetail shows a message, which can be sent again
// (RocketMqMessageDetailDialog.vue).
type rocketMessageDetail struct {
	open    bool
	message rocketMessage
	request mqRequest
	again   mqRequest
	sent    bool
}

func (d *rocketMessageDetail) show(m *rocketMessages, message rocketMessage) {
	*d = rocketMessageDetail{open: true, message: message, request: mqRequest{turn: d.request.turn + 1}, again: mqRequest{turn: d.again.turn + 1}}
	if m.dead() || message.ID == "" {
		return
	}
	// A list has less of a message than the server.
	mqRead(m.page, &d.request, "mq.viewMessage", map[string]any{"topic": m.ref(), "msgId": message.ID}, func(answer rocketAnswer) {
		if all := answer.all(); len(all) > 0 {
			d.message = all[0]
		}
	})
}

func (d *rocketMessageDetail) resend(m *rocketMessages) {
	p, message := m.page, &d.message
	topic, text := firstText(strings.TrimSpace(message.Topic), m.topic), message.payload()
	headers := maps.Clone(message.Headers)
	if tag := strings.TrimSpace(message.Tag); tag != "" {
		headers["TAGS"] = tag
	}
	request := map[string]any{"topic": topic, "payloadBase64": base64.StdEncoding.EncodeToString([]byte(text)), "payloadText": text, "headers": headers}
	if key := strings.TrimSpace(message.Key); key != "" {
		request["key"] = key
	}
	d.sent = false
	p.workspace.guardMq(p.at, mqOperation("Send message again", "topic", topic, "message ID", message.ID, "key", message.Key, "tag", message.Tag, "content", mqPreview(text)), func() {
		mqRead(p, &d.again, "mq.send", map[string]any{"req": request}, func(mqSent) { d.sent = true })
	})
}

func (d *rocketMessageDetail) declare(m *rocketMessages) {
	if !d.open {
		return
	}
	message := &d.message
	shown := message.payload()
	if text, ok := indented(shown); ok {
		shown = text
	}
	finished, again, trace := false, false, false
	dismissed, closed := dialog{name: "message details", title: tr("Message details"), width: 760, fills: true}.declare(func() {
		ui.Column().FillWidth().PadBottom(8).Gap(16).Children(func() {
			if d.request.busy {
				mqHint(tr("Loading messages..."))
			}
			mqProblem(firstText(d.request.failure, d.again.failure))
			if d.sent {
				mqSaid(tr("Message sent"))
			}
			mqSection("Overview", func() {
				facts := []string{tr("Topic"), firstText(message.Topic, m.topic), tr("Message ID"), message.ID, tr("Tag"), message.Tag, tr("Key"), message.Key, tr("StoreTime"), rocketTime(message.Stored)}
				if message.Queue != nil {
					facts = append(facts, tr("Partition"), strconv.FormatInt(*message.Queue, 10))
				}
				mqFacts(facts...)
			})
			var headers []string
			for _, name := range slices.Sorted(maps.Keys(message.Headers)) {
				if name != "TAGS" { // it is told above
					headers = append(headers, name, message.Headers[name])
				}
			}
			if len(headers) > 0 {
				mqSection("Headers", func() { mqFacts(headers...) })
			}
			ui.Key("body")
			ui.Column().FillWidth().Gap(10).Children(func() {
				ui.Row().FillWidth().Items(ui.Center).Children(func() {
					ui.Text(tr("Body")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
					ui.Spacer()
					if enabled(pageButton("Copy", &lucide.Copy, outlineButton), shown != "").Clicked() {
						m.page.workspace.copyText(message.payload())
					}
				})
				mqBlock(shown, 320)
			})
		})
	}, func() {
		ui.Spacer()
		finished = textButton("Close", outlineButton, nil).Clicked()
		if !m.dead() {
			trace = enabled(textButton("View trace", outlineButton, nil), message.ID != "").Clicked()
			if d.again.busy {
				ui.Spinner().Size(16, 16)
			}
			again = enabled(textButton("Resend", primaryButton, nil), !d.again.busy && !d.request.busy && strings.TrimSpace(shown) != "").Clicked()
		}
	})
	switch {
	case again:
		ui.After(func() { d.resend(m) })
	case trace:
		ui.After(func() { m.trace.show(m.page, message.ID, m.traced) })
	case finished || dismissed || closed:
		d.open = false
	}
}

// mqBlock shows a text as it is.
func mqBlock(text string, most float32) {
	if len(text) > mqMostShown {
		text = text[:mqMostShown] + "…"
	}
	ui.Scroll().FillWidth().MaxHeight(most).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
		ui.Wrap(orDash(text)).FontSize(12).LineHeight(18).Mono().Color(ink).FillWidth().Pad(12).OverflowWrap(ui.OverflowWrapAnywhere)
	})
}

var rocketNoTrace = regexp.MustCompile(`(?is)CODE:\s*17.*(not matched route info|No topic route info)|(not matched route info|No topic route info).*CODE:\s*17`)

// rocketTraceDialog tells what became of a message (RocketMqTraceDetailDialog.vue).
type rocketTraceDialog struct {
	open    bool
	id      string
	topic   string
	request mqRequest
	steps   []rocketStep
	raw     map[int]*bool // the steps whose text is shown
}

func (d *rocketTraceDialog) show(p *mqPage, id, topic string) {
	*d = rocketTraceDialog{open: true, id: id, topic: topic, request: mqRequest{turn: d.request.turn + 1}, raw: map[int]*bool{}}
	mqRead(p, &d.request, "mq.trace", map[string]any{"msgId": id, "traceTopic": topic}, func(answer rocketAnswer) {
		for _, message := range answer.all() {
			for _, step := range rocketSteps(message.payload()) {
				if step.at == 0 {
					step.at = message.Stored
				}
				step.queue, step.headers = message.Queue, message.Headers
				d.steps = append(d.steps, step)
			}
		}
	})
}

func (d *rocketTraceDialog) declare(p *mqPage) {
	mqSheet(&d.open, "message trace", tr("Message trace details"), 760, func() {
		mqFacts(tr("Message ID"), d.id, tr("Trace topic"), d.topic)
		switch {
		case d.request.busy:
			mqNotice(tr("Querying..."))
			return
		case rocketNoTrace.MatchString(d.request.failure):
			mqFailure(tr("The trace topic has no route on NameServer (CODE: 17).\n\nCommon causes:\n1. Broker trace is disabled: set traceTopicEnable=true in broker.conf and restart the broker\n2. Producer/Consumer trace is disabled: call setEnableTrace(true)\n3. A custom trace topic is used: select the correct trace topic above"))
			return
		case d.request.failure != "":
			mqFailure(d.request.failure)
			return
		case len(d.steps) == 0:
			mqNotice(tr("No trace records found"))
			return
		}
		for i := range d.steps {
			ui.Key(strconv.Itoa(i))
			d.declareStep(i)
		}
	})
}

func (d *rocketTraceDialog) declareStep(i int) {
	step := &d.steps[i]
	ui.Column().FillWidth().Pad(12).Gap(10).Radius(6).Border(1, hairline).Children(func() {
		ui.Row().FillWidth().Gap(10).Items(ui.Center).Children(func() {
			ui.Text("#" + strconv.Itoa(i+1)).FontSize(12).Color(mutedInk)
			mqBadge(firstText(step.kind, tr("Unknown")), blue500)
			ui.Text(rocketTime(step.at)).FontSize(12).Color(mutedInk)
			if step.queue != nil {
				ui.Text(trf("partition %s", strconv.FormatInt(*step.queue, 10))).FontSize(12).Color(mutedInk)
			}
			if step.success != nil {
				if *step.success {
					mqBadge(tr("Success"), green500)
				} else {
					mqBadge(tr("Failed"), danger)
				}
			}
		})
		if step.kind == "" {
			mqBlock(step.raw, 200)
		} else {
			mqFacts(step.fields...)
		}
		for _, name := range slices.Sorted(maps.Keys(step.headers)) {
			ui.Key("header " + name)
			ui.Wrap(name + ": " + step.headers[name]).FontSize(12).LineHeight(18).Color(mutedInk).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
		}
		if step.kind != "" {
			if d.raw[i] == nil {
				d.raw[i] = new(bool)
			}
			if mqFold(d.raw[i], "Raw trace", false) {
				mqBlock(step.raw, 200)
			}
		}
	})
}
