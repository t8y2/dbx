package main

import (
	"github.com/vivaui/viva/ui"
)

// rocketProducers lists who writes to a topic, which has to be chosen first
// (ProducerConsumerPanel.vue).
type rocketProducers struct {
	page     *mqPage
	loading  mqRequest
	topics   []mqTopic
	names    []string
	topic    string
	followed string // the topic that was last asked about
	clients  *mqClients
}

func newRocketProducers(p *mqPage) *rocketProducers {
	r := &rocketProducers{page: p, clients: newMqClients(p)}
	if p.topic != nil {
		r.topic, r.followed = p.topic.Short, p.topic.Short
	}
	return r
}

func (r *rocketProducers) load() {
	p := r.page
	fields := map[string]any{"ns": p.where(), "opts": map[string]any{"includeNonPersistent": false}}
	mqRead(p, &r.loading, "mq.topics", fields, func(topics []mqTopic) {
		r.topics, r.names = nil, nil
		for _, topic := range topics {
			if topic.rocketOwn() {
				r.topics = append(r.topics, topic)
			}
		}
		r.names = topicNames(r.topics)
		r.find()
	})
}

// find asks who writes to the chosen topic.
func (r *rocketProducers) find() {
	p, c := r.page, r.clients
	c.producers = nil
	for i := range r.topics {
		if topic := r.topics[i]; topic.Short == r.topic {
			p.topic = &topic
			mqRead(p, &c.request, "mq.producers", map[string]any{"topic": p.ref(&topic)}, func(producers []mqProducer) { c.producers = producers })
		}
	}
}

func (r *rocketProducers) declare() {
	c := r.clients
	mqBar("Producers", func() {
		enabled(ui.Combobox(&r.topic, r.names, func(name string) string { return name }, tr("Topic")).Placeholder(tr("Select a topic")).Width(320).Height(32).FontSize(13), len(r.names) > 0)
		if r.topic != r.followed {
			r.followed = r.topic
			r.find()
			ui.Canvas().RequestFrame()
		}
		ui.Spacer()
		if r.topic != "" {
			mqRefresh(&c.request, r.find)
		}
	})
	switch failure := firstText(r.loading.failure, c.request.failure); {
	case failure != "":
		mqFailure(failure)
		return
	case r.topic == "":
		mqNotice(tr("Select a topic first"))
		return
	case !c.request.done:
		mqNotice(tr("Loading..."))
		return
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Pad(16).Gap(20).Children(c.declareProducers)
	})
}
