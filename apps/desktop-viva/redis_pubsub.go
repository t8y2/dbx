package main

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const (
	redisMessagesMost = 500
	redisChannelsMost = 30     // remembered
	redisPayloadShown = 10_000 // characters of a message
)

type redisTopics struct {
	Channels []string `json:"channels"`
	Patterns []string `json:"patterns"`
}

type redisMessage struct {
	Channel string  `json:"channel"`
	Pattern *string `json:"pattern"`
	Payload string  `json:"payload"`
	at      time.Time
	number  int
}

// redisPubSub hears messages and sends them (RedisPubSubPanel.vue).
type redisPubSub struct {
	page             *redisPage
	channel, pattern redisNameField
	topics           redisTopics
	target           redisNameField
	message          string
	sending          bool
	connected        bool
	stop             context.CancelFunc // while it is connected or connects
	attempt          int
	messages         []redisMessage
	number           int
	selected         ui.TextSelectionState
}

func newRedisPubSub(page *redisPage) redisPubSub {
	names := func(kind string) func() []string {
		return func() []string { return page.channelHistory(kind) }
	}
	return redisPubSub{
		page:    page,
		channel: redisNameField{hint: "Channel name", names: names("channel")},
		pattern: redisNameField{hint: "Pattern (e.g. news:*)", names: names("pattern")},
		target:  redisNameField{hint: "Channel", names: names("channel")},
		topics:  redisTopics{[]string{}, []string{}},
	}
}

// Messages are not of a database, so the connection alone counts for the names.
func (p *redisPage) channelHistory(kind string) []string {
	return p.workspace.panes.layout.RedisChannels[kind+":"+p.at.ConnectionID]
}

func (p *redisPage) rememberChannel(kind, name string) {
	key := kind + ":" + p.at.ConnectionID
	names := redisNamesWith(p.channelHistory(kind), name)
	p.workspace.keepLayout(func(l *layout) {
		all := map[string][]string{} // the one before can be on its way to the file
		for key, value := range l.RedisChannels {
			all[key] = value
		}
		all[key] = names
		l.RedisChannels = all
	})
}

// redisNamesWith puts a name first. Unlike a search it counts with its case.
func redisNamesWith(names []string, name string) []string {
	names = append([]string{name}, slices.DeleteFunc(slices.Clone(names), func(other string) bool { return other == name })...)
	return names[:min(len(names), redisChannelsMost)]
}

func (s *redisPubSub) listener() string { return fmt.Sprintf("redis-%d-%d", s.page.id, s.attempt) }

func (s *redisPubSub) connect() {
	if s.stop != nil {
		return
	}
	s.attempt++
	w, attempt := s.page.workspace, s.attempt
	ctx, stop := context.WithCancel(context.Background())
	s.stop = stop
	request := struct {
		redisPlace
		Topics   redisTopics `json:"topics"`
		Listener string      `json:"listener"`
	}{redisPlaceOf(s.page.at), s.topics, s.listener()}
	w.background.run(func() func() {
		news := followTask(ctx, w.core.call, "redis.listen", request, func(batches [][]redisMessage) {
			heard := slices.Concat(batches...)
			now := time.Now()
			w.background.post(func() {
				if s.attempt != attempt {
					return
				}
				if !s.connected {
					s.connected = true
					s.retune() // to what was changed meanwhile
				}
				s.hear(heard, now)
			})
		})
		return func() {
			stop()
			if s.attempt != attempt {
				return
			}
			before := s.connected
			s.connected, s.stop = false, nil
			switch {
			case news.State != taskFailed:
			case before:
				w.toaster.Show(news.Error, "", ui.ToastDefault)
			default:
				w.report(errors.New(trf("Connection failed: %s", news.Error)))
			}
		}
	})
}

