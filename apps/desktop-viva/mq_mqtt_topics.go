package main

import (
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const mqttHistory = 1000 // messages the core keeps

// mqttTopicTree is a tree of topics, and what the user has done to it.
type mqttTopicTree struct {
	search string
	chosen string // of the topics that were received
	open   map[string]bool
	shut   map[string]bool // what the user has closed in a search, and only for that
	stale  bool
	levels []*mqttLevel
	query  string // the rows were made for
	rows   []mqttTopicRow
	list   ui.ListState
}

type mqttTopicRow struct {
	level *mqttLevel
	depth int
	open  bool
}

// arrange makes the rows again when something has changed.
func (t *mqttTopicTree) arrange(levels func() []*mqttLevel, opens bool) {
	query := strings.ToLower(strings.TrimSpace(t.search))
	if !t.stale && query == t.query {
		return
	}
	if t.stale {
		t.levels = levels()
	}
	if query != t.query {
		t.shut = nil
	}
	t.stale, t.query, t.rows = false, query, nil
	var add func(levels []*mqttLevel, depth int)
	add = func(levels []*mqttLevel, depth int) {
		for _, level := range levels {
			if !level.has(query) {
				continue
			}
			open, known := t.open[level.path]
			if !known {
				open = depth < 2
			}
			if opens && query != "" {
				open = !t.shut[level.path]
			}
			t.rows = append(t.rows, mqttTopicRow{level, depth, open})
			if open {
				add(level.children, depth+1)
			}
		}
	}
	add(t.levels, 0)
}

func (t *mqttTopicTree) toggle(row mqttTopicRow, opens bool) {
	set := func(all *map[string]bool, on bool) {
		if *all == nil {
			*all = map[string]bool{}
		}
		(*all)[row.level.path] = on
	}
	if opens && t.query != "" {
		set(&t.shut, row.open)
	} else {
		set(&t.open, !row.open)
	}
	t.query += "\x00" // so that the rows are made again
	t.arrange(nil, opens)
}

// tree is the one that is shown.
func (p *mqttPage) tree() *mqttTopicTree {
	if p.listening {
		return &p.received
	}
	return &p.wanted
}

func (p *mqttPage) receivedLevels() []*mqttLevel {
	counts := map[string]int{}
	for _, message := range p.messages {
		if message.Direction != mqttSent {
			counts[message.Topic]++
		}
	}
	if chosen := p.received.chosen; chosen != "" {
		counts[chosen] += 0 // it stays when its messages have left the history
	}
	return mqttTree(slices.Sorted(maps.Keys(counts)), counts)
}

func (p *mqttPage) wantedLevels() []*mqttLevel {
	var topics []string
	for _, one := range p.saved {
		topics = append(topics, one.Topic)
	}
	levels := mqttTree(topics, nil)
	var note func(levels []*mqttLevel)
	note = func(levels []*mqttLevel) {
		for _, level := range levels {
			if i := slices.IndexFunc(p.saved, func(one mqttTopic) bool { return one.Topic == level.path }); i >= 0 && level.topic {
				level.saved = &p.saved[i]
			}
			note(level.children)
		}
	}
	note(levels)
	return levels
}

// declareTopics has the subscriptions, or the topics of what was received.
func (p *mqttPage) declareTopics() {
	ui.Row().FillWidth().Height(41).Shrink(0).PadX(12).Gap(4).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Text(tr("Subscription configuration")).FontSize(13).Weight(gfx.WeightSemibold).Color(mutedInk).Basis(0).Grow(1).MinWidth(0).Ellipsis()
		if enabled(pageButton("New subscription", &lucide.Plus, primaryButton), p.info != nil).Clicked() {
			ui.After(func() { p.form.show(p, nil) })
		}
	})
	tree := p.tree()
	ui.Column().FillWidth().Shrink(0).Pad(8).Gap(8).DrawOver(drawLowerEdge).Children(func() {
		button := ui.ButtonBase(tr("Received topics")).FillWidth().Height(28).PadX(8).Items(ui.Center).Radius(6).Border(1, hairline).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
		sign := lucide.ChevronRight
		if p.listening {
			sign = lucide.ChevronDown
			button.Background(accent)
		}
		button.Children(func() {
			ui.Text(tr("Received topics")).FontSize(12).Color(ink).Basis(0).Grow(1).MinWidth(0)
			ui.Icon(sign).Size(14, 14).Color(mutedInk)
		})
		if button.Clicked() {
			p.listening, p.received.chosen = !p.listening, ""
			p.received.stale = true
			ui.Canvas().RequestFrame()
		}
		hint := "Search subscription filters..."
		if p.listening {
			mqHint(trf("Counts received messages in the current history, up to %d. Select a topic to filter, then select it again to clear.", mqttHistory))
			hint = "Topic"
		}
		ui.Key(hint)
		ui.TextField(&tree.search, tr(hint), tr(hint)).FillWidth().Height(30).FontSize(12)
	})
	levels := p.wantedLevels
	if p.listening {
		levels = p.receivedLevels
	}
	tree.arrange(levels, p.listening)
	ui.Key("topics")
	switch {
	case p.info == nil && p.asking.busy:
		mqNotice(tr("Loading..."))
	case len(tree.levels) == 0 && p.listening:
		mqNotice(tr("No messages"))
	case len(tree.levels) == 0:
		mqNotice(tr(`No saved subscriptions. Click "New subscription" to add one.`))
	default:
		tree.list.Passive = true
		ui.List(&tree.list, len(tree.rows), func(listed ui.ListRow) { p.declareTopic(tree, tree.rows[listed.Index], listed.Element) }).Label(tr("Subscription configuration")).FillWidth().Basis(0).Grow(1)
	}
	ui.Key("quick")
	ui.Column().FillWidth().Shrink(0).Pad(8).Gap(6).DrawOver(drawUpperEdge).Children(func() {
		ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
			submitted := ui.TextField(&p.quick, tr("Enter a topic filter..."), tr("Enter a topic filter...")).Basis(0).Grow(1).MinWidth(0).Height(28).FontSize(12).Submitted()
			if enabled(redisSmallButton("Quick Subscribe", outlineButton).Height(28), !p.acting.busy).Clicked() || submitted {
				ui.After(func() { p.subscribe(strings.TrimSpace(p.quick), mqttQualities[0], p.noLocal) })
			}
		})
		mqCheck(&p.noLocal, "No Local").Disabled(!p.modern())
	})
}

