package main

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const mqttKind tabKind = "mqtt"

// mqttPage is the console of an MQTT broker (MqttAdminConsole.vue).
type mqttPage struct {
	serverPage
	mqttState
	info       *mqttInfo
	subscribed map[string]bool
	saved      []mqttTopic
	asking     mqRequest // for all of it
	polling    mqRequest // for what is new
	acting     mqRequest // for a change
	failure    string
	lost       bool // the connection is not open any more
	clock      pageClock

	messages []*mqttMessage
	version  string // of the messages
	last     int    // number of a message
	revision int    // counts what changes the messages that are shown
	heard    []string
	found    mqttFound
	list     ui.ListState
	picking  bool // topics to filter by

	received  mqttTopicTree // the topics of what came
	wanted    mqttTopicTree // the topics of the subscriptions
	noLocal   bool
	quick     string
	listening bool // the left side shows what was received

	form      mqttTopicForm
	deletion  mqttDeletion
	retention mqttRetention
	metrics   mqttMetrics
	publisher mqttPublisher
	split     ui.SplitterState
	area      gfx.Rect
}

// mqttState is what comes back with the tab. The names are those of the web client.
type mqttState struct {
	Topics      []string `json:"selectedMessageTopics,omitempty"`
	Paused      bool     `json:"messagesPaused,omitempty"`
	Charting    bool     `json:"metricsOpen,omitempty"`
	MetricTopic string   `json:"metricTopic,omitempty"`
	MetricPaths []string `json:"metricPaths,omitempty"`
	Format      string   `json:"displayEncoding,omitempty"`
	TopicSearch string   `json:"topicSearch,omitempty"`
	Search      string   `json:"payloadSearch,omitempty"`
	Direction   string   `json:"messageDirectionFilter,omitempty"`
	Every       int      `json:"pollingIntervalMs,omitempty"`
}

const mqttAll = "all"

var mqttPauses = []int{1000, 2000, 3000, 5000}

// mqttKept is what the client keeps about MQTT for the next run.
type mqttKept struct {
	HidePublisher bool                       `json:"hidePublisher,omitempty"`
	Split         float32                    `json:"split,omitempty"`
	Sent          map[string][]mqttSentTopic `json:"sent,omitempty"` // by connection, the last one at the end
	Forms         map[string]mqttDraft       `json:"forms,omitempty"`
}

func (w *workspace) openMqtt(at target) *mqttPage {
	at = target{ConnectionID: at.ConnectionID}
	return showPage(w, at, func() *mqttPage { return newMqttPage(w, at, mqttState{}) })
}

func (w *workspace) reopenMqtt(saved savedTab) tabPage {
	var state mqttState
	_ = json.Unmarshal(saved.State, &state) // the page starts anew then
	return newMqttPage(w, saved.place(), state)
}

func newMqttPage(w *workspace, at target, state mqttState) *mqttPage {
	p := &mqttPage{serverPage: w.serverPage(at), mqttState: state}
	if !slices.Contains(mqttPauses, p.Every) {
		p.Every = mqttPauses[0]
	}
	p.Format, p.Direction = firstText(p.Format, mqttPlain), firstText(p.Direction, mqttAll)
	p.list.Passive = true
	p.list.Key = func(i int) int { return p.found.messages[i].number }
	p.publisher = newMqttPublisher(p)
	if topic := p.onlyTopic(); topic != "" && !p.publisher.kept {
		p.publisher.topic = topic
	}
	p.split.Ratio = 0.55
	if kept := w.mqLayout().Mqtt; kept.Split > 0.1 && kept.Split < 0.9 {
		p.split.Ratio = kept.Split
	}
	return p
}

func (*mqttPage) kind() tabKind { return mqttKind }

func (p *mqttPage) icon() (gfx.Icon, gfx.Color) {
	if icon := logo("mqtt", true); icon != nil {
		return *icon, ink
	}
	return lucide.Database, mutedInk
}