func (s *redisPubSub) hear(messages []redisMessage, at time.Time) {
	for _, message := range messages {
		s.number++
		message.at, message.number = at, s.number
		if len(message.Payload) > redisPayloadShown {
			message.Payload = strings.ToValidUTF8(message.Payload[:redisPayloadShown], "") + "…"
		}
		s.messages = append(s.messages, message)
	}
	s.messages = slices.Clone(s.messages[max(len(s.messages)-redisMessagesMost, 0):])
}

func (s *redisPubSub) disconnect() {
	if s.stop != nil {
		s.stop()
	}
	s.attempt++ // nothing that comes now counts
	s.connected, s.stop = false, nil
}

// retune tells the core what is to be heard now.
func (s *redisPubSub) retune() {
	if !s.connected {
		return
	}
	w := s.page.workspace
	request := struct {
		Topics   redisTopics `json:"topics"`
		Listener string      `json:"listener"`
	}{redisTopics{slices.Clone(s.topics.Channels), slices.Clone(s.topics.Patterns)}, s.listener()}
	w.background.run(func() func() {
		err := w.core.call("redis.retune", request, new(any))
		return func() { w.report(err) }
	})
}

// subscribe adds what is typed to the names of a kind.
func (s *redisPubSub) subscribe(kind string, field *redisNameField, names *[]string) {
	name := strings.TrimSpace(field.text())
	if name == "" || slices.Contains(*names, name) || !s.connected {
		return
	}
	*names = append(slices.Clone(*names), name)
	field.clear()
	s.page.rememberChannel(kind, name)
	s.retune()
}

// publish sends the message. The core counts it among the writes.
func (s *redisPubSub) publish() {
	channel, message := strings.TrimSpace(s.target.text()), s.message
	if channel == "" || message == "" || s.sending || s.page.readOnly() {
		return
	}
	command := "PUBLISH " + redisArgument([]byte(channel)) + " " + redisShownArgument(message)
	s.page.workspace.guardRedis(s.page.at, "Redis Pub/Sub", command, func() { s.send(channel, message) }, nil)
}

func (s *redisPubSub) send(channel, message string) {
	s.sending = true
	w := s.page.workspace
	request := struct {
		redisPlace
		Channel string `json:"channel"`
		Message string `json:"message"`
	}{redisPlaceOf(s.page.at), channel, message}
	w.background.run(func() func() {
		err := w.core.call("redis.publish", request, new(any))
		return func() {
			s.sending = false
			if err != nil {
				w.report(errors.New(trf("Publish failed: %s", err)))
				return
			}
			if s.message == message {
				s.message = ""
			}
			s.page.rememberChannel("channel", channel)
		}
	})
}

