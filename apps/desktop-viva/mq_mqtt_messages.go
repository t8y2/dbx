package main

import (
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/plot"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mqttMessageView is what the page keeps about a message.
type mqttMessageView struct {
	number   int
	folded   bool
	format   string // shown is in
	shown    string
	selected ui.TextSelectionState
}

// mqttIdentity is what makes a message the same when it is read again.
type mqttIdentity struct {
	topic, payload, direction string
	qos                       int
	retain                    bool
	at                        int64
}

func (m *mqttMessage) identity() mqttIdentity {
	return mqttIdentity{m.Topic, m.Base64, firstText(m.Direction, mqttReceived), m.QoS, m.Retain, m.At}
}

func (m *mqttMessage) text() string {
	if m.Text != nil {
		return *m.Text
	}
	return decodeMqtt(m.Base64, mqttPlain)
}

// in is the payload in a format.
func (m *mqttMessage) in(format string) string {
	if m.format != format {
		m.format = format
		if m.shown = m.text(); format != mqttPlain {
			m.shown = decodeMqtt(m.Base64, format)
		}
	}
	return m.shown
}

const (
	mqttInlineText  = 600
	mqttInlineLines = 8
	mqttMostShown   = 64 << 10 // of a payload, whose rest is only copied
)

// long reports whether a payload is closed until the user wants to see it.
func (m *mqttMessage) long() bool {
	if m.Text == nil {
		return len(m.Base64) > mqttInlineText/3*4
	}
	return len(*m.Text) > mqttInlineText || strings.Count(*m.Text, "\n") >= mqttInlineLines
}

// mqttFound are the messages that are shown, and what they were found with.
type mqttFound struct {
	revision                 int
	search, direction, topic string
	messages                 []*mqttMessage
}

// matching are the messages the user wants to see. They are only looked for again when
// something has changed, as their text can be long.
func (p *mqttPage) matching() []*mqttMessage {
	wanted := mqttFound{revision: p.revision, search: strings.ToLower(strings.TrimSpace(p.Search)), direction: p.Direction, topic: p.received.chosen}
	f := &p.found
	if f.revision == wanted.revision && f.search == wanted.search && f.direction == wanted.direction && f.topic == wanted.topic {
		return f.messages
	}
	for _, message := range p.messages {
		if (wanted.direction == mqttAll || message.Direction == wanted.direction) && (wanted.topic == "" || message.Topic == wanted.topic) &&
			(wanted.search == "" || strings.Contains(strings.ToLower(message.text()), wanted.search)) {
			wanted.messages = append(wanted.messages, message)
		}
	}
	*f = wanted
	return f.messages
}

func mqttButton(label string, icon gfx.Icon, pressed bool) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(26).Shrink(0).PadX(8).Gap(4).Items(ui.Center).Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	if pressed {
		button.Background(accent)
	}
	return button.Children(func() {
		ui.Icon(icon).Size(14, 14).Color(ink)
		ui.Text(tr(label)).FontSize(12).Color(ink)
	})
}

// declareBar says which messages are shown, and how.
func (p *mqttPage) declareBar() {
	found := p.matching()
	ui.Flow().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		title := tr("Messages (all topics)")
		if topic := firstText(p.received.chosen, strings.Join(p.Topics, ", ")); topic != "" {
			title = trf("Messages: %s", topic)
		}
		ui.Text(title).FontSize(13).Weight(gfx.WeightSemibold).Color(mutedInk).MaxWidth(280).Ellipsis().EllipsisTooltip(true)
		p.declareTopicFilter()
		mqChoiceBar(&p.Direction, words{{mqttAll, "All"}, {mqttReceived, "Received"}, {mqttSent, "Sent"}})
		ui.TextField(&p.Search, tr("Search message payload..."), tr("Search message payload...")).Width(200).Height(28).FontSize(12)
		count := fmt.Sprint(len(p.messages))
		if len(found) != len(p.messages) || p.found.search != "" || p.found.topic != "" || p.Direction != mqttAll {
			count = fmt.Sprintf("%d / %d", len(found), len(p.messages))
		}
		ui.Text(count).FontSize(12).Color(mutedInk)
		if !p.Charting {
			format, box := choose("Payload encoding", p.Format, mqttFormats)
			box.Width(104).Height(28).FontSize(12)
			p.Format = format
		}
		ui.Select(&p.Every, mqttPauses, func(every int) string { return fmt.Sprintf("%ds", every/1000) }).Label(tr("Refresh Interval")).Width(64).Height(28).FontSize(12)
		label, icon := "Pause", lucide.Pause
		if p.Paused {
			label, icon = "Resume", lucide.Play
		}
		if mqttButton(label, icon, false).Clicked() {
			p.Paused = !p.Paused
			ui.Canvas().RequestFrame()
		}
		if mqttButton("Metric chart", lucide.ChartLine, p.Charting).Clicked() {
			p.Charting = !p.Charting
			ui.Canvas().RequestFrame()
		}
		if !p.Charting {
			fold := func(label string, icon gfx.Icon, folded bool) {
				if enabled(mqttButton(label, icon, false), len(found) > 0).Clicked() {
					for _, message := range found {
						message.folded = folded
					}
					ui.Canvas().RequestFrame()
				}
			}
			fold("Collapse all payloads", lucide.ChevronUp, true)
			fold("Expand all payloads", lucide.ChevronDown, false)
		}
		hidden := p.workspace.mqLayout().Mqtt.HidePublisher
		label, icon = "Hide publish panel", lucide.ChevronDown
		if hidden {
			label, icon = "Show publish panel", lucide.ChevronUp
		}
		if enabled(mqttButton(label, icon, false), p.connected()).Clicked() {
			ui.After(func() { p.workspace.keepMqLayout(func(l *mqLayout) { l.Mqtt.HidePublisher = !hidden }) })
		}
	})
}

