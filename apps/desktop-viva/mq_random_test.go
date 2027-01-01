package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"runtime/debug"
	"testing"
)

// Presses at random what the page of a message queue has. Its server does not answer, so
// that every request also fails.
func TestRandomPressesOnAQueuePage(t *testing.T) {
	library := os.Getenv("DBX_VIVA_LIBRARY")
	if library == "" {
		t.Skip("DBX_VIVA_LIBRARY names no library")
	}
	defer applyTheme(false)
	defer func(p preferences) { prefs = p }(prefs)
	for seed := range uint64(60) {
		for _, system := range []string{kafkaQueue, rabbitQueue, rocketQueue} {
			if !pressQueueAtRandom(t, library, system, seed) {
				return
			}
		}
	}
}

func pressQueueAtRandom(t *testing.T, library, system string, seed uint64) (alive bool) {
	random := rand.New(rand.NewPCG(seed, 11))
	if seed%4 == 1 {
		defer func() { _ = speak("en") }()
		if err := speak("zh-CN"); err != nil {
			t.Fatal(err)
		}
	}
	var path []string
	defer func() {
		if failure := recover(); failure != nil {
			t.Errorf("%s, seed %d: %v after %q\n%s", system, seed, failure, path[max(0, len(path)-8):], debug.Stack())
		}
	}()
	state := t.TempDir()
	given := json.RawMessage(fmt.Sprintf(`{"id": "q", "name": "Queue", "db_type": "mq", "driver_profile": %[1]q, "host": "127.0.0.1", "port": 1, "username": "", "password": "",
		"external_config": {"systemKind": %[1]q, "adminUrl": "", "extra": {"bootstrapServers": "127.0.0.1:1", "addresses": "127.0.0.1:1", "namesrvAddr": "127.0.0.1:1"}}}`, system))
	core, err := openCore(library, sessionOptions{StateDir: state, Connections: []json.RawMessage{given}})
	if err != nil {
		t.Fatal(err)
	}
	defer core.close()
	w := &workspace{core: core}
	defer w.background.pending.Wait()
	stored := connection{ID: "q", Name: "Queue", DatabaseType: "mq", DriverProfile: system}
	stored.Mq, stored.Production = fmt.Sprintf(`{"system": %q}`, system), seed%7 == 6
	if err := w.restore(state, []connection{stored}); err != nil {
		t.Fatal(err)
	}
	page := w.openMq(target{ConnectionID: "q"}, "")
	page.topic = &mqTopic{Name: "orders", Short: "orders", Partitioned: true, Partitions: 3, Persistent: true}
	page.side = page.sides()[int(seed)%len(page.sides())]
	pressPageAtRandom(t, w, random, &path, func() { fillQueue(page) })
	t.Logf("%s %d: %q", system, seed, path)
	return true
}

