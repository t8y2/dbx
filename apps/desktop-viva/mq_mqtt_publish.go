package main

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mqttSentTopic is a topic something was sent to, and how (mqttPublishHistory.ts).
type mqttSentTopic struct {
	Topic  string `json:"topic"`
	QoS    int    `json:"qos"`
	Retain bool   `json:"retain"`
}

const mqttMostSent = 50

// mqttDraft is the last message, which the form starts with the next time.
type mqttDraft struct {
	mqttSentTopic
	Text    string `json:"payloadText"`
	Format  string `json:"encoding"`
	Cleared bool   `json:"cleared,omitempty"` // the user wants to start with an empty form
}

const mqttMostDraft = 64 << 10 // of a payload, as the file with it is written often

// mqttPublisher sends a message (MqttPublishDialog.vue).
type mqttPublisher struct {
	topic   string
	qos     int
	retain  bool
	text    string
	format  string
	kept    bool // the form is that of the last message, which a topic that is chosen does not change
	request mqRequest
	problem string
	sent    time.Duration // when the note about it goes away
	looking bool          // at the topics something was sent to
}

func newMqttPublisher(p *mqttPage) mqttPublisher {
	form, kept := p.workspace.mqLayout().Mqtt.Forms[p.at.ConnectionID]
	f := mqttPublisher{format: mqttPlain, kept: kept}
	if kept && !form.Cleared {
		f.topic, f.qos, f.retain, f.text = form.Topic, min(max(form.QoS, 0), 2), form.Retain, form.Text
		if mqttFormats.offers(form.Format) {
			f.format = form.Format
		}
	}
	return f
}

// suggest takes over a topic the user has chosen elsewhere.
func (f *mqttPublisher) suggest(topic string, always bool) {
	if !f.kept && (always || f.topic == "") {
		f.topic = topic
	}
}

// keep stores the form, and a topic something was sent to.
func (f *mqttPublisher) keep(p *mqttPage, form mqttDraft) {
	id := p.at.ConnectionID
	if len(form.Text) > mqttMostDraft {
		form.Text = ""
	}
	f.kept = true
	p.workspace.keepMqLayout(func(l *mqLayout) {
		if l.Mqtt.Forms == nil {
			l.Mqtt.Forms = map[string]mqttDraft{}
		}
		l.Mqtt.Forms[id] = form
		if form.Cleared {
			return
		}
		if l.Mqtt.Sent == nil {
			l.Mqtt.Sent = map[string][]mqttSentTopic{}
		}
		l.Mqtt.Sent[id] = mqttSentWith(l.Mqtt.Sent[id], form.mqttSentTopic)
	})
}

// mqttSentWith puts a topic at the end, where the last one is.
func mqttSentWith(all []mqttSentTopic, one mqttSentTopic) []mqttSentTopic {
	all = append(slices.DeleteFunc(slices.Clone(all), func(other mqttSentTopic) bool { return other == one }), one)
	return all[max(len(all)-mqttMostSent, 0):]
}

func (f *mqttPublisher) publish(p *mqttPage) {
	if f.request.busy {
		return
	}
	topic := strings.TrimSpace(f.topic)
	f.sent = 0
	switch f.problem, f.request.failure = "", ""; {
	case topic == "":
		f.problem = tr("Topic is required")
		return
	case strings.ContainsAny(topic, "#+"):
		f.problem = tr("Publish topics cannot contain # or + wildcards. Replace the subscription filter with a concrete topic.")
		return
	}
	payload, err := encodeMqtt(f.text, f.format)
	if err != nil {
		f.problem = err.Error()
		return
	}
	form := mqttDraft{mqttSentTopic: mqttSentTopic{topic, f.qos, f.retain}, Text: f.text, Format: f.format}
	request := map[string]any{"topic": topic, "payloadBase64": payload, "payloadText": nil, "qos": mqttQualities[f.qos], "retain": f.retain}
	if f.format == mqttPlain {
		request["payloadText"] = f.text
	}
	retain := ""
	if f.retain {
		retain = "true"
	}
	operation := mqOperation("Publish message", "topic", topic, "QoS", fmt.Sprint(f.qos), "retain", retain, "payload", onOneLine(firstWords(f.text, 200)))
	p.workspace.guardMq(p.at, operation, func() {
		mqAsk(p.workspace, p.at.ConnectionID, &f.request, "mqtt.publish", map[string]any{"request": request}, func(any) {
			f.keep(p, form)
			f.sent = ui.Canvas().Now() + 1500*time.Millisecond
			p.reread()
		})
	})
}

// firstWords is the beginning of a text.
func firstWords(text string, most int) string {
	if runes := []rune(text); len(runes) > most {
		return string(runes[:most]) + "…"
	}
	return text
}

func (f *mqttPublisher) clear(p *mqttPage) {
	*f = mqttPublisher{format: mqttPlain, request: f.request}
	f.keep(p, mqttDraft{Cleared: true})
}

func (f *mqttPublisher) hint() string {
	switch f.format {
	case mqttJSON:
		return trf("Enter JSON, for example %s", `{"key": "value"}`)
	case mqttBase64:
		return tr("Enter Base64-encoded data")
	case mqttHex:
		return tr("Enter hexadecimal data, for example 48 65 6C 6C 6F")
	case mqttCBOR, mqttMsgpack:
		return trf("Enter a JSON value; it will be encoded as %s", strings.ToUpper(f.format))
	}
	return tr("Enter message content...")
}

