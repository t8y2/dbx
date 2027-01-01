package main

import (
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"
)

// The forms about a subscription of Pulsar (SubscriptionsPanel.vue).

// mqSubscriptionForm makes a subscription.
type mqSubscriptionForm struct {
	mqDialog
	name, from string
}

func (f *mqSubscriptionForm) show() {
	f.name, f.from = "", "latest"
	f.mqDialog.show()
}

func (f *mqSubscriptionForm) submit(s *mqSubscriptions) {
	p, name := s.page, strings.TrimSpace(f.name)
	if name == "" {
		f.problem = tr("Subscription name is required")
		return
	}
	f.send(p, mqOperation("Create subscription", "topic", p.scopeName(), "subscription", name, "from", f.from), "mq.createSubscription",
		map[string]any{"topic": p.ref(p.topic), "sub": name, "pos": map[string]any{"kind": f.from}}, s.load)
}

func (f *mqSubscriptionForm) declare(s *mqSubscriptions) {
	if s.page.topic == nil {
		return
	}
	f.mqDialog.declare("new subscription", tr("Create Subscription"), "Create", func(agree func()) {
		mqFixed(tr("Topic"), s.page.topic.Short)
		mqField(tr("Subscription name*"), func() {
			if ui.TextField(&f.name, tr("Subscription name*"), tr("e.g. my-subscription")).FillWidth().AutoFocus().Submitted() {
				agree()
			}
		})
		mqField(tr("Start position"), func() {
			mqRadios(&f.from, words{{"earliest", "From earliest message (Earliest)"}, {"latest", "From latest message (Latest)"}})
		})
	}, func() { f.submit(s) })
}

// mqSkipForm passes over messages of a subscription.
type mqSkipForm struct {
	mqDialog
	name, mode, count string
}

func (f *mqSkipForm) show(name string) {
	f.name, f.mode, f.count = name, "count", "100"
	f.mqDialog.show()
}

func (f *mqSkipForm) submit(s *mqSubscriptions) {
	p := s.page
	count, told := map[string]any{"kind": "all"}, "all"
	if f.mode == "count" {
		n, err := strconv.ParseInt(strings.TrimSpace(f.count), 10, 64)
		if err != nil || n < 1 {
			f.problem = tr("Skip count") + ": ≥ 1"
			return
		}
		count, told = map[string]any{"kind": "count", "count": n}, strconv.FormatInt(n, 10)
	}
	f.send(p, mqOperation("Skip messages", "topic", p.scopeName(), "subscription", f.name, "messages", told), "mq.skipMessages",
		map[string]any{"topic": p.ref(p.topic), "sub": f.name, "count": count}, s.load)
}

func (f *mqSkipForm) declare(s *mqSubscriptions) {
	f.mqDialog.declare("skip", trf("Skip messages: %s", f.name), "Skip", func(agree func()) {
		mqField(tr("Skip mode"), func() {
			mqRadios(&f.mode, words{{"count", "Skip specified count"}, {"all", "Skip all backlog"}})
		})
		if f.mode == "count" {
			mqField(tr("Skip count"), func() {
				if ui.TextField(&f.count, tr("Skip count"), "100").FillWidth().Submitted() {
					agree()
				}
			})
		}
	}, func() { f.submit(s) })
}

// mqExpireForm gives up messages of a subscription that are too old.
type mqExpireForm struct {
	mqDialog
	name, seconds string
}

func (f *mqExpireForm) show(name string) {
	f.name, f.seconds = name, "3600"
	f.mqDialog.show()
}

func (f *mqExpireForm) submit(s *mqSubscriptions) {
	p := s.page
	seconds, err := strconv.ParseInt(strings.TrimSpace(f.seconds), 10, 64)
	if err != nil || seconds < 1 {
		f.problem = tr("Expire time (seconds)") + ": ≥ 1"
		return
	}
	f.send(p, mqOperation("Expire messages", "topic", p.scopeName(), "subscription", f.name, "older than", strconv.FormatInt(seconds, 10)+" s"), "mq.expireMessages",
		map[string]any{"topic": p.ref(p.topic), "sub": f.name, "expireSeconds": seconds}, s.load)
}

func (f *mqExpireForm) declare(s *mqSubscriptions) {
	f.mqDialog.declare("expire", trf("Expire messages: %s", f.name), "Expire", func(agree func()) {
		mqField(tr("Expire time (seconds)"), func() {
			if ui.TextField(&f.seconds, tr("Expire time (seconds)"), "3600").FillWidth().AutoFocus().Submitted() {
				agree()
			}
			mqHint(trf("Will delete all messages older than %s seconds", strings.TrimSpace(f.seconds)))
		})
	}, func() { f.submit(s) })
}
