package main

import (
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mqSubscriptions lists who reads a topic (SubscriptionsPanel.vue).
type mqSubscriptions struct {
	page    *mqPage
	request mqRequest
	all     []mqSubscription
	table   mqTable
	reset   mqResetForm
	peek    mqPeekDialog

	create mqSubscriptionForm
	skip   mqSkipForm
	expire mqExpireForm
}

func newMqSubscriptions(p *mqPage) *mqSubscriptions {
	return &mqSubscriptions{page: p, table: mqTable{name: "subscriptions"}}
}

func (s *mqSubscriptions) load() {
	p := s.page
	if p.topic == nil {
		return
	}
	mqRead(p, &s.request, "mq.subscriptions", map[string]any{"topic": p.ref(p.topic)}, func(all []mqSubscription) { s.all = all })
}

func (s *mqSubscriptions) declare() {
	p := s.page
	mqBar("Subscription Management", func() {
		ui.Spacer()
		if p.topic == nil {
			return
		}
		mqRefresh(&s.request, s.load)
		if p.can.CreateSubscription && enabled(pageButton("Create Subscription", &lucide.Plus, primaryButton), !s.request.busy).Clicked() {
			s.create.show()
		}
	})
	switch {
	case p.topic == nil:
		mqNotice(tr("Select a topic first"))
	case s.request.failure != "":
		mqFailure(s.request.failure)
	case s.request.busy && len(s.all) == 0:
		mqNotice(tr("Loading..."))
	case len(s.all) == 0:
		mqNotice(tr("No subscriptions for this topic"))
	default:
		s.declareTable()
	}
	s.reset.declare(s)
	s.peek.declare(s)
	s.create.declare(s)
	s.skip.declare(s)
	s.expire.declare(s)
}

func (s *mqSubscriptions) declareTable() {
	p := s.page
	s.table.columns = []mqColumn{
		{name: "Subscription name", width: 200, least: 120, grows: 1}, {name: "Type", width: 110, least: 70}, {name: "Backlog", width: 100, least: 70},
		{name: "Consume rate", width: 110, least: 80}, {name: "Consumers", width: 110, least: 80}, {name: "Actions", width: 380, least: 200, grows: 1},
	}
	if p.is(pulsarQueue) { // which can do more with one
		for i, width := range []float32{150, 80, 70, 95, 95, 575} {
			s.table.columns[i].width = width
		}
	}
	rabbit := p.is(rabbitQueue)
	if rabbit {
		s.table.columns = slices.Insert(s.table.columns, 1, mqColumn{name: "Address", width: 150, least: 90, grows: 1})
		s.table.columns[6].width = 280 // it cannot move a cursor
	}
	s.table.declare(p.workspace, tr("Subscriptions"), len(s.all), 44, func(i int, row ui.ListRow) {
		row.Element.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
		if p.subscription == s.all[i].Name {
			row.Element.Background(primaryInk.WithAlpha(0.08))
		}
		if row.Element.Clicked() {
			name := s.all[i].Name
			ui.After(func() {
				p.subscription = name
				p.show(mqClientsSide)
			})
		}
	}, func(i, column int) {
		sub := &s.all[i]
		if rabbit && column == 1 {
			var addresses []string
			for _, consumer := range sub.Consumers {
				if consumer.Address != "" {
					addresses = append(addresses, consumer.Address)
				}
			}
			mqCellText(orDash(strings.Join(addresses, ", ")))
			return
		}
		if rabbit && column > 1 {
			column--
		}
		switch column {
		case 0:
			mqCellText(sub.Name).Weight(gfx.WeightMedium)
		case 1:
			if sub.Type != "" {
				mqBadge(sub.Type, blue500)
			}
		case 2:
			switch {
			case sub.NoBacklog:
				mqQuietText("-")
			case sub.Backlog > 1000:
				mqCellText(mqNumber(sub.Backlog)).Color(amber500)
			default:
				mqCellText(mqNumber(sub.Backlog))
			}
		case 3:
			mqCellText(mqRate(sub.RateOut))
		case 4:
			if p.is(kafkaQueue) && sub.Online == nil {
				mqQuietText("-")
			} else {
				mqCellText(trf("%d consumers", len(sub.Consumers)))
			}
		case 5:
			s.declareActions(sub)
		}
	})
}

func mqRate(rate float64) string {
	return trf("%s msg/s", strconv.FormatFloat(rate, 'f', 2, 64))
}

func (s *mqSubscriptions) declareActions(sub *mqSubscription) {
	p := s.page
	ref, name := p.ref(p.topic), sub.Name
	action := func(on bool, label string, kind buttonKind, act func()) {
		if on && mqAction(label, kind).Clicked() {
			ui.After(act)
		}
	}
	action(p.can.ResetCursor, "Reset cursor", outlineButton, func() { s.reset.show(name) })
	action(p.can.SkipMessages, "Skip messages", outlineButton, func() { s.skip.show(name) })
	action(p.can.ClearBacklog, "Clear backlog", outlineButton, func() {
		p.ask("Clear backlog", trf("Clear all backlog messages for subscription \"%s\"?", name), mqOperation("Clear backlog", "topic", ref.Topic, "subscription", name),
			"mq.clearBacklog", map[string]any{"topic": ref, "sub": name}, s.load)
	})
	action(p.can.PeekMessages, "View messages", outlineButton, func() { s.peek.show(s, name) })
	action(p.can.ExpireMessages, "Expire messages", outlineButton, func() { s.expire.show(name) })
	action(true, "Delete", dangerButton, func() {
		p.ask("Delete", trf("Delete subscription \"%s\"? This action cannot be undone.", name), mqOperation("Delete subscription", "topic", ref.Topic, "subscription", name),
			"mq.deleteSubscription", map[string]any{"topic": ref, "sub": name, "force": false}, s.load)
	})
}

// mqResetForm moves the place a subscription reads from.
type mqResetForm struct {
	open      bool
	name      string
	to        string // the kind of a ResetPosition
	moment    string // in milliseconds
	partition string
	offset    string
	problem   string
	request   mqRequest
}

func (f *mqResetForm) show(name string) {
	*f = mqResetForm{open: true, name: name, to: "latest", moment: strconv.FormatInt(time.Now().UnixMilli(), 10), partition: "0", offset: "0", request: mqRequest{turn: f.request.turn + 1}}
}

// position is where to, as the core reads it, and how it is told to the user.
func (f *mqResetForm) position() (position map[string]any, told, problem string) {
	switch f.to {
	case "timestamp":
		moment, err := strconv.ParseInt(strings.TrimSpace(f.moment), 10, 64)
		if err != nil {
			return nil, "", tr("Timestamp (ms)") + ": ?"
		}
		return map[string]any{"kind": f.to, "timestampMs": moment}, mqTime(f.moment), ""
	case "partitionOffset":
		partition, failed := strconv.ParseUint(strings.TrimSpace(f.partition), 10, 31)
		offset, err := strconv.ParseUint(strings.TrimSpace(f.offset), 10, 63)
		if failed != nil || err != nil {
			return nil, "", tr("Partition and offset must be non-negative integers")
		}
		return map[string]any{"kind": f.to, "partition": partition, "offset": offset}, "partition " + strings.TrimSpace(f.partition) + ", offset " + strings.TrimSpace(f.offset), ""
	}
	return map[string]any{"kind": f.to}, f.to, ""
}

func (f *mqResetForm) submit(s *mqSubscriptions) {
	p := s.page
	position, told, problem := f.position()
	if f.problem = problem; problem != "" {
		return
	}
	ref, name := p.ref(p.topic), f.name
	p.workspace.guardMq(p.at, mqOperation("Reset cursor", "topic", ref.Topic, "subscription", name, "to", told), func() {
		p.write(&f.request, "mq.resetCursor", map[string]any{"topic": ref, "sub": name, "pos": position}, func() {
			f.open = false
			s.load()
		})
	})
}

func (f *mqResetForm) declare(s *mqSubscriptions) {
	if !f.open {
		return
	}
	p := s.page
	cancelled, agreed := false, false
	dismissed, closed := dialog{name: "reset cursor", title: trf("Reset cursor: %s", f.name), width: 500}.declare(func() {
		ui.Column().FillWidth().PadBottom(4).Gap(14).Children(func() {
			places := words{{"earliest", "Earliest message (Earliest)"}, {"latest", "Latest message (Latest)"}, {"timestamp", "Specific timestamp"}}
			if p.is(kafkaQueue) {
				places = append(places, struct{ value, text string }{"partitionOffset", "Partition and absolute offset"})
			}
			mqField(tr("Reset to"), func() { mqRadios(&f.to, places) })
			switch f.to {
			case "timestamp":
				mqField(tr("Timestamp (ms)"), func() {
					ui.TextField(&f.moment, tr("Timestamp (ms)"), "").FillWidth()
					mqHint(trf("Current time: %s", mqTime(strings.TrimSpace(f.moment))))
				})
			case "partitionOffset":
				mqField(tr("Partition"), func() { ui.TextField(&f.partition, tr("Partition"), "0").FillWidth() })
				mqField(tr("Offset"), func() { ui.TextField(&f.offset, tr("Offset"), "0").FillWidth() })
			}
			mqProblem(firstText(f.problem, f.request.failure))
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton("Cancel", outlineButton, nil).Clicked()
		agreed = enabled(textButton("Reset", primaryButton, nil), !f.request.busy).Clicked()
	})
	if agreed {
		ui.After(func() { f.submit(s) })
	}
	if cancelled || dismissed || closed {
		f.open = false
	}
}

// mqRadios is a choice of one, each on a line.
func mqRadios(value *string, of words) {
	ui.Column().Gap(8).Children(func() {
		for _, choice := range of {
			ui.Key(choice.value)
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				name := tr(choice.text)
				radioDot(value, choice.value, name)
				line := ui.Text(name).FontSize(13).Color(ink).Hit(ui.ID(), "")
				if line.Clicked() {
					*value = choice.value
					ui.Canvas().RequestFrame()
				}
			})
		}
	})
}

// mqPeekDialog shows the next messages of a subscription, which keeps them.
type mqPeekDialog struct {
	open    bool
	name    string
	count   string
	decode  bool
	found   mqMessages
	request mqRequest
}

func (d *mqPeekDialog) show(s *mqSubscriptions, name string) {
	*d = mqPeekDialog{open: true, name: name, count: "5", request: mqRequest{turn: d.request.turn + 1}}
	d.load(s)
}

func (d *mqPeekDialog) load(s *mqSubscriptions) {
	p := s.page
	count, _ := strconv.Atoi(strings.TrimSpace(d.count)) // what is not a number is one
	count = min(max(count, 1), 100)
	d.count = strconv.Itoa(count)
	mqRead(p, &d.request, "mq.peek", map[string]any{"topic": p.ref(p.topic), "sub": d.name, "count": count}, func(found mqMessages) { d.found = found })
}

func (d *mqPeekDialog) declare(s *mqSubscriptions) {
	if !d.open {
		return
	}
	done := false
	dismissed, closed := dialog{name: "peek", title: trf("Peek messages: %s", d.name), width: 760, height: 640}.declare(func() {
		ui.Row().FillWidth().Shrink(0).Gap(12).PadBottom(10).Items(ui.Center).Children(func() {
			ui.Text(tr("Count")).FontSize(13).Color(mutedInk)
			again := ui.TextField(&d.count, tr("Count"), "5").Width(72).Height(28).FontSize(13).Submitted()
			mqCheck(&d.decode, "Decode")
			if enabled(pageButton("Refresh", nil, outlineButton), !d.request.busy).Clicked() || again && !d.request.busy {
				ui.After(func() { d.load(s) })
			}
		})
		if d.found.Incomplete {
			mqHint(tr("The message results are incomplete because the broker did not finish the snapshot."))
		}
		switch {
		case d.request.failure != "":
			mqFailure(d.request.failure)
		case d.request.busy && len(d.found.Messages) == 0:
			mqNotice(tr("Loading..."))
		case len(d.found.Messages) == 0:
			mqNotice(tr("No messages to view"))
		default:
			ui.Scroll().FillWidth().Basis(0).Grow(1).MarginBottom(12).Children(func() {
				ui.Column().FillWidth().Gap(10).Children(func() {
					for i := range d.found.Messages {
						ui.KeyInt(i)
						mqMessageCard(&d.found.Messages[i], d.decode)
					}
				})
			})
		}
	}, func() {
		ui.Spacer()
		done = textButton("Close", outlineButton, nil).Clicked()
	})
	if done || dismissed || closed {
		d.open = false
	}
}

const mqMostShown = 20_000

// mqMessageCard is a message with all that is known about it.
func mqMessageCard(m *mqMessage, decode bool) {
	ui.Column().FillWidth().Radius(6).Border(1, hairline).Children(func() {
		ui.Flow().FillWidth().Gap(12).PadX(12).PadY(8).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
			fact := func(text string) { ui.Text(text).FontSize(12).Color(mutedInk) }
			fact("#" + strconv.Itoa(m.Position))
			if m.ID != "" {
				fact(m.ID)
			}
			if m.Key != "" {
				fact(trf("key=%s", mqPreview(m.Key)))
			}
			for _, name := range slices.Sorted(maps.Keys(m.Properties)) {
				fact(name + "=" + mqPreview(m.Properties[name]))
			}
		})
		text := m.payload(decode)
		if len(text) > mqMostShown { // it is laid out as a whole
			text = strings.ToValidUTF8(text[:mqMostShown], "") + "…"
		}
		ui.Wrap(text).FontSize(12).LineHeight(18).Mono().Color(ink).FillWidth().PadX(12).PadY(8).OverflowWrap(ui.OverflowWrapAnywhere)
	})
}
