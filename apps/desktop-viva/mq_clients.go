package main

import (
	"slices"
	"strconv"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// mqClients shows who writes and who reads a topic (ProducerConsumerPanel.vue).
type mqClients struct {
	page          *mqPage
	request       mqRequest
	asking        mqRequest // for the consumers of the subscription
	kafka         kafkaTopicStats
	producers     []mqProducer
	subscriptions []mqSubscription
	chosen        string
	consumers     []mqConsumer

	partitions, writers, readers mqTable
}

func newMqClients(p *mqPage) *mqClients {
	return &mqClients{page: p, chosen: p.subscription, partitions: mqTable{name: "client partitions"}, writers: mqTable{name: "producers"}, readers: mqTable{name: "consumers"}}
}

func (c *mqClients) load() {
	p := c.page
	if p.topic == nil {
		return
	}
	ref, w := p.ref(p.topic), p.workspace
	c.request.turn++
	c.request.busy, c.request.failure = true, ""
	turn := c.request.turn
	parameters := map[string]any{"connectionId": p.at.ConnectionID, "topic": ref}
	w.background.run(func() func() {
		var stats mqTopicStats
		var producers []mqProducer
		var subscriptions []mqSubscription
		err := w.core.call("mq.topicStats", parameters, &stats)
		if err == nil {
			err = w.core.call("mq.producers", parameters, &producers)
		}
		if err == nil {
			err = w.core.call("mq.subscriptions", parameters, &subscriptions)
		}
		return func() {
			if c.request.turn != turn {
				return
			}
			if c.request.busy = false; err != nil {
				c.request.failure = err.Error()
				return
			}
			c.request.done = true
			c.kafka, c.producers, c.subscriptions = readKafkaStats(stats.Raw), producers, subscriptions
			slices.SortFunc(c.subscriptions, func(a, b mqSubscription) int { return compareLocale(a.Name, b.Name) })
			if !slices.ContainsFunc(c.subscriptions, func(s mqSubscription) bool { return s.Name == c.chosen }) {
				c.chosen = ""
				if len(c.subscriptions) > 0 {
					c.chosen = c.subscriptions[0].Name
				}
			}
			c.ask()
		}
	})
}

// ask reads the consumers of the chosen subscription.
func (c *mqClients) ask() {
	p := c.page
	c.consumers = nil
	if c.chosen == "" {
		return
	}
	mqRead(p, &c.asking, "mq.consumers", map[string]any{"topic": p.ref(p.topic), "sub": c.chosen}, func(consumers []mqConsumer) { c.consumers = consumers })
}

func (c *mqClients) declare() {
	p := c.page
	mqBar("Producers / Consumers", func() {
		ui.Spacer()
		if p.topic != nil {
			mqRefresh(&c.request, c.load)
		}
	})
	if p.topic == nil {
		mqNotice(tr("Select a topic first"))
		return
	}
	if failure := firstText(c.request.failure, c.asking.failure); failure != "" {
		mqFailure(failure)
		return
	}
	if !c.request.done {
		mqNotice(tr("Loading..."))
		return
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Pad(16).Gap(20).Children(func() {
			if len(c.kafka.Partitions) > 0 {
				mqHeading("Kafka partition status", trf("%d partitions", len(c.kafka.Partitions)), nil)
				declareKafkaPartitions(p.workspace, &c.partitions, c.kafka.Partitions, 40, true)
			}
			c.declareProducers()
			c.declareConsumers()
		})
	})
}

// mqHeading is the title of a part, with a word about it at the other end.
func mqHeading(title, about string, more func()) {
	ui.Key(title)
	ui.Row().FillWidth().MinHeight(28).MarginBottom(-10).Gap(10).Items(ui.Center).Children(func() {
		ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
		ui.Spacer()
		if about != "" {
			ui.Text(about).FontSize(13).Color(mutedInk)
		}
		if more != nil {
			more()
		}
	})
}

// rates are what a client moves. Kafka does not tell.
func (c *mqClients) rates(messages, size float64) (string, string) {
	if c.page.is(kafkaQueue) {
		return "-", "-"
	}
	return mqRate(messages), mqBytes(size) + "/s"
}

func (c *mqClients) declareProducers() {
	mqHeading("Active producers", strconv.Itoa(len(c.producers)), nil)
	if len(c.producers) == 0 {
		mqHint(tr("No active producers"))
		return
	}
	c.writers.columns = []mqColumn{{name: "Name", width: 200, least: 100, grows: 1}, {name: "ID", width: 90, least: 60}, {name: "Address", width: 180, least: 100, grows: 1}, {name: "Version", width: 110, least: 70}, {name: "Rate", width: 110, least: 70}, {name: "Throughput", width: 120, least: 70}}
	mqFramed(len(c.producers), 40, func() {
		c.writers.declare(c.page.workspace, tr("Active producers"), len(c.producers), 40, nil, func(i, column int) {
			p := &c.producers[i]
			rate, size := c.rates(p.RateIn, p.BytesIn)
			mqCellText([]string{orDash(p.Name), strconv.FormatInt(p.ID, 10), orDash(p.Address), orDash(p.Version), rate, size}[column])
		})
	})
}

func (c *mqClients) declareConsumers() {
	names := make([]string, len(c.subscriptions))
	for i := range c.subscriptions {
		names[i] = c.subscriptions[i].Name
	}
	mqHeading("Active consumers", strconv.Itoa(len(c.consumers)), func() {
		before := c.chosen
		box := ui.Select(&c.chosen, names, func(name string) string { return name }).Label(tr("Subscriptions")).MinWidth(180).Height(28).FontSize(12)
		enabled(box, len(names) > 0)
		if c.chosen != before {
			ui.After(c.ask)
		}
	})
	switch {
	case len(names) == 0:
		mqHint(tr("This topic has no subscriptions"))
		return
	case len(c.consumers) == 0 && c.asking.busy:
		mqHint(tr("Loading..."))
		return
	case len(c.consumers) == 0:
		mqHint(tr("No active consumers on this subscription"))
		return
	}
	c.readers.columns = []mqColumn{{name: "Name", width: 220, least: 100, grows: 1}, {name: "Address", width: 180, least: 100, grows: 1}, {name: "Version", width: 110, least: 70}, {name: "Rate", width: 110, least: 70}, {name: "Throughput", width: 120, least: 70}, {name: "Permits", width: 90, least: 60}}
	mqFramed(len(c.consumers), 40, func() {
		c.readers.declare(c.page.workspace, tr("Active consumers"), len(c.consumers), 40, nil, func(i, column int) {
			r := &c.consumers[i]
			rate, size := c.rates(r.RateOut, r.BytesOut)
			mqCellText([]string{orDash(r.Name), orDash(r.Address), orDash(r.Version), rate, size, strconv.FormatInt(r.Permits, 10)}[column])
		})
	})
}