func (s *redisPubSub) declare() {
	title := func(text string) { ui.Text(tr(text)).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink) }
	ui.Row().FillWidth().Height(35).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.3)).DrawOver(drawLowerEdge).Children(func() {
		title("Pub/Sub")
		ui.Spacer()
		state, tint, dot := "Disconnected", mutedInk, mutedInk.WithAlpha(0.6)
		if s.connected {
			state, tint, dot = "Connected", green500, green500
		} else if s.stop != nil {
			state = "Connecting..."
		}
		ui.Row().Gap(4).Items(ui.Center).Children(func() {
			ui.Row().Size(8, 8).Radius(4).Background(dot)
			ui.Text(tr(state)).FontSize(12).Color(tint)
		})
		if s.connected {
			if redisSmallButton("Disconnect", outlineButton).Clicked() {
				ui.After(s.disconnect)
			}
		} else if enabled(redisSmallButton("Connect", primaryButton), s.stop == nil).Clicked() {
			ui.After(s.connect)
		}
	})
	ui.Column().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(8).DrawOver(drawLowerEdge).Children(func() {
		part := func(kind, name, action string, field *redisNameField, names *[]string, fill, tint gfx.Color) {
			ui.Key(kind)
			box := ui.Column().FillWidth().Gap(4)
			if !s.connected {
				box.Opacity(0.5)
			}
			box.Children(func() {
				title(name)
				ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
					submitted := field.declare(s.page.workspace, !s.connected)
					if redisSmallButton(action, primaryButton).Height(28).Disabled(!s.connected).Clicked() || submitted {
						ui.After(func() { s.subscribe(kind, field, names) })
					}
				})
				if len(*names) > 0 {
					ui.Flow().FillWidth().Gap(4).Children(func() {
						for _, topic := range *names {
							ui.Key(topic)
							ui.Row().Height(20).PadX(6).Gap(4).Radius(4).Background(fill).Items(ui.Center).MaxWidth(400).Children(func() {
								ui.Text(topic).FontSize(12).Color(tint).Ellipsis().EllipsisTooltip(true)
								remove := ui.ButtonBase(trf("Unsubscribe from %s", topic)).Size(14, 14).Shrink(0).Radius(3).Center().Focus(focusLook())
								cross := tint
								if remove.State().Hovered {
									cross = danger
								}
								remove.Children(func() { ui.Icon(lucide.X).Size(11, 11).Color(cross) })
								if remove.Disabled(!s.connected).Clicked() {
									ui.After(func() {
										*names = slices.DeleteFunc(slices.Clone(*names), func(other string) bool { return other == topic })
										s.retune()
									})
								}
							})
						}
					})
				}
			})
		}
		part("channel", "Channels", "Subscribe", &s.channel, &s.topics.Channels, blue500.WithAlpha(0.15), blue500)
		part("pattern", "Patterns", "PSubscribe", &s.pattern, &s.topics.Patterns, purple.WithAlpha(0.15), purple)
	})
	ui.Row().FillWidth().Height(33).Shrink(0).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		title("Messages")
		ui.Text(fmt.Sprintf("(%d)", len(s.messages))).FontSize(12).Color(mutedInk)
		ui.Spacer()
		if redisSmallButton("Clear", outlineButton).Clicked() {
			s.messages = nil
			ui.Canvas().RequestFrame()
		}
	})
	ui.Scroll().FillWidth().Basis(0).Grow(1).MinHeight(48).Follow(true).Children(s.declareMessages)
	ui.Column().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(6).DrawOver(drawUpperEdge).Children(func() {
		title("Publish")
		writes := !s.page.readOnly()
		s.target.declare(s.page.workspace, !writes)
		ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
			submitted := ui.TextField(&s.message, tr("Message"), tr("Message")).Basis(0).Grow(1).MinWidth(0).Height(28).FontSize(12).Disabled(!writes).Submitted()
			if enabled(redisSmallButton("Send", primaryButton).Height(28).PadX(12), writes && !s.sending).Clicked() || submitted {
				ui.After(s.publish)
			}
		})
	})
}

func (s *redisPubSub) declareMessages() {
	if len(s.messages) == 0 {
		ui.Row().FillWidth().PadY(20).PadX(12).Center().Children(func() {
			ui.Wrap(tr("No messages yet. Subscribe to a channel to receive messages.")).FontSize(12).Mono().Color(mutedInk)
		})
		return
	}
	ui.TextSelectionArea(&s.selected).FillWidth().PadX(12).PadY(4).Children(func() {
		for i := range s.messages {
			message := &s.messages[i]
			ui.KeyInt(message.number)
			ui.Row().FillWidth().PadY(2).Gap(8).Items(ui.Start).DrawOver(drawLowerEdge).Children(func() {
				ui.Text(message.at.Format("15:04:05")).FontSize(12).LineHeight(16).Mono().Shrink(0).Color(mutedInk)
				ui.Text(onOneLine(message.Channel)).FontSize(12).LineHeight(16).Weight(gfx.WeightSemibold).Mono().Color(blue500).MaxWidth(240).Shrink(0).Ellipsis()
				if message.Pattern != nil {
					ui.Text("(" + onOneLine(*message.Pattern) + ")").FontSize(12).LineHeight(16).Mono().Color(purple).MaxWidth(160).Shrink(0).Ellipsis()
				}
				ui.Wrap(message.Payload).FontSize(12).LineHeight(16).Mono().Color(ink).Basis(0).Grow(1).MinWidth(0).OverflowWrap(ui.OverflowWrapAnywhere)
			})
		}
	})
}