func (p *mqttPage) declareTopic(tree *mqttTopicTree, row mqttTopicRow, box ui.Box) {
	level := row.level
	chosen := level.topic && (p.listening && tree.chosen == level.path || !p.listening && p.onlyTopic() == level.path)
	box.FillWidth().Height(32).PadRight(6).PadLeft(float32(row.depth)*14 + 4).Gap(4).Items(ui.Center).DrawOver(drawLowerEdge)
	tint := ink
	if chosen {
		tint = primaryInk
		box.Background(primaryInk.WithAlpha(0.1))
	} else {
		box.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.6)))
	}
	toggle := func() { ui.After(func() { tree.toggle(row, p.listening) }) }
	box.Children(func() {
		if len(level.children) > 0 {
			sign, name := lucide.ChevronRight, tr("Expand")
			if row.open {
				sign, name = lucide.ChevronDown, tr("Collapse")
			}
			arrow := ui.ButtonBase(name+" "+level.path).Size(20, 20).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook())
			arrow.Children(func() { ui.Icon(sign).Size(14, 14).Color(mutedInk) })
			if arrow.Clicked() {
				toggle()
			}
		} else {
			ui.Slot().Width(20).Shrink(0)
		}
		name := level.name
		if !level.topic {
			name += "/"
		}
		button := ui.ButtonBase(firstText(level.path, "/")).Basis(0).Grow(1).MinWidth(0).FillHeight().Items(ui.Center).Focus(focusLook())
		button.Children(func() {
			ui.Text(firstText(name, "/")).FontSize(13).Mono().Weight(gfx.WeightMedium).Color(tint).FillWidth().Ellipsis().EllipsisTooltip(true)
		})
		if button.Clicked() {
			if level.topic {
				ui.After(func() { p.chooseTopic(level.path) })
			} else {
				toggle()
			}
		}
		if level.count >= 0 {
			mqBadge(fmt.Sprint(level.count), mutedInk)
		}
		if level.saved != nil {
			p.declareSaved(*level.saved)
		}
	})
}