// fillQueue gives a page what no server sent, in place of its error.
func fillQueue(p *mqPage) {
	answered := func(request *mqRequest) bool {
		if request.busy || request.done {
			return false
		}
		request.failure, request.done = "", true
		return true
	}
	one, many, text := int64(1), int64(123456), `{"a": [1, 2]}`
	stats := readKafkaStats(json.RawMessage(`{"partitionStats": [{"partition": 1, "beginOffset": 0, "endOffset": 9, "messageCount": 9, "leader": 1, "replicas": [1, 2], "isr": [1]}, {"partition": 0}]}`))
	browse := func(b *mqBrowser) {
		if b.request.busy || len(b.found.Messages) > 0 || b.topic == nil {
			return
		}
		b.request.failure, b.problem = "", ""
		for i := range 4 {
			b.found.Messages = append(b.found.Messages, mqMessage{ID: fmt.Sprint(i), Key: "k", Published: "1700000000000", Base64: base64.StdEncoding.EncodeToString([]byte(text)), Text: &text,
				Properties: map[string]string{"partition": "0"}, Headers: map[string]string{"h": "v"}})
		}
		b.arrange()
	}
	if answered(&p.hosting) {
		p.hosts = []string{"/", "orders"}
	}
	rate, yes := 1.5, true
	queue := int64(2)
	rocketOne := rocketMessage{Topic: "orders", ID: "A1", Queue: &queue, Key: "k", Tag: "t", Stored: 1700000000000, Text: text, Headers: map[string]string{"KEYS": "k"}}
	switch panel := p.panel.(type) {
	case *rocketGroups:
		if answered(&panel.request) {
			online := 1
			panel.all = []mqSubscription{{Name: "billing", Topics: []string{"orders"}, Online: &online}, {Name: "fifo", GroupType: "FIFO", Model: "BROADCASTING"}, {Name: "own", GroupType: "SYSTEM"}}
			panel.arrange()
		}
		answered(&panel.richer)
		if d := &panel.detail; d.open && answered(&d.request) {
			d.members = []mqConsumer{{Name: "c", Address: "h"}}
			d.taken = []*rocketTaken{{topic: "orders", table: mqTable{name: "rocket progress"}}, {topic: "other", failure: "no", table: mqTable{name: "rocket progress"}}}
			_ = json.Unmarshal([]byte(`{"msgBacklog": 3, "partitions": [{"partition": 1, "endOffset": 9, "currentOffset": 6, "lag": 3}]}`), &d.taken[0].progress)
		}
		answered(&panel.config.loading)
	case *rocketMessages:
		if answered(&panel.loading) {
			panel.topics = []mqTopic{{Name: "orders", Short: "orders", MessageType: "NORMAL"}, {Name: "%DLQ%a", Short: "%DLQ%a", MessageType: "DLQ"}}
			panel.names, panel.traces = topicNames(panel.topics), rocketTraceTopics(panel.topics)
		}
		if answered(&panel.request) {
			panel.found = []rocketMessage{rocketOne, {}}
		}
		answered(&panel.detail.request)
		if d := &panel.trace; d.open && answered(&d.request) {
			d.steps = append(rocketSteps("nonsense"), rocketStep{kind: "Pub", at: 1700000000000, success: &yes, fields: []string{"Topic", "orders"}, raw: "Pub", headers: rocketOne.Headers})
		}
	case *rocketProducers:
		if answered(&panel.loading) {
			panel.topics = []mqTopic{{Name: "orders", Short: "orders", MessageType: "NORMAL"}}
			panel.names = topicNames(panel.topics)
		}
		if answered(&panel.clients.request) {
			panel.clients.producers = []mqProducer{{Name: "p"}}
		}
	case *mqNamespaces:
		if answered(&panel.request) {
			panel.all = []mqNamespace{{Name: "/"}, {Name: "orders"}}
		}
	case *rabbitClients:
		if answered(&panel.request) {
			panel.all = []rabbitConnection{{Name: "a", State: "running", Since: &many, RateIn: &rate}, {Name: "b", Namespace: "orders", Host: "h"}}
			panel.arrange()
		}
		if answered(&panel.asking) {
			panel.channels = []rabbitChannel{{Name: "1", Prefetch: &one}}
		}
	case *rabbitMonitor:
		if answered(&panel.request) {
			panel.nodes = []rabbitNode{{Name: "n", Running: true, Memory: &rate, Limit: &rate, Uptime: &many}, {Name: "m"}}
		}
	case *rabbitUsers:
		if answered(&panel.request) {
			panel.all = []rabbitUser{{Name: "admin", Tags: []string{"administrator"}}, {Name: "guest"}}
			panel.arrange()
		}
		if answered(&panel.asking) {
			panel.grants = []rabbitGrant{{User: "admin", Host: "/"}, {User: "guest", Host: "orders", Read: ".*"}}
			panel.arrange()
		}
	case *rabbitPolicies:
		if answered(&panel.request) {
			panel.all = []rabbitPolicy{{Name: "p", Host: "/", Definition: map[string]any{"max-length": 5.0}}}
		}
	case *mqMessagePage:
		if answered(&panel.request) {
			panel.sender.topics = []mqTopic{{Short: "orders"}, {Short: "other", Namespace: "orders"}}
		}
		browse(panel.browser)
	case *mqTopics:
		if answered(&panel.brokers) {
			panel.cluster = mqCluster{Brokers: []mqServer{{Name: "broker-a", Role: "MASTER"}, {Name: "broker-b", Role: "SLAVE"}}}
		}
		if d := &panel.rocket; d.open && answered(&d.request) {
			d.parts, d.groups, d.group = stats.Partitions, []mqSubscription{{Name: "billing", Type: "push"}}, "billing"
			_ = json.Unmarshal([]byte(`{"queueDatas": [{"brokerName": "a"}], "brokerDatas": [{"brokerName": "a", "brokerAddrs": {"0": "h"}}]}`), &d.route)
		}
		if x := panel.exchanges; x != nil {
			if answered(&x.request) {
				x.all, x.pager.total, x.pager.more = []mqExchange{{Type: "direct"}, {Name: "events", Type: "topic", Namespace: "orders"}}, 400, true
			}
			if answered(&x.binding) {
				x.bound = []mqBinding{{Source: "events", Destination: "orders", Kind: "queue", Arguments: map[string]any{"x": 1.0}}}
			}
		}
		if answered(&panel.request) {
			for i := range 8 {
				panel.all = append(panel.all, mqTopic{Name: fmt.Sprint("topic ", i), Short: fmt.Sprint("topic ", i), Partitioned: i%3 > 0, Partitions: i, Persistent: i > 1, Internal: i == 5})
			}
			if p.is(rocketQueue) {
				for i, kind := range []string{"NORMAL", "FIFO", "DLQ", "SYSTEM"} {
					panel.all[i].MessageType = kind
				}
			}
			if p.is(rabbitQueue) {
				panel.pager.total, panel.pager.more = 400, true
				panel.all[0].Arguments, panel.all[0].Exclusive, panel.all[1].PublishRate = map[string]any{"x-expires": 5.0, "x-other": true}, &yes, &rate
			}
			panel.started, panel.stale = true, true
			panel.counts = map[string]*int64{"topic 0": &many, "topic 1": nil}
		}
	case *mqSubscriptions:
		if answered(&panel.request) {
			panel.all = []mqSubscription{{Name: "billing", Type: "consumer-group", Backlog: 5000}, {Name: "audit", NoBacklog: true}}
		}
		if panel.peek.open && !panel.peek.request.busy && len(panel.peek.found.Messages) == 0 {
			panel.peek.request.failure = ""
			panel.peek.found = mqMessages{Incomplete: true, Messages: []mqMessage{{ID: "1", Base64: "AAE=", Headers: map[string]string{"a": "b"}}}}
		}
	case *kafkaGroups:
		if answered(&panel.request) {
			panel.all = []kafkaGroup{{ID: "a", State: "STABLE", Topics: []string{"orders"}, Lag: &many, KnowsLag: true, Partitions: []kafkaGroupLag{{Topic: "orders", Lag: &one}}}, {ID: "b", Error: "no"}}
			panel.arrange()
		}
	case *mqMonitor:
		if answered(&panel.request) {
			panel.kafka = stats
		}
		browse(panel.browser)
	case *mqClients:
		if answered(&panel.request) {
			panel.kafka, panel.producers = stats, []mqProducer{{Name: "p"}}
			panel.subscriptions, panel.chosen, panel.consumers = []mqSubscription{{Name: "a"}, {Name: "b"}}, "a", []mqConsumer{{Name: "c"}}
		}
	case *kafkaMessages:
		if answered(&panel.request) {
			panel.topics = []mqTopic{{Name: "orders", Short: "orders"}, {Name: "other", Short: "other"}}
			panel.names = []string{"orders", "other"}
			panel.note()
		}
		if answered(&panel.asking) {
			panel.kafka = stats
		}
		browse(panel.browser)
	case *mqBrokers:
		if answered(&panel.request) {
			id := 1
			panel.cluster = mqCluster{ID: "c", Count: 1, Controller: &id, ControllerHost: "h", Brokers: []mqServer{{ID: 1, Host: "h"}, {ID: 2}}}
		}
		if panel.config.open && !panel.config.request.busy && panel.config.all == nil {
			panel.config.request.failure, panel.config.known = "", true
			panel.config.all = map[string]kafkaSetting{"a.b": {Value: &text}, "secret": {Sensitive: true}}
			panel.config.arrange()
		}
	case *mqPolicies:
		if answered(&panel.request) {
			panel.policies, panel.readable = json.RawMessage(`{"configs": {"retention.ms": {"value": "90000"}}}`), true
			panel.stored, _, _ = readRetention(panel.policies)
		}
	case *mqPermissions:
		if answered(&panel.request) {
			panel.all, panel.roles = map[string][]string{"User:a": {"produce"}}, []string{"User:a"}
		}
	}
}