// redisSmallButton is a button of the bars here.
func redisSmallButton(label string, kind buttonKind) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(22).Shrink(0).PadX(8).Radius(4).Center().Focus(focusLook())
	tint := ink
	if kind == primaryButton {
		tint = onPrimary
		button.Background(primaryInk)
	} else {
		button.Border(1, hairline).Hover(ui.Look{}.Background(muted))
	}
	return button.Children(func() { ui.Text(tr(label)).FontSize(12).Color(tint) })
}

// redisNameField is a field with the names that were used before in a list below it
// (RedisPubSubHistoryInput.vue).
type redisNameField struct {
	hint    string
	names   func() []string
	field   ui.Field
	open    bool
	focused bool
	place   int // in the list, or -1
}

func (f *redisNameField) text() string { return f.field.Text() }
func (f *redisNameField) clear()       { f.field.SetText(""); f.close() }
func (f *redisNameField) close()       { f.open, f.place = false, -1 }

func (f *redisNameField) found() []string {
	query := strings.ToLower(strings.TrimSpace(f.text()))
	return slices.DeleteFunc(slices.Clone(f.names()), func(name string) bool { return !strings.Contains(strings.ToLower(name), query) })
}

func (f *redisNameField) declare(w *workspace, off bool) (submitted bool) {
	names := f.found()
	field := ui.TextField(&f.field, tr(f.hint), tr(f.hint)).Basis(0).Grow(1).MinWidth(0).Height(28).FontSize(12).Disabled(off).
		OnKey(func(event gfx.KeyEvent) gfx.EventResult { return f.key(event, names) })
	submitted = field.Submitted()
	focused := field.State().Focused && !off
	if focused && (!f.focused || field.Changed()) {
		f.open, f.place = true, -1
	} else if !focused {
		f.close()
	}
	f.focused = focused
	if !f.open || len(names) == 0 {
		return submitted
	}
	open := true
	// It closes with the focus. To let it do that itself would take the keyboard from the
	// field where that is in a dialog.
	ui.Popover(field, &open, ui.PopoverSpec{MatchAnchorWidth: true, Padding: 4, Instant: true, KeepOpenOnAnchor: true, NoDismiss: true}, func() {
		ui.Scroll().FillWidth().MaxHeight(136).Children(func() {
			for i, name := range names {
				ui.Key(name)
				row := ui.ButtonBase(name).FillWidth().Height(24).Shrink(0).PadX(8).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(accent))
				if i == f.place {
					row.Background(accent)
				}
				row.Children(func() { ui.Text(name).FontSize(12).Color(ink).Ellipsis().Basis(0).Grow(1).MinWidth(0) })
				if row.Clicked() {
					f.field.SetText(name)
					f.close()
					field.RequestFocus()
				}
			}
		})
	})
	return submitted
}

func (f *redisNameField) key(event gfx.KeyEvent, names []string) gfx.EventResult {
	handled := gfx.EventResult{Handled: true, Repaint: true}
	if event.Release || event.Modifiers != 0 {
		return gfx.EventResult{}
	}
	switch event.Key {
	case gfx.KeyDown, gfx.KeyUp:
		if len(names) == 0 {
			return gfx.EventResult{}
		}
		f.open = true
		switch {
		case event.Key == gfx.KeyDown:
			f.place = min(f.place+1, len(names)-1)
		case f.place < 0:
			f.place = len(names) - 1
		default:
			f.place--
		}
	case gfx.KeyEscape:
		if !f.open || len(names) == 0 {
			return gfx.EventResult{}
		}
		f.close()
	case gfx.KeyEnter:
		if !f.open || f.place < 0 || f.place >= len(names) {
			f.close()
			return gfx.EventResult{} // it is submitted
		}
		f.field.SetText(names[f.place])
		f.close()
	default:
		return gfx.EventResult{}
	}
	return handled
}
