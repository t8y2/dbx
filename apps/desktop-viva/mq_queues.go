package main

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// What a queue of RabbitMQ is, as rabbitmqQueueFeatures.ts tells it.

// mqFeature is something special about a queue, in a few letters.
type mqFeature struct {
	label, about string
	argument     bool
}

var rabbitArguments = []struct{ name, label string }{
	{"x-message-ttl", "TTL"}, {"x-expires", "EXP"}, {"x-max-length", "ML"}, {"x-max-length-bytes", "MB"}, {"x-max-priority", "MP"},
	{"x-dead-letter-exchange", "DLX"}, {"x-dead-letter-routing-key", "DLK"}, {"x-single-active-consumer", "SAC"},
	{"x-queue-mode", "QM"}, {"x-queue-master-locator", "QML"},
}

func mqArgument(value any) string {
	if text, ok := value.(string); ok {
		return text
	}
	text, _ := json.Marshal(value) // it came as JSON
	return string(text)
}

// features are the flags and the arguments of a queue. Arguments that have no letters of
// their own are counted, so that none goes unseen.
func (t *mqTopic) features() (found []mqFeature) {
	flag := func(on bool, label, about string) {
		if on {
			found = append(found, mqFeature{label: label, about: about})
		}
	}
	flag(t.Persistent, "D", "Durable")
	flag(t.AutoDelete != nil && *t.AutoDelete, "AD", "Auto-delete")
	flag(t.Exclusive != nil && *t.Exclusive, "EX", "Exclusive")
	known := map[string]bool{"x-queue-type": true} // it has a column
	for _, argument := range rabbitArguments {
		known[argument.name] = true
		if value, ok := t.Arguments[argument.name]; ok {
			found = append(found, mqFeature{argument.label, argument.name + ": " + mqArgument(value), true})
		}
	}
	var others []string
	for _, name := range slices.Sorted(maps.Keys(t.Arguments)) {
		if !known[name] {
			others = append(others, name+": "+mqArgument(t.Arguments[name]))
		}
	}
	if len(others) > 0 {
		found = append(found, mqFeature{strconv.Itoa(len(others)) + "A", strings.Join(others, " · "), true})
	}
	return found
}

// queueType is classic, quorum or stream, or empty when the server did not tell.
func (t *mqTopic) queueType() string {
	if t.QueueType != "" {
		return t.QueueType
	}
	kind, _ := t.Arguments["x-queue-type"].(string)
	return strings.TrimSpace(kind)
}

// ready is how many messages wait in the queue.
func (t *mqTopic) ready() int64 {
	switch {
	case t.Ready != nil:
		return *t.Ready
	case t.Messages != nil:
		return *t.Messages
	}
	return 0
}

// counts are all numbers of a queue.
func (t *mqTopic) counts() string {
	parts := []string{tr("Ready messages") + ": " + mqOptional(t.Ready), tr("Unacked messages") + ": " + mqOptional(t.Unacked), trIn("mqTopics.messageCount", "Messages") + ": " + mqOptional(t.Messages)}
	if t.Consumers != nil {
		parts = append(parts, tr("Consumers")+": "+mqNumber(*t.Consumers))
	}
	if t.State != "" {
		parts = append(parts, tr("State")+": "+t.State)
	}
	var arguments []string
	for _, name := range slices.Sorted(maps.Keys(t.Arguments)) {
		arguments = append(arguments, name+": "+mqArgument(t.Arguments[name]))
	}
	if len(arguments) > 0 {
		parts = append(parts, tr("Arguments")+": "+strings.Join(arguments, " · "))
	}
	return strings.Join(parts, " · ")
}

func mqPace(rate *float64) string {
	if rate == nil {
		return "-"
	}
	return strconv.FormatFloat(*rate, 'f', 2, 64)
}

// queueColumns are those of a list of queues.
func (t *mqTopics) queueColumns() []mqColumn {
	columns := []mqColumn{{name: "Name", width: 180, least: 180, grows: 1.6}}
	if t.page.allHosts() {
		columns = append(columns, mqColumn{name: "Namespace", width: 100, least: 100, grows: 0.8})
	}
	messages := mqColumn{name: "Messages", said: trIn("mqTopics.messageCount", "Messages"), width: 100, least: 70, sort: t.sortByMessages}
	switch t.sort {
	case "desc":
		messages.arrow = "↓"
	case "asc":
		messages.arrow = "↑"
	}
	about := fmt.Sprintf("%s / %s / %s (msg/s)", tr("Publish"), tr("Deliver/Get"), tr("Ack"))
	return append(columns, mqColumn{name: "Type", width: 150, least: 80}, mqColumn{name: "Features", width: 170, least: 80}, messages,
		mqColumn{name: "Consumers", width: 100, least: 70},
		mqColumn{name: "Rates", width: 190, least: 100, hint: about},
		mqColumn{name: "Actions", width: 100, least: 80})
}