// topicsToFilter are those the page has heard of.
func (p *mqttPage) topicsToFilter() []string {
	topics := slices.Clone(p.Topics)
	add := func(topic string) {
		if !slices.Contains(topics, topic) {
			topics = append(topics, topic)
		}
	}
	for _, one := range p.saved {
		if p.subscribed[one.Topic] {
			add(one.Topic)
		}
	}
	for _, topic := range p.heard {
		add(topic)
	}
	slices.SortFunc(topics, compareLocale)
	return topics
}

func (p *mqttPage) declareTopicFilter() {
	button := enabled(mqttButton("Topic Filter", lucide.ListFilter, p.picking).Border(1, hairline), p.picking || len(p.Topics)+len(p.heard)+len(p.subscribed) > 0)
	if button.Clicked() {
		p.picking = !p.picking
		ui.Canvas().RequestFrame()
	}
	if !p.picking {
		return
	}
	ui.Popover(button, &p.picking, ui.PopoverSpec{Align: ui.Start, Width: 340, Padding: 4, KeepOpenOnAnchor: true}, func() {
		ui.Scroll().FillWidth().MaxHeight(320).Children(func() {
			row := func(name string, on bool, act func()) {
				ui.Key(name)
				ui.Row().FillWidth().Height(28).Shrink(0).PadX(8).Gap(8).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(accent)).Children(func() {
					box := ui.Checkbox(&on, name).Size(14, 14).Shrink(0)
					ui.Text(name).FontSize(12).Color(ink).LabelFor(box.N().ID).Basis(0).Grow(1).MinWidth(0).Ellipsis().EllipsisTooltip(true)
					if box.Changed() {
						ui.After(act)
					}
				})
			}
			row(tr("Messages (all topics)"), len(p.Topics) == 0, func() { p.filter(nil) })
			for _, topic := range p.topicsToFilter() {
				name := topic
				if i := slices.IndexFunc(p.saved, func(one mqttTopic) bool { return one.Topic == topic && one.Alias != "" }); i >= 0 {
					name = p.saved[i].Alias + " (" + topic + ")"
				}
				row(name, slices.Contains(p.Topics, topic), func() {
					if at := slices.Index(p.Topics, topic); at >= 0 {
						p.filter(slices.Delete(slices.Clone(p.Topics), at, at+1))
					} else {
						p.filter(append(slices.Clone(p.Topics), topic))
					}
				})
			}
		})
	})
}

func (p *mqttPage) declareMessages() {
	found := p.matching()
	switch {
	case len(p.messages) == 0:
		mqNotice(tr("No messages"))
	case len(found) == 0:
		mqNotice(tr("No loaded messages match this payload filter"))
	default:
		ui.Key("messages")
		ui.List(&p.list, len(found), func(row ui.ListRow) { p.declareMessage(found[row.Index], row.Element) }).Label(tr("Messages")).FillWidth().Basis(0).Grow(1)
	}
}