func (p *mqttPage) baseTitle() string {
	return firstText(p.title, p.workspace.connectionName(p.at.ConnectionID)+" - "+tr("MQTT Console"))
}

func (p *mqttPage) snapshot() savedTab {
	text, _ := json.Marshal(p.mqttState)
	return savedTab{State: text}
}

func (p *mqttPage) load() {
	p.asked = true
	p.refresh()
}

func (p *mqttPage) closed() {
	p.asking.turn++
	p.polling.turn++
}

// onlyTopic is the filter of the messages when there is one.
func (p *mqttPage) onlyTopic() string {
	if len(p.Topics) == 1 {
		return p.Topics[0]
	}
	return ""
}

func (p *mqttPage) connected() bool { return p.info != nil && p.info.Connected && !p.lost }

// modern reports whether the connection speaks MQTT 5, which has No Local.
func (p *mqttPage) modern() bool { return p.info != nil && strings.Contains(p.info.Version, "5") }

// refresh opens the connection when it is not, and reads everything.
func (p *mqttPage) refresh() {
	mqAsk(p.workspace, p.at.ConnectionID, &p.asking, "mqtt.open", nil, func(status mqttStatus) {
		p.failure = ""
		p.workspace.noteQueried(p.at.ConnectionID)
		p.takeStatus(status)
		p.reread()
	})
}

// reread reads the messages again, as others are wanted now.
func (p *mqttPage) reread() {
	p.version, p.polling.busy = "", false
	p.poll(true)
}

func (p *mqttPage) takeStatus(status mqttStatus) {
	p.info, p.lost = &status.Info, false
	subscribed := map[string]bool{}
	for _, one := range status.Subscribed {
		subscribed[one[0]] = true
	}
	if !maps.Equal(subscribed, p.subscribed) || !slices.Equal(status.Saved, p.saved) {
		p.subscribed, p.saved = subscribed, status.Saved
		p.wanted.stale = true
	}
}

// pending reports whether the broker has not answered a subscription yet.
func (p *mqttPage) pending() bool {
	return slices.ContainsFunc(p.saved, func(one mqttTopic) bool { return one.Enabled && !p.subscribed[one.Topic] })
}

// poll asks for what is new. It opens nothing: a connection that the user has closed stays
// closed. Only the state is asked for while the messages are paused, unless they are new.
func (p *mqttPage) poll(messages bool) {
	if p.polling.busy {
		return
	}
	p.polling.turn++
	p.polling.busy = true
	turn, w := p.polling.turn, p.workspace
	topics := slices.Clone(p.Topics)
	if topics == nil {
		topics = []string{}
	}
	parameters := map[string]any{"connectionId": p.at.ConnectionID, "topics": topics, "known": p.version, "messages": messages}
	w.background.run(func() func() {
		var news mqttNews
		err := w.core.call("mqtt.poll", parameters, &news)
		return func() {
			if p.polling.turn != turn {
				return
			}
			p.polling.busy, p.polling.done = false, true
			was := p.lost
			if p.lost = err != nil; p.lost != was {
				w.noteOpenConnections()
			}
			if p.lost {
				p.wanted.stale = p.wanted.stale || len(p.subscribed) > 0
				p.subscribed = nil
				return
			}
			p.takeStatus(news.Status)
			if news.Messages != nil {
				p.version = news.Version
				p.take(news.Messages, len(topics) == 0)
			}
		}
	})
}