func (f *mqttPublisher) declare(p *mqttPage) {
	ui.Column().Fill().PadX(12).PadY(8).Gap(8).Children(func() {
		ui.Row().FillWidth().Shrink(0).Gap(8).Items(ui.Center).Children(func() {
			ui.Text(tr("Publish Message")).FontSize(13).Weight(gfx.WeightSemibold).Color(ink)
			if f.problem == "" && f.request.failure == "" && f.sent > 0 {
				if left := f.sent - ui.Canvas().Now(); left > 0 {
					ui.Text("✓ " + tr("Message published")).FontSize(12).Color(success)
					ui.Canvas().RequestFrameIn(left)
				}
			}
			ui.Spacer()
			if redisSmallButton("Clear", outlineButton).Clicked() {
				ui.After(func() { f.clear(p) })
			}
		})
		ui.Row().FillWidth().Shrink(0).Gap(6).Items(ui.Center).Children(func() {
			submitted := ui.TextField(&f.topic, tr("Topic"), tr("e.g. sensors/temperature")).Basis(0).Grow(1).MinWidth(0).Height(30).FontSize(12).Mono().Submitted()
			f.declareSent(p)
			if submitted {
				ui.After(func() { f.publish(p) })
			}
		})
		ui.Flow().FillWidth().Shrink(0).Gap(12).Items(ui.Center).Children(func() {
			quality := mqttQualities[f.qos]
			mqChoiceBar(&quality, words{{mqttQualities[0], "QoS 0"}, {mqttQualities[1], "QoS 1"}, {mqttQualities[2], "QoS 2"}})
			f.qos = mqttQuality(quality)
			ui.Text(tr([]string{"At most once", "At least once", "Exactly once"}[f.qos])).FontSize(12).Color(mutedInk)
			mqCheck(&f.retain, "Retain message")
			format, box := choose("Payload encoding", f.format, mqttFormats)
			box.Width(110).Height(28).FontSize(12)
			f.format = format
		})
		field := ui.TextArea(&f.text, tr("Payload"), f.hint()).FillWidth().Basis(0).Grow(1).MinHeight(40).FontSize(12).Mono()
		if field.State().Focused && (ui.Shortcut(gfx.ModifierControl, "enter") || ui.Primary != gfx.ModifierControl && ui.Shortcut(ui.Primary, "enter")) {
			f.publish(p)
			ui.Canvas().RequestFrame()
		}
		mqProblem(firstText(f.problem, f.request.failure))
		ui.Row().FillWidth().Shrink(0).Gap(12).Items(ui.Center).Children(func() {
			ui.Text(tr("Ctrl+Enter to publish")).FontSize(11).Color(mutedInk)
			ui.Spacer()
			label := "Publish Message"
			if f.request.busy {
				label = "Publishing..."
			}
			if enabled(pageButton(label, &lucide.Send, primaryButton), !f.request.busy && strings.TrimSpace(f.topic) != "").Clicked() {
				ui.After(func() { f.publish(p) })
			}
		})
	})
}

// declareSent is the button for the topics something was sent to, and the list of them.
func (f *mqttPublisher) declareSent(p *mqttPage) {
	id := p.at.ConnectionID
	sent := p.workspace.mqLayout().Mqtt.Sent[id]
	button := enabled(squareButton("Publish history (last 50)", lucide.ChevronUp), len(sent) > 0)
	button.Size(30, 30)
	if button.Clicked() {
		f.looking = !f.looking
		ui.Canvas().RequestFrame()
	}
	if !f.looking || len(sent) == 0 {
		f.looking = false
		return
	}
	ui.Popover(button, &f.looking, ui.PopoverSpec{Side: ui.PopoverTop, Align: ui.End, Width: 480, Padding: 4, KeepOpenOnAnchor: true}, func() {
		ui.Scroll().FillWidth().MaxHeight(320).Children(func() {
			for i := len(sent) - 1; i >= 0; i-- { // the web client has the last one at the bottom, and scrolls there
				one := sent[i]
				ui.Key(fmt.Sprint(one))
				ui.Row().FillWidth().Height(32).Shrink(0).Gap(4).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(accent)).Children(func() {
					choice := ui.ButtonBase(one.Topic).Basis(0).Grow(1).MinWidth(0).FillHeight().PadX(8).Gap(12).Items(ui.Center).Focus(focusLook())
					choice.Children(func() {
						ui.Text(one.Topic).FontSize(12).Mono().Color(primaryInk).Basis(0).Grow(1).MinWidth(0).Ellipsis()
						retain := 0
						if one.Retain {
							retain = 1
						}
						ui.Text(fmt.Sprintf("QoS:%d   retain:%d", one.QoS, retain)).FontSize(12).Color(mutedInk).Shrink(0)
					})
					if choice.Clicked() {
						f.topic, f.qos, f.retain, f.looking = one.Topic, min(max(one.QoS, 0), 2), one.Retain, false
						ui.Canvas().RequestFrame()
					}
					remove := ui.ButtonBase(trf("Delete publish history: %s", one.Topic)).Size(24, 24).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook())
					remove.Children(func() { ui.Icon(lucide.X).Size(13, 13).Color(mutedInk) })
					if remove.Clicked() {
						ui.After(func() {
							p.workspace.keepMqLayout(func(l *mqLayout) {
								l.Mqtt.Sent[id] = slices.DeleteFunc(l.Mqtt.Sent[id], func(other mqttSentTopic) bool { return other == one })
							})
						})
					}
				})
			}
		})
	})
}