// declareMessage shows what came at the left and what was sent at the right.
func (p *mqttPage) declareMessage(m *mqttMessage, row ui.Box) {
	sent := m.Direction == mqttSent
	side, tint, word := ui.Start, blue500, "Received"
	if sent {
		side, tint, word = ui.End, green500, "Sent"
	}
	var card ui.Box
	row.FillWidth().PadX(12).PadY(6).Justify(side).Children(func() {
		card = ui.Column().Hit(ui.ID(), m.Topic).Width(0.85 * max(p.area.Width-352-24, 200)).PadX(14).PadY(8).Gap(4).Radius(6).Background(tint.WithAlpha(0.07)).DrawOver(func(d *ui.DrawContext) {
			edge := gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 2, Height: d.Rect.Height}
			if sent {
				edge.X += d.Rect.Width - 2
			}
			d.Canvas.Fill(edge, tint)
		})
		card.Children(func() {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(tr(word)).FontSize(11).Weight(gfx.WeightBold).Color(tint).Shrink(0)
				topic := ui.ButtonBase(m.Topic).MinWidth(0).PadX(3).Radius(3).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Focus(focusLook()).Disabled(p.Paused)
				topic.Children(func() {
					ui.Text(m.Topic).FontSize(12).Mono().Weight(gfx.WeightMedium).Color(blue500).Ellipsis().EllipsisTooltip(true)
				})
				if topic.Clicked() {
					ui.After(func() { p.chooseTopic(m.Topic) })
				}
				ui.Text(fmt.Sprintf("QoS%d", m.QoS)).FontSize(12).Color(mutedInk).Shrink(0)
				if m.Retain {
					ui.Text(tr("Retained")).FontSize(11).Weight(gfx.WeightMedium).Color(amber500).Shrink(0)
				}
				ui.Spacer()
				if iconButton("Copy Payload", lucide.Copy).Clicked() {
					p.workspace.copyText(m.in(p.Format))
				}
				label, icon := "Collapse payload", lucide.ChevronUp
				if m.folded {
					label, icon = "Expand payload", lucide.ChevronDown
				}
				toggle := ui.ButtonBase(tr(label) + ": " + m.Topic).Height(20).Shrink(0).PadX(6).Gap(2).Radius(4).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
				toggle.Children(func() {
					ui.Icon(icon).Size(12, 12).Color(mutedInk)
					ui.Text(tr(label)).FontSize(11).Color(mutedInk)
				})
				if toggle.Clicked() {
					m.folded = !m.folded
					ui.Canvas().RequestFrame()
				}
			})
			if !m.folded {
				text, rest := m.in(p.Format), 0
				if len(text) > mqttMostShown {
					rest = len(text) - mqttMostShown
					text = strings.ToValidUTF8(text[:mqttMostShown], "")
				}
				ui.TextSelectionArea(&m.selected).FillWidth().Children(func() {
					ui.Wrap(text).FontSize(12).LineHeight(17).Mono().Color(mutedInk).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
				})
				if rest > 0 {
					ui.Text(fmt.Sprintf("… (+%d B)", rest)).FontSize(11).Color(mutedInk)
				}
			}
			ui.Text(time.UnixMilli(m.At).Format("2006-01-02 15:04:05")).FontSize(11).Color(mutedInk)
		})
	})
	ui.ContextMenu(card, func(menu *ui.MenuItems) {
		smallMenu(menu)
		if menu.Item(tr("Copy Payload")).Clicked() {
			p.workspace.copyText(m.in(p.Format))
		}
		if menu.Item(tr("Copy Topic")).Clicked() {
			p.workspace.copyText(m.Topic)
		}
		if menu.Item(tr("Delete local message")).Destructive().Clicked() {
			ui.After(func() { p.forgetMessage(m) })
		}
	})
}

func (p *mqttPage) forgetMessage(m *mqttMessage) {
	sent := *m
	p.act([]mqttStep{{"mqtt.deleteMessage", map[string]any{"message": &sent}}}, func(err error) {
		if err != nil {
			p.failure = err.Error()
			return
		}
		p.messages = slices.DeleteFunc(slices.Clone(p.messages), func(other *mqttMessage) bool { return other == m })
		p.revision++
		p.received.stale = true
	})
}

// mqttMetrics draws numbers of the messages of a topic (MqttMetricChart.vue).
type mqttMetrics struct {
	chart    plot.Plot
	revision int
	topic    string
	from     []*mqttMessage
	topics   []string
	samples  []mqttSample // the last one first
	paths    []string
}

type mqttSample struct {
	at     int64
	fields []mqttField
}

func (s *mqttSample) value(path string) (float64, bool) {
	if i := slices.IndexFunc(s.fields, func(field mqttField) bool { return field.path == path }); i >= 0 {
		return s.fields[i].value, true
	}
	return 0, false
}