func (p *mqttPage) declareSaved(one mqttTopic) {
	if one.Alias != "" {
		ui.Text(one.Alias).FontSize(12).Color(mutedInk).MaxWidth(90).Ellipsis().EllipsisTooltip(true).Shrink(0)
	}
	mark := func(text string, tint gfx.Color) ui.Box {
		return ui.Row().Height(18).Shrink(0).PadX(4).Radius(4).Border(1, tint.WithAlpha(0.4)).Items(ui.Center).Children(func() { ui.Text(text).FontSize(10).Color(tint) })
	}
	mark(fmt.Sprintf("QoS %d", mqttQuality(one.QoS)), mutedInk)
	if one.NoLocal {
		mark("NL", blue500).Hit(ui.ID(), tr("No Local")).Tooltip(tr("No Local"))
	}
	active := p.subscribed[one.Topic]
	state, action, tint := "Disabled", "Enable subscription", mutedInk
	switch {
	case active:
		state, action, tint = "Subscribed", "Disable subscription", green500
	case one.Enabled:
		state = "Pending"
	}
	button := func(label string, icon gfx.Icon, tint gfx.Color) ui.Box {
		return ui.ButtonBase(tr(label)).Size(22, 22).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(label)).Children(func() {
			ui.Icon(icon).Size(13, 13).Color(tint)
		})
	}
	ui.Text(tr(state)).FontSize(10).Color(mutedInk).Shrink(0)
	if button(action, lucide.Power, tint).Disabled(p.acting.busy).Clicked() {
		ui.After(func() {
			if active {
				p.act([]mqttStep{{"mqtt.unsubscribe", map[string]any{"topic": one.Topic}}}, p.acted)
			} else {
				p.subscribe(one.Topic, one.QoS, one.NoLocal)
			}
		})
	}
	if button("Edit configuration", lucide.Pencil, mutedInk).Clicked() {
		ui.After(func() { p.form.show(p, &one) })
	}
	if button("Delete configuration", lucide.Trash2, mutedInk).Clicked() {
		ui.After(func() { p.deletion = mqttDeletion{open: true, topic: one.Topic} })
	}
}

// chooseTopic shows the messages of a topic.
func (p *mqttPage) chooseTopic(topic string) {
	if p.listening {
		if p.received.chosen == topic {
			topic = ""
		}
		p.received.chosen = topic
		p.revision++
		p.received.stale = true
		return
	}
	p.publisher.suggest(topic, true)
	p.filter([]string{topic})
}

func (p *mqttPage) subscribe(topic, quality string, noLocal bool) {
	if topic == "" {
		return
	}
	fields := map[string]any{"topic": topic, "qos": quality, "noLocal": noLocal && p.modern()}
	p.act([]mqttStep{{"mqtt.subscribe", fields}}, func(err error) {
		if err == nil {
			p.Topics, p.received.chosen = []string{topic}, ""
			p.publisher.suggest(topic, false)
			if p.quick = strings.TrimSpace(p.quick); p.quick == topic {
				p.quick = ""
			}
		}
		p.acted(err)
	})
}

// mqttTopicForm makes or changes a subscription.
type mqttTopicForm struct {
	mqDialog
	edited  string // the topic of the one that is changed
	topic   string
	alias   string
	quality string
	noLocal bool
	on      bool
}

func (f *mqttTopicForm) show(p *mqttPage, one *mqttTopic) {
	f.mqDialog.show()
	if one == nil {
		one = &mqttTopic{QoS: mqttQualities[0], Enabled: true}
	}
	f.edited, f.topic, f.alias, f.quality, f.noLocal, f.on = one.Topic, one.Topic, one.Alias, one.QoS, one.NoLocal, one.Enabled
}

func (f *mqttTopicForm) declare(p *mqttPage) {
	title := "New subscription"
	if f.edited != "" {
		title = "Edit subscription"
	}
	f.request.busy = f.open && p.acting.busy
	f.mqDialog.declare("mqtt subscription", tr(title), "Save", func(agree func()) {
		mqField(tr("Topic Filter"), func() {
			if ui.TextField(&f.topic, tr("Topic Filter"), tr("e.g. device/+/status")).FillWidth().Mono().AutoFocus().Submitted() {
				agree()
			}
			mqHint(tr("Single-level + and multi-level # wildcards are supported."))
		})
		mqField(tr("Alias (optional)"), func() {
			if ui.TextField(&f.alias, tr("Alias (optional)"), "").FillWidth().Submitted() {
				agree()
			}
		})
		mqField(tr("QoS"), func() {
			var qualities options
			for i, about := range []string{tr("At most once"), tr("At least once"), tr("Exactly once")} {
				qualities = append(qualities, struct{ value, name string }{mqttQualities[i], fmt.Sprintf("QoS %d — %s", i, about)})
			}
			f.quality = wideChoice("QoS", f.quality, qualities)
		})
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			mqCheck(&f.noLocal, "No Local").Disabled(!p.modern())
			if !p.modern() {
				ui.Text(tr("MQTT 5.0 only")).FontSize(12).Color(mutedInk)
			}
		})
		ui.Column().FillWidth().Gap(4).Children(func() {
			mqCheck(&f.on, "Enable subscription")
			mqHint(tr("Subscribe immediately after saving and restore on reconnect."))
		})
	}, func() { f.submit(p) })
}