// sortByMessages has the server sort all queues, and not only those of a page.
func (t *mqTopics) sortByMessages() {
	if t.sort == "desc" {
		t.sort = "asc"
	} else {
		t.sort = "desc"
	}
	t.pager.page = 1
	t.read()
}

// declareQueueCell is a cell that only queues of RabbitMQ have. It reports whether it was
// one.
func (t *mqTopics) declareQueueCell(topic *mqTopic, column string) bool {
	switch column {
	case "Namespace":
		mqCellText(orDash(topic.Namespace))
	case "Type":
		kind, tint := topic.queueType(), mutedInk
		switch kind {
		case "quorum":
			tint = blue500
		case "stream":
			tint = amber500
		}
		about := tr("Queue type reported by the management API (type or x-queue-type); classic / quorum / stream")
		mqBadge(firstText(kind, tr("Queue")), tint).Hit(ui.ID(), firstText(kind, tr("Queue"))).Tooltip(about)
		if topic.State != "" {
			mqQuietText(topic.State).FontSize(12)
		}
	case "Features":
		features := topic.features()
		if len(features) == 0 {
			mqQuietText("-")
		}
		for _, feature := range features {
			ui.Key(feature.label)
			tint := blue500
			if feature.argument {
				tint = mutedInk
			}
			ui.Row().Height(18).Shrink(0).PadX(4).Radius(3).Items(ui.Center).Border(1, tint.WithAlpha(0.4)).Hit(ui.ID(), feature.about).Tooltip(feature.about).Children(func() {
				ui.Text(feature.label).FontSize(11).Weight(gfx.WeightMedium).Color(tint)
			})
		}
	case "Messages":
		about := topic.counts()
		ui.Text(mqNumber(topic.ready())).FontSize(13).Color(ink).Hit(ui.ID(), about).Tooltip(about)
	case "Consumers":
		mqCellText(mqOptional(topic.Consumers))
	case "Rates":
		mqCellText(mqPace(topic.PublishRate) + " / " + mqPace(topic.DeliverRate) + " / " + mqPace(topic.AckRate))
	default:
		return false
	}
	return true
}

// readPage reads a page of the queues.
func (t *mqTopics) readPage() {
	sort := "name"
	if t.sort != "" {
		sort = "messagesReady"
	}
	p := t.page
	fields := map[string]any{"ns": p.where(), "opts": map[string]any{"includeNonPersistent": t.memory}, "pagination": t.pager.asked(t.search, sort, t.sort == "desc")}
	mqRead(p, &t.request, "mq.topicPage", fields, func(page mqPageOf[mqTopic]) {
		if t.pager.take(page.Page, page.Size, page.Total, page.More) {
			t.readPage()
			return
		}
		t.all, t.stale = page.Items, true
	})
}

// declareViews are the two lists RabbitMQ has in this tab.
func (t *mqTopics) declareViews() {
	ui.Row().FillWidth().Height(41).Shrink(0).PadX(16).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		view := "queues"
		if t.exchanges != nil {
			view = "exchanges"
		}
		before := view
		mqChoiceBar(&view, words{{"queues", "Queues"}, {"exchanges", "Exchanges"}})
		if view != before {
			ui.After(func() {
				if t.exchanges = nil; view == "exchanges" {
					t.exchanges = newMqExchanges(t.page)
					t.exchanges.load()
				}
			})
		}
	})
}

// mqChoiceBar are words side by side, of which one is chosen.
func mqChoiceBar(value *string, of words) {
	ui.Row().Height(28).Pad(2).Gap(2).Radius(6).Background(muted).Children(func() {
		for _, choice := range of {
			ui.Key(choice.value)
			label, tint := tr(choice.text), mutedInk
			button := ui.TabBase(value, choice.value, label).Height(24).PadX(12).Items(ui.Center).Radius(4).Focus(focusLook())
			if *value == choice.value {
				tint = ink
				button.Background(paper).Shadow(gfx.ShadowSM)
			}
			button.Children(func() { ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(tint) })
		}
	})
}
