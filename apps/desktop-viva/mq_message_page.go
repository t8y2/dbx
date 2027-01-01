package main

import (
	"maps"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// rabbitProperties are what a message of RabbitMQ can carry besides its headers.
var rabbitProperties = []string{"content_type", "content_encoding", "delivery_mode", "priority", "correlation_id", "reply_to", "expiration", "message_id", "timestamp", "type", "user_id", "app_id"}

func topicNames(topics []mqTopic) []string {
	names := make([]string, len(topics))
	for i := range topics {
		names[i] = topics[i].Short
	}
	return names
}

// properties are those with a value.
func (s *mqSender) properties() map[string]string {
	filled := map[string]string{}
	for name, value := range s.fields {
		if text := strings.TrimSpace(*value); text != "" {
			filled[name] = text
		}
	}
	return filled
}

// forRabbit adds to a message what only RabbitMQ has, and tells what that is. A queue of a
// list of all virtual hosts is in its own. Without one the message goes to the virtual host
// of the connection.
func (s *mqSender) forRabbit(request map[string]any) (host, told string) {
	if properties := s.properties(); len(properties) > 0 {
		request["properties"] = properties
		var parts []string
		for _, name := range slices.Sorted(maps.Keys(properties)) {
			parts = append(parts, name+"="+properties[name])
		}
		told = strings.Join(parts, ", ")
	}
	if exchange := strings.TrimSpace(s.exchange); exchange != "" {
		request["exchange"] = exchange
		if routing := strings.TrimSpace(s.routing); routing != "" {
			request["routingKey"] = routing
		}
	}
	if host = s.place().Namespace; host == rabbitAllHosts {
		return "", told
	}
	request["namespace"] = host
	return host, told
}

// target is the topic whose name is typed, when it is a known one.
func (s *mqSender) target() *mqTopic {
	name := strings.TrimSpace(s.topic)
	for i := range s.topics {
		if s.topics[i].Short == name {
			return &s.topics[i]
		}
	}
	return nil
}

func (s *mqSender) place() mqPlace {
	p := s.page
	if topic := s.target(); topic != nil && topic.Namespace != "" {
		return p.placeOf(topic.Namespace)
	}
	if p.topic != nil {
		return p.placeOf(p.topic.Namespace)
	}
	return p.where()
}

func (s *mqSender) declareProperties() {
	half := func(name string) {
		if s.fields[name] == nil {
			s.fields[name] = new(string)
		}
		value := s.fields[name]
		ui.Key(name)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(6).Children(func() {
			ui.Row().FillWidth().Height(24).Items(ui.Center).Children(func() {
				label := name
				switch name {
				case "expiration":
					label += " (" + tr("milliseconds") + ")"
				case "timestamp":
					label += " (" + tr("Unix seconds") + ")"
				}
				ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
				ui.Spacer()
				if name == "content_type" {
					button := ui.ButtonBase("application/json").Height(22).PadX(6).Radius(4).Border(1, hairline).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
					button.Children(func() { ui.Text("application/json").FontSize(11).Color(ink) })
					if button.Clicked() {
						*value = "application/json"
						ui.Canvas().RequestFrame()
					}
				}
			})
			if name == "delivery_mode" {
				ui.Select(value, []string{"", "1", "2"}, func(mode string) string {
					switch mode {
					case "1":
						return "1 — " + tr("Non-persistent")
					case "2":
						return "2 — " + tr("Persistent")
					}
					return tr("Optional")
				}).Label(name).FillWidth()
				return
			}
			ui.TextField(value, name, tr("Optional")).FillWidth()
		})
	}
	ui.Column().FillWidth().Gap(12).Children(func() {
		for i := 0; i < len(rabbitProperties); i += 2 {
			ui.Key(rabbitProperties[i])
			ui.Row().FillWidth().Gap(16).Children(func() {
				half(rabbitProperties[i])
				half(rabbitProperties[i+1])
			})
		}
	})
}

// mqMessagePage writes messages and reads those of the topic that is typed
// (SendMessagePanel.vue).
type mqMessagePage struct {
	page    *mqPage
	request mqRequest
	sender  *mqSender
	browser *mqBrowser
	split   ui.SplitterState
}

func newMqMessagePage(p *mqPage) *mqMessagePage {
	return &mqMessagePage{page: p, sender: newMqSender(p), browser: newMqBrowser(p, false)}
}

func (m *mqMessagePage) load() {
	p := m.page
	if !p.can.ListTopics || !p.where().whole() {
		return
	}
	fields := map[string]any{"ns": p.where(), "opts": map[string]any{"includeNonPersistent": false}}
	mqRead(p, &m.request, "mq.topics", fields, func(topics []mqTopic) { m.sender.topics = topics })
}

// follow has the lower half read from the topic that is typed above it.
func (m *mqMessagePage) follow() {
	s := m.sender
	name := strings.TrimSpace(s.topic)
	if name == "" {
		m.browser.open(nil)
		return
	}
	ref := mqTopicRef{mqPlace: s.place(), Topic: name, Persistent: true}
	if topic := s.target(); topic != nil {
		ref.Persistent, ref.Partitioned = topic.Persistent, &topic.Partitioned
	}
	if b := m.browser; b.topic == nil || b.topic.Topic != ref.Topic || b.topic.mqPlace != ref.mqPlace {
		b.open(&ref)
	}
}

func (m *mqMessagePage) declare() {
	p := m.page
	if !p.where().whole() {
		mqNotice(tr("Select a namespace or topic first"))
		return
	}
	m.follow()
	mqBar("Send Message", func() {
		ui.Spacer()
		if enabled(squareButton(tr("Refresh topic list"), lucide.RefreshCw), !m.request.busy).Clicked() {
			ui.After(m.load)
		}
		if enabled(pageButton("Clear", nil, outlineButton), !m.sender.request.busy).Clicked() {
			ui.After(func() {
				topics := m.sender.topics
				m.sender = newMqSender(p)
				m.sender.topic, m.sender.topics = "", topics
			})
		}
	})
	form := func() {
		ui.Scroll().Fill().Children(func() {
			ui.Column().FillWidth().Pad(16).Gap(10).Children(func() {
				if m.request.failure != "" {
					mqProblem(m.request.failure)
				}
				m.sender.declare(false)
			})
		})
	}
	if !p.can.PeekMessages {
		form()
		return
	}
	mqPanes(&m.split, 0.55, form, func() {
		if m.browser.topic == nil {
			mqNotice(tr("Select a topic before loading messages"))
			return
		}
		m.browser.declare()
	})
}