func (f *mqttTopicForm) submit(p *mqttPage) {
	topic := strings.TrimSpace(f.topic)
	switch f.problem = ""; {
	case !validMqttFilter(topic):
		f.problem = tr("Invalid Topic Filter: + must occupy one level, and # must be the final level.")
	case topic != f.edited && slices.ContainsFunc(p.saved, func(one mqttTopic) bool { return one.Topic == topic }):
		f.problem = tr("This Topic Filter already exists.")
	case f.noLocal && !p.modern():
		f.problem = tr("No Local is not supported by MQTT 3.x. Switch to MQTT 5.0.")
	}
	if f.problem != "" {
		return
	}
	p.act(f.steps(topic, p.subscribed[f.edited]), func(err error) {
		if err != nil {
			f.problem = trf("Subscription operation failed: %s. The configuration was kept.", err.Error())
			p.refresh()
			return
		}
		f.open = false
		p.Topics, p.received.chosen = []string{topic}, ""
		p.publisher.suggest(topic, false)
		p.refresh()
	})
}

// steps are what saving does. The new settings are saved first, so that a broker which
// refuses them does not leave the user without the old ones and without the new ones.
func (f *mqttTopicForm) steps(topic string, active bool) []mqttStep {
	config := mqttTopic{Topic: topic, Alias: strings.TrimSpace(f.alias), QoS: f.quality, NoLocal: f.noLocal, Enabled: f.on}
	steps := []mqttStep{{"mqtt.saveTopic", map[string]any{"config": config}}}
	moved := f.edited != "" && f.edited != topic
	switch {
	case f.on:
		steps = append(steps, mqttStep{"mqtt.subscribe", map[string]any{"topic": topic, "qos": f.quality, "noLocal": f.noLocal}})
	case active && !moved:
		steps = append(steps, mqttStep{"mqtt.unsubscribe", map[string]any{"topic": topic}})
	}
	if moved {
		if active {
			steps = append(steps, mqttStep{"mqtt.unsubscribe", map[string]any{"topic": f.edited}})
		}
		steps = append(steps, mqttStep{"mqtt.deleteTopic", map[string]any{"topic": f.edited}})
	}
	return steps
}

// mqttDeletion asks before a subscription is given up.
type mqttDeletion struct {
	open  bool
	topic string
}

func (d *mqttDeletion) declare(p *mqttPage) {
	if !d.open {
		return
	}
	cancelled, agreed := false, false
	cancelID := dialogPart("mqtt deletion", "cancel")
	dismissed, closed := dialog{name: "mqtt deletion", title: tr("Delete configuration"), icon: &lucide.TriangleAlert, danger: true, width: 480, focus: cancelID}.declare(func() {
		ui.Wrap(trf(`Delete subscription configuration "%s"?`, d.topic)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth().PadY(16).OverflowWrap(ui.OverflowWrapAnywhere)
	}, func() {
		ui.Spacer()
		cancelled = textButton("Cancel", outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		agreed = textButton("Delete", dangerButton, nil).Clicked()
	})
	if agreed {
		topic := d.topic
		ui.After(func() { p.forget(topic) })
	}
	if agreed || cancelled || dismissed || closed {
		d.open = false
	}
}

func (p *mqttPage) forget(topic string) {
	steps := []mqttStep{{"mqtt.deleteTopic", map[string]any{"topic": topic}}}
	if p.subscribed[topic] {
		steps = slices.Insert(steps, 0, mqttStep{"mqtt.unsubscribe", map[string]any{"topic": topic}})
	}
	p.act(steps, func(err error) {
		if err == nil {
			p.Topics = slices.DeleteFunc(slices.Clone(p.Topics), func(other string) bool { return other == topic })
		}
		p.acted(err)
	})
}