// take keeps the messages. One that was there stays what it was, with what the user has
// done to it.
func (p *mqttPage) take(messages []*mqttMessage, all bool) {
	known := map[mqttIdentity][]*mqttMessage{}
	for _, message := range p.messages {
		known[message.identity()] = append(known[message.identity()], message)
	}
	// Of messages that are the same the older ones come last, and were there before.
	for i := len(messages) - 1; i >= 0; i-- {
		message := messages[i]
		message.Direction = firstText(message.Direction, mqttReceived)
		if same := known[message.identity()]; len(same) > 0 {
			messages[i], known[message.identity()] = same[len(same)-1], same[:len(same)-1]
			continue
		}
		p.last++
		message.number = p.last
		message.folded = message.long()
	}
	p.messages = messages
	if all {
		p.heard = nil
		for _, message := range messages {
			if !slices.Contains(p.heard, message.Topic) {
				p.heard = append(p.heard, message.Topic)
			}
		}
	}
	p.revision++
	p.received.stale = true
}

// filter shows the messages of these topics, or all.
func (p *mqttPage) filter(topics []string) {
	p.Topics, p.received.chosen = topics, ""
	p.reread()
}

// act makes a change and reads what has become of it. steps are made one after the other
// until one fails.
func (p *mqttPage) act(steps []mqttStep, done func(err error)) {
	p.acting.turn++
	p.acting.busy, p.failure = true, ""
	turn, w, id := p.acting.turn, p.workspace, p.at.ConnectionID
	w.background.run(func() func() {
		var err error
		for _, step := range steps {
			step.fields["connectionId"] = id
			if err = w.core.call(step.method, step.fields, new(any)); err != nil {
				break
			}
		}
		return func() {
			if p.acting.turn != turn {
				return
			}
			if p.acting.busy = false; done != nil {
				done(err)
			} else if err != nil {
				p.failure = err.Error()
			}
		}
	})
}

type mqttStep struct {
	method string
	fields map[string]any
}

// acted is done for a change after which the lists are read again.
func (p *mqttPage) acted(err error) {
	if err != nil {
		p.failure = err.Error()
		return
	}
	p.refresh()
}

func (p *mqttPage) declare() {
	if !p.asked {
		p.load()
	}
	if p.clock.due(time.Duration(p.Every)*time.Millisecond) && p.info != nil && !p.asking.busy && !p.retention.request.busy {
		if !p.Paused {
			p.poll(true)
		} else if p.lost || p.pending() {
			p.poll(false)
		}
	}
	ui.Key("mqtt")
	ui.Column().Fill().Background(paper).Draw(func(d *ui.DrawContext) { p.area = d.Rect }).Children(func() {
		p.declareHead()
		if failure := firstText(p.failure, p.asking.failure); failure != "" {
			ui.Key("failure")
			ui.Row().FillWidth().Shrink(0).PadX(16).PadY(8).Gap(12).Items(ui.Center).Background(danger.WithAlpha(0.06)).DrawOver(drawLowerEdge).Children(func() {
				ui.Wrap(failure).FontSize(13).LineHeight(18).Color(danger).Basis(0).Grow(1).MinWidth(0).OverflowWrap(ui.OverflowWrapAnywhere)
				if redisSmallButton("Close", outlineButton).Clicked() {
					p.failure, p.asking.failure = "", ""
					ui.Canvas().RequestFrame()
				}
			})
		}
		ui.Key("body")
		ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
			ui.Column().Width(352).Shrink(0).FillHeight().DrawOver(drawRightEdge).Children(p.declareTopics)
			ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(p.declareRight)
		})
	})
	p.form.declare(p)
	p.deletion.declare(p)
	p.retention.declare(p)
}

// declareRight has the messages, and below them the form that sends one.
func (p *mqttPage) declareRight() {
	shown := p.connected() && !p.workspace.mqLayout().Mqtt.HidePublisher
	above := ui.Column().FillWidth().MinHeight(0)
	if shown {
		above.Height(p.split.Pos).Shrink(0)
	} else {
		above.Basis(0).Grow(1)
	}
	above.Children(func() {
		p.declareBar()
		if p.Charting {
			p.metrics.declare(p)
		} else {
			p.declareMessages()
		}
	})
	if !shown {
		return
	}
	before := p.split.Ratio
	ui.SplitterBase(&p.split).Mins(140, 200).Label(tr("Drag to resize the message input")).SplitterThickness(3).Draw(func(d *ui.DrawContext) {
		line := hairline
		if d.State.Hovered || d.State.Pressed {
			line = primaryInk
		}
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + 1, Width: d.Rect.Width, Height: 1}, line)
	})
	if p.split.Ratio != before && p.split.Ratio > 0 {
		p.workspace.keepMqLayout(func(l *mqLayout) { l.Mqtt.Split = p.split.Ratio })
	}
	ui.Key("publisher")
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() { p.publisher.declare(p) })
	if p.split.Pos == 0 {
		ui.Canvas().RequestFrame() // its place is known after the first paint
	}
}

