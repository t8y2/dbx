package main

import (
	"encoding/base64"
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mqSender writes a message to a topic (SendMessagePanel.vue).
type mqSender struct {
	page    *mqPage
	topic   string
	key     string
	text    string
	headers string
	open    bool // the headers are shown
	request mqRequest
	problem string
	sent    string // what was told of the last message

	tag string // of RocketMQ

	// For RabbitMQ.
	exchange string
	routing  string
	more     bool // the properties are shown
	fields   map[string]*string
	names    mqNameField
	topics   []mqTopic // to choose from
}

type mqSent struct {
	Partition *int  `json:"partition"`
	Offset    int64 `json:"offset"`
}

func newMqSender(p *mqPage) *mqSender {
	s := &mqSender{page: p, fields: map[string]*string{}}
	if p.topic != nil {
		s.topic = p.topic.Short
	}
	return s
}

// mqHeaders reads headers, one on a line. A line without a name is left out.
func mqHeaders(text string) map[string]string {
	headers := map[string]string{}
	for line := range strings.Lines(text) {
		name, value, found := strings.Cut(line, ":")
		if name = strings.TrimSpace(name); found && name != "" {
			headers[name] = strings.TrimSpace(value)
		}
	}
	return headers
}

func (s *mqSender) send() {
	p := s.page
	topic := strings.TrimSpace(s.topic)
	s.problem, s.sent = "", ""
	switch {
	case topic == "":
		s.problem = tr("Select a target topic")
		return
	case s.text == "":
		s.problem = tr("Message content is required")
		return
	}
	request := map[string]any{
		"topic": topic, "payloadBase64": base64.StdEncoding.EncodeToString([]byte(s.text)), "payloadText": s.text, "headers": mqHeaders(s.headers),
	}
	if key := strings.TrimSpace(s.key); key != "" {
		request["key"] = key
	}
	tag := ""
	if p.is(rocketQueue) {
		headers := mqHeaders(s.headers)
		if tag = strings.TrimSpace(s.tag); tag != "" {
			headers["TAGS"] = tag
		}
		request["headers"] = headers
	}
	host, properties := "", ""
	if p.is(rabbitQueue) {
		host, properties = s.forRabbit(request)
	}
	routing, _ := request["routingKey"].(string)
	operation := mqOperation("Send message", "virtual host", host, "exchange", strings.TrimSpace(s.exchange), "routing key", routing, "properties", properties, "topic", topic, "key", strings.TrimSpace(s.key), "tag", tag, "headers", strings.Join(strings.Fields(s.headers), " "), "content", mqPreview(s.text))
	p.workspace.guardMq(p.at, operation, func() {
		mqRead(p, &s.request, "mq.send", map[string]any{"req": request}, func(sent mqSent) {
			partition, offset := "-", "-"
			if sent.Partition != nil {
				partition, offset = strconv.Itoa(*sent.Partition), strconv.FormatInt(sent.Offset, 10)
			}
			s.sent = trf("Message sent — partition: %s, offset: %s", partition, offset)
			if p.is(rocketQueue) {
				s.sent = tr("Message sent")
			}
			s.text, s.key = "", ""
		})
	})
}

// declare is the form. fixed says that the topic is chosen elsewhere.
func (s *mqSender) declare(fixed bool) {
	p := s.page
	ui.Column().FillWidth().MaxWidth(900).Gap(14).Children(func() {
		mqField(tr("Target topic")+" *", func() {
			if fixed {
				ui.TextField(&s.topic, tr("Target topic"), tr("Select a topic")).FillWidth().Disabled(true)
				return
			}
			s.names.declare(&s.topic, tr("Target topic"), tr("Select a topic"), topicNames(s.topics))
		})
		mqField(tr("Message key"), func() { ui.TextField(&s.key, tr("Message key"), tr("Optional")).FillWidth() })
		if p.is(rocketQueue) {
			mqField(tr("Message tag"), func() { ui.TextField(&s.tag, tr("Message tag"), tr("Optional")).FillWidth() })
		}
		rabbit := p.is(rabbitQueue)
		if rabbit {
			mqField(tr("Exchange"), func() {
				ui.TextField(&s.exchange, tr("Exchange"), tr("Empty = default exchange")).FillWidth()
				mqHint(tr("When set, the message is published to this exchange instead of directly to the queue."))
			})
			if strings.TrimSpace(s.exchange) != "" {
				mqField(tr("Routing key"), func() { ui.TextField(&s.routing, tr("Routing key"), tr("Optional")).FillWidth() })
			}
		}
		ui.Key("content")
		ui.Column().FillWidth().Gap(6).Children(func() {
			ui.Row().FillWidth().Items(ui.Center).Children(func() {
				ui.Text(tr("Message content") + " *").FontSize(13).Weight(gfx.WeightMedium).Color(ink)
				ui.Spacer()
				if enabled(mqAction("Format JSON", outlineButton), s.text != "").Clicked() && json.Valid([]byte(s.text)) {
					if text, ok := indented(s.text); ok {
						s.text = text
						ui.Canvas().RequestFrame()
					}
				}
			})
			ui.TextArea(&s.text, tr("Message content"), "{\"key\": \"value\"}").FillWidth().Height(150).Mono().FontSize(13)
		})
		if mqFold(&s.open, "Headers", strings.TrimSpace(s.headers) != "") {
			ui.TextArea(&s.headers, tr("Headers"), tr("key: value (one per line)")).FillWidth().Height(76).Mono().FontSize(13)
		}
		if rabbit && mqFold(&s.more, "Properties", len(s.properties()) > 0) {
			s.declareProperties()
		}
		mqProblem(firstText(s.problem, s.request.failure))
		ui.Row().Gap(12).Items(ui.Center).Children(func() {
			label := "Send message"
			if s.request.busy {
				label = "Sending..."
			}
			if enabled(textButton(label, primaryButton, nil), !s.request.busy && strings.TrimSpace(s.topic) != "" && s.text != "" && p.can.SendMessage).Clicked() {
				ui.After(s.send)
			}
			if s.sent != "" {
				ui.Icon(lucide.Check).Size(14, 14).Color(success)
				ui.Text(s.sent).FontSize(13).Color(success)
			}
		})
	})
}

// declareSending is the form for a message in a dialog.
func (p *mqPage) declareSending() {
	s := p.sending
	if s == nil {
		return
	}
	finished := false
	dismissed, closed := dialog{name: "send message", title: tr("Send Message"), width: 640, fills: true}.declare(func() {
		ui.Column().FillWidth().PadBottom(8).Children(func() { s.declare(len(s.topics) == 0) })
	}, func() {
		ui.Spacer()
		finished = textButton("Close", outlineButton, nil).Clicked()
	})
	if finished || dismissed || closed {
		p.sending = nil
	}
}

// mqFold is a line that opens and closes what is below it. A dot tells that there is
// something in it while it is closed.
func mqFold(open *bool, label string, filled bool) bool {
	ui.Key(label)
	ui.Row().Children(func() {
		button := ui.DisclosureBase(open, tr(label)).Gap(6).Items(ui.Center).Radius(4).Focus(focusLook())
		button.Children(func() {
			icon := lucide.ChevronRight
			if *open {
				icon = lucide.ChevronDown
			}
			ui.Icon(icon).Size(14, 14).Color(mutedInk)
			ui.Text(tr(label)).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
			if filled && !*open {
				ui.Slot().Size(6, 6).Radius(3).Background(primaryInk)
			}
		})
	})
	return *open
}

// kafkaMessages is where the messages of a topic are read and written
// (KafkaMessagesPanel.vue).
type kafkaMessages struct {
	page     *mqPage
	request  mqRequest
	topics   []mqTopic
	names    []string
	chosen   string
	followed string // the topic the messages are of; the choice also changes between two paints, by a key
	side     string // what is open above the messages: "", "partitions" or "send"
	asking   mqRequest
	kafka    kafkaTopicStats
	table    mqTable
	sender   *mqSender
	browser  *mqBrowser
}

func newKafkaMessages(p *mqPage) *kafkaMessages {
	m := &kafkaMessages{page: p, table: mqTable{name: "message partitions"}, sender: newMqSender(p), browser: newMqBrowser(p, false)}
	if p.topic != nil {
		m.chosen, m.followed = p.topic.Short, p.topic.Short
	}
	return m
}

func (m *kafkaMessages) load() {
	p := m.page
	fields := map[string]any{"ns": p.where(), "opts": map[string]any{"includeNonPersistent": false}}
	mqRead(p, &m.request, "mq.topics", fields, func(topics []mqTopic) {
		m.topics, m.names = topics, make([]string, len(topics))
		for i := range topics {
			m.names[i] = topics[i].Short
		}
		if !slices.Contains(m.names, m.chosen) {
			if m.chosen = ""; len(m.names) == 1 {
				m.chosen = m.names[0]
			}
			m.follow()
			return
		}
		m.note()
	})
}

// note tells the rest of the page which topic it is about.
func (m *kafkaMessages) note() {
	for i := range m.topics {
		if m.topics[i].Short == m.chosen {
			topic := m.topics[i]
			if p := m.page; p.topic == nil || p.topic.Short != topic.Short {
				p.subscription = ""
				p.topic = &topic
			} else {
				p.topic = &topic
			}
			ref := m.page.ref(&topic)
			m.browser.open(&ref)
			return
		}
	}
}

// follow goes to the chosen topic.
func (m *kafkaMessages) follow() {
	m.sender.topic, m.kafka, m.asking = m.chosen, kafkaTopicStats{}, mqRequest{turn: m.asking.turn + 1}
	if m.chosen == "" {
		m.browser.open(nil)
		return
	}
	m.note()
	if m.side == "partitions" {
		m.count()
	}
}

// count reads where the partitions begin and end.
func (m *kafkaMessages) count() {
	p := m.page
	if p.topic == nil {
		return
	}
	mqRead(p, &m.asking, "mq.topicStats", map[string]any{"topic": p.ref(p.topic)}, func(stats mqTopicStats) { m.kafka = readKafkaStats(stats.Raw) })
}

func (m *kafkaMessages) declare() {
	p := m.page
	mqBar("", func() {
		placeholder := tr("Select a topic")
		if m.request.busy {
			placeholder = tr("Loading...")
		}
		box := ui.Combobox(&m.chosen, m.names, func(name string) string { return name }, tr("Topic")).Placeholder(placeholder).Width(320).Height(32).FontSize(13)
		enabled(box, len(m.names) > 0)
		if m.chosen != m.followed {
			m.followed = m.chosen
			m.follow()
			ui.Canvas().RequestFrame()
		}
		if enabled(squareButton(tr("Refresh topic list"), lucide.RefreshCw), !m.request.busy).Clicked() {
			ui.After(m.load)
		}
		ui.Spacer()
		toggle := func(side, label string) {
			button := pageButton(label, nil, outlineButton)
			if m.side == side {
				button.Background(accent)
			}
			if button.Clicked() {
				if m.side == side {
					m.side = ""
				} else if m.side = side; side == "partitions" && !m.asking.done {
					ui.After(m.count)
				}
				ui.Canvas().RequestFrame()
			}
		}
		if m.chosen != "" {
			toggle("partitions", "Kafka partitions")
			if p.can.SendMessage {
				toggle("send", "Send message")
			}
		}
	})
	if m.request.failure != "" {
		mqFailure(m.request.failure)
	}
	if m.chosen == "" {
		if m.request.busy {
			mqNotice(tr("Loading..."))
		} else {
			mqNotice(tr("Select a topic before loading messages"))
		}
		return
	}
	if m.side != "" {
		ui.Key(m.side)
		ui.Scroll().FillWidth().MaxHeight(max(p.area.Height*0.5, 200)).Shrink(0).DrawOver(drawLowerEdge).Children(func() {
			ui.Column().FillWidth().Pad(16).Gap(10).Children(func() {
				if m.side == "send" {
					m.sender.declare(true)
					return
				}
				switch {
				case m.asking.failure != "":
					mqFailure(m.asking.failure)
				case !m.asking.done:
					mqHint(tr("Loading..."))
				default:
					declareKafkaPartitions(p.workspace, &m.table, m.kafka.Partitions, 36, false)
				}
			})
		})
	}
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(m.browser.declare)
}
