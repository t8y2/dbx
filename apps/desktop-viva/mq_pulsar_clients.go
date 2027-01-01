package main

import (
	"maps"
	"slices"
	"strconv"

	"github.com/vivaui/viva/ui"
)

// What the page about the clients of a topic shows of Pulsar, whose numbers have the
// clients of every partition.

// takePulsar reads the clients out of the numbers of a topic. What is not in them, the
// server is asked for.
func (c *mqClients) takePulsar(stats pulsarStats, producers []mqProducer, subscriptions []mqSubscription) {
	c.parts = stats.parts()
	c.producers = slices.Clone(stats.Producers)
	groups := map[string]mqSubscription{}
	add := func(all map[string]pulsarGroup) {
		for name, group := range all {
			one := groups[name]
			one.Name, one.Type = name, firstText(one.Type, group.Type)
			one.Consumers = append(one.Consumers, group.Consumers...)
			groups[name] = one
		}
	}
	add(stats.Subscriptions)
	for i := range c.parts {
		c.producers = append(c.producers, c.parts[i].Producers...)
		add(c.parts[i].Subscriptions)
	}
	if len(c.producers) == 0 {
		c.producers = producers
	}
	for _, name := range slices.Sorted(maps.Keys(groups)) {
		c.subscriptions = append(c.subscriptions, groups[name])
	}
	if len(c.subscriptions) == 0 {
		c.subscriptions = subscriptions
	}
}

// pickPart goes to a partition that has someone in the chosen subscription.
func (c *mqClients) pickPart() {
	best, rank := "", -1
	for i := range c.parts {
		part := &c.parts[i]
		group, has := part.Subscriptions[c.chosen]
		value := 0
		switch {
		case has && part.name == c.part:
			return
		case has && len(group.Consumers) > 0:
			value = 3
		case has:
			value = 2
		case part.name == c.part:
			value = 1
		}
		if value > rank {
			best, rank = part.name, value
		}
	}
	c.part = best
}

func (c *mqClients) chosenPart() *pulsarPart {
	for i := range c.parts {
		if c.parts[i].name == c.part {
			return &c.parts[i]
		}
	}
	return nil
}

// shown are the clients of the chosen partition, or of the whole topic.
func (c *mqClients) shown() (producers []mqProducer, consumers []mqConsumer) {
	if part := c.chosenPart(); part != nil {
		return part.Producers, part.Subscriptions[c.chosen].Consumers
	}
	return c.producers, c.consumers
}

func (c *mqClients) declareParts() {
	p := c.page
	mqHeading("Partition clients", trf("%d partitions", len(c.parts)), nil)
	c.partTable.columns = []mqColumn{{name: "Partition", width: 220, least: 90, grows: 1}, {name: "Inbound rate", width: 120, least: 70}, {name: "Outbound rate", width: 120, least: 70}, {name: "Producers", width: 100, least: 60}, {name: "Subscriptions", width: 110, least: 60}, {name: "Consumers", width: 100, least: 60}}
	mqFramed(len(c.parts), 40, func() {
		c.partTable.declare(p.workspace, tr("Partition clients"), len(c.parts), 40, func(i int, row ui.ListRow) {
			name := c.parts[i].name
			row.Element.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
			if name == c.part {
				row.Element.Background(primaryInk.WithAlpha(0.08))
			}
			if row.Element.Clicked() {
				ui.After(func() {
					c.part = name
					c.pickSubscription()
				})
			}
		}, func(i, column int) {
			part := &c.parts[i]
			consumers := 0
			for _, group := range part.Subscriptions {
				consumers += len(group.Consumers)
			}
			mqCellText([]string{part.short, mqRate(part.RateIn), mqRate(part.RateOut), strconv.Itoa(len(part.Producers)), strconv.Itoa(len(part.Subscriptions)), strconv.Itoa(consumers)}[column])
		})
	})
}

// pickSubscription goes to a subscription the chosen partition has, one with consumers if
// there is any.
func (c *mqClients) pickSubscription() {
	part := c.chosenPart()
	if part == nil {
		return
	}
	if _, has := part.Subscriptions[c.chosen]; has {
		return
	}
	first := ""
	for _, name := range slices.Sorted(maps.Keys(part.Subscriptions)) {
		if first = firstText(first, name); len(part.Subscriptions[name].Consumers) > 0 {
			c.chosen = name
			return
		}
	}
	c.chosen = firstText(first, c.chosen)
}