func (p *mqttPage) declareHead() {
	ui.Row().FillWidth().Height(49).Shrink(0).PadX(16).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Text(tr("MQTT Console")).FontSize(16).Weight(gfx.WeightSemibold).Color(ink).Shrink(0)
		if p.info != nil {
			ui.Text(p.info.Broker).FontSize(13).Color(mutedInk).MinWidth(0).Ellipsis().EllipsisTooltip(true).MarginLeft(4)
			if p.connected() {
				mqBadge(tr("Connected"), green500)
			} else {
				mqBadge(tr("Disconnected"), danger)
			}
		}
		ui.Spacer()
		if p.workspace.mqProduction(p.at) {
			mqBadge("PROD", productionInk)
		}
		if enabled(pageButton("Message Retention", &lucide.Clock, outlineButton), !p.retention.request.busy).Clicked() {
			ui.After(func() { p.retention.show(p) })
		}
		mqRefresh(&p.asking, p.refresh)
		if enabled(pageButton("Clear messages", nil, outlineButton), !p.acting.busy).Clicked() {
			ui.After(p.clear)
		}
	})
}

// clear empties the history of this client. The broker has nothing of it.
func (p *mqttPage) clear() {
	p.act([]mqttStep{{"mqtt.clear", map[string]any{}}}, func(err error) {
		if err != nil {
			p.failure = err.Error()
			return
		}
		p.received.chosen = ""
		p.take(nil, true)
		p.reread()
	})
}

// mqttRetention sets how long this client keeps the messages.
type mqttRetention struct {
	mqDialog
	minutes string
	loading mqRequest
}

const mqttMostMinutes = 10080

func (r *mqttRetention) show(p *mqttPage) {
	r.mqDialog.show()
	r.minutes = ""
	mqAsk(p.workspace, p.at.ConnectionID, &r.loading, "mqtt.retention", nil, func(minutes int) { r.minutes = fmt.Sprint(minutes) })
}

// value is what was typed, or -1.
func (r *mqttRetention) value() int {
	if n, ok := mqWhole(r.minutes); ok && n >= 0 && n <= mqttMostMinutes {
		return int(n)
	}
	return -1
}

func (r *mqttRetention) declare(p *mqttPage) {
	r.mqDialog.declare("mqtt retention", tr("Message Retention"), "Save", func(agree func()) {
		mqHint(tr("Set 1–10,080 minutes for this connection, or 0 for no time limit. Older messages may be removed sooner when history reaches 1,000 messages or 8 MiB. Shortening retention deletes expired messages."))
		mqField(tr("Retention (minutes)"), func() {
			if ui.TextField(&r.minutes, tr("Retention (minutes)"), "").FillWidth().AutoFocus().Disabled(r.loading.busy).Submitted() {
				agree()
			}
		})
		mqProblem(r.loading.failure)
	}, func() {
		minutes := r.value()
		if minutes < 0 {
			r.problem = tr("Retention (minutes)") + fmt.Sprintf(": 0–%d", mqttMostMinutes)
			return
		}
		r.problem = ""
		mqAsk(p.workspace, p.at.ConnectionID, &r.request, "mqtt.retention", map[string]any{"minutes": minutes}, func(int) {
			r.open = false
			if !p.Paused {
				p.reread()
			}
		})
	})
}