// measure reads the numbers when the messages are others.
func (c *mqttMetrics) measure(p *mqttPage) {
	found := p.matching()
	same := len(c.from) == len(found) && (len(found) == 0 || &c.from[0] == &found[0])
	if same && c.topic == p.MetricTopic && c.revision == p.revision {
		return
	}
	c.from, c.revision, c.topics, c.samples, c.paths = found, p.revision, nil, nil, slices.Clone(p.MetricPaths)
	for _, message := range found {
		if message.Direction != mqttSent && !slices.Contains(c.topics, message.Topic) {
			c.topics = append(c.topics, message.Topic)
		}
	}
	slices.Sort(c.topics)
	// A filter with wildcards can bring the same numbers of many devices, so that one topic
	// is shown until the user wants another one.
	if p.MetricTopic == "" && len(c.topics) > 0 {
		p.MetricTopic = c.topics[0]
	}
	c.topic = p.MetricTopic
	for _, message := range found {
		if message.Direction == mqttSent || message.Topic != c.topic {
			continue
		}
		sample := mqttSample{at: message.At}
		if message.Text != nil {
			sample.fields = mqttFields(*message.Text)
		}
		c.samples = append(c.samples, sample)
		for _, field := range sample.fields {
			if len(c.paths) < mqttMostFields && !slices.Contains(c.paths, field.path) {
				c.paths = append(c.paths, field.path)
			}
		}
	}
	slices.Sort(c.paths)
}

func (c *mqttMetrics) declare(p *mqttPage) {
	c.measure(p)
	ui.Key("metrics")
	ui.Scroll().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
		ui.Column().FillWidth().Pad(12).Gap(12).Children(func() {
			ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(tr("Topic")).FontSize(12).Color(mutedInk)
				topics := c.topics
				if p.MetricTopic != "" && !slices.Contains(topics, p.MetricTopic) {
					topics = append([]string{p.MetricTopic}, topics...)
				}
				topic := p.MetricTopic
				enabled(ui.Select(&topic, topics, func(topic string) string { return topic }).Label(tr("Topic")).Width(260).Height(28).FontSize(12), len(c.topics) > 0)
				if topic != p.MetricTopic {
					p.MetricTopic, p.MetricPaths = topic, nil
					ui.Canvas().RequestFrame()
				}
				ui.Text(tr("Select one or more numeric fields from received messages.")).FontSize(12).Color(mutedInk)
			})
			if len(c.paths) > 0 {
				ui.Scroll().FillWidth().MaxHeight(100).Shrink(0).Children(func() {
					ui.Flow().FillWidth().Gap(8).Children(func() {
						for _, path := range c.paths {
							ui.Key(path)
							c.declarePath(p, path)
						}
					})
				})
			}
			if !slices.ContainsFunc(c.samples, func(sample mqttSample) bool { return len(sample.fields) > 0 }) {
				mqNotice(tr("No numeric values for this topic match the current filters."))
				return
			}
			if len(p.MetricPaths) == 0 {
				return
			}
			var series []plot.Series
			for _, path := range p.MetricPaths {
				one := plot.Series{Name: path}
				for i := len(c.samples) - 1; i >= 0; i-- {
					y, ok := c.samples[i].value(path)
					if !ok {
						y = math.NaN() // which leaves a gap
					}
					one.Points = append(one.Points, plot.Point{X: float64(c.samples[i].at), Y: y})
				}
				series = append(series, one)
			}
			ui.Text(c.topic).FontSize(13).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
			c.chart.View(plot.Spec{Label: c.topic, Kind: plot.Lines, Time: true, Markers: true, Compact: true, Series: series}).FillWidth().Height(220)
		})
	})
}

func (c *mqttMetrics) declarePath(p *mqttPage, path string) {
	on := slices.Contains(p.MetricPaths, path)
	changed := false
	ui.Row().Height(26).PadX(8).Gap(6).Radius(6).Border(1, hairline).Items(ui.Center).MaxWidth(360).Children(func() {
		box := ui.Checkbox(&on, path).Size(13, 13).Shrink(0)
		changed = box.Changed()
		ui.Text(path).FontSize(12).Mono().Color(ink).LabelFor(box.N().ID).MinWidth(0).Ellipsis().EllipsisTooltip(true)
		last := "—"
		if len(c.samples) > 0 {
			if value, ok := c.samples[0].value(path); ok {
				last = docJSON(docFloat(value))
			}
		}
		ui.Text(last).FontSize(12).Mono().Color(mutedInk).Shrink(0)
	})
	if !changed {
		return
	}
	if p.MetricPaths = slices.DeleteFunc(slices.Clone(p.MetricPaths), func(other string) bool { return other == path }); on {
		p.MetricPaths = append(p.MetricPaths, path)
	}
	ui.Canvas().RequestFrame()
}
