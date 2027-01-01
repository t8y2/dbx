package main

import (
	"encoding/json"
	"math"
	"reflect"
	"testing"
	"time"
)

const pulsarNumbers = `{"msgRateIn": 2, "partitions": {
	"persistent://t/n/a-partition-10": {"msgBacklog": 7},
	"persistent://t/n/a-partition-2": {"publishers": [{"producerName": "w", "msgRateIn": 1}], "subscriptions": {
		"billing": {"type": "Shared", "msgBacklog": 3, "lastAckedTimestamp": 900, "consumers": [{"consumerName": "c"}]}, "audit": {"msgBacklog": 2, "lastConsumedTimestamp": 400}}}},
	"subscriptions": {"billing": {"msgBacklog": 3, "lastAckedTimestamp": 0, "lastConsumedTimestamp": 600}, "late": {"lastAckedTimestamp": 5000}}}`

func TestNumbersOfPulsar(t *testing.T) {
	stats := readPulsarStats(json.RawMessage(pulsarNumbers))
	parts := stats.parts()
	if len(parts) != 2 || parts[0].short != "a-partition-2" || parts[1].waiting() != 7 || parts[0].waiting() != 5 {
		t.Fatalf("partitions %+v", parts)
	}
	if lag := stats.lag(1000); lag != 400 {
		t.Errorf("lag %d: a time in the future counts, or one that is not known", lag)
	}
	if lag := parts[0].lag(1000); lag != 600 {
		t.Errorf("lag of the partition %d", lag)
	}
}

func TestClientsOfPulsar(t *testing.T) {
	c := &mqClients{}
	c.takePulsar(readPulsarStats(json.RawMessage(pulsarNumbers)), []mqProducer{{Name: "asked"}}, nil)
	if len(c.producers) != 1 || c.producers[0].Name != "w" || len(c.subscriptions) != 3 {
		t.Fatalf("producers %+v, subscriptions %+v", c.producers, c.subscriptions)
	}
	c.chosen = "billing"
	c.pickPart()
	if part := c.chosenPart(); part == nil || part.short != "a-partition-2" {
		t.Fatalf("partition %q", c.part)
	}
	if _, consumers := c.shown(); len(consumers) != 1 {
		t.Errorf("consumers %+v", consumers)
	}
	c.chosen = "gone"
	c.pickSubscription()
	if c.chosen != "billing" {
		t.Errorf("the partition shows %q, which nobody reads", c.chosen)
	}
}

func TestSamplesOfPulsar(t *testing.T) {
	m := &mqMonitor{}
	for range mostSamples + 5 {
		m.take(mqTopicStats{NoRates: true, BacklogSize: mqHighBacklog, Raw: json.RawMessage(pulsarNumbers)}, 4, time.UnixMilli(1000))
	}
	if n := len(m.pulsar.samples); n != mostSamples || !math.IsNaN(m.pulsar.samples[0].in) {
		t.Errorf("%d samples, %+v", n, m.pulsar.samples[0])
	}
	if m.pulsar.chosen != m.pulsar.parts[0].name {
		t.Errorf("partition %q", m.pulsar.chosen)
	}
	if signs := m.health(); signs[0].text != "-" || signs[1].text != "High" || signs[2].text != "None" {
		t.Errorf("signs %+v", signs)
	}
}

func TestPoliciesOfPulsar(t *testing.T) {
	all := mqAbilities{RateLimits: true, BacklogQuota: true, Retention: true}
	read := func(text string) map[string]string {
		fields := map[string]string{}
		for _, rule := range pulsarRules(&all, json.RawMessage(text)) {
			for _, limit := range rule.limits {
				fields[rule.title+"/"+limit.name] = limit.text
			}
			if rule.policy != "" {
				fields["policy"], fields["kind"] = rule.policy, rule.kind
			}
		}
		return fields
	}
	usual := read(`null`)
	if usual["Backlog quota/limitSize"] != "-1" || usual["Dispatch rate limit/ratePeriodInSecond"] != "1" || usual["policy"] != "producer_request_hold" || usual["kind"] != "destination_storage" {
		t.Errorf("without any: %v", usual)
	}
	some := read(`{"topicPolicies": {"publishRate": {"publishThrottlingRateInMsg": 5}}, "namespacePolicies": {"publishMaxMessageRate": {"publishThrottlingRateInMsg": 9},
		"backlog_quota_map": {"message_age": {"limit": 10, "policy": "producer_exception"}}, "retention_policies": {"retentionTimeInMinutes": "60", "retentionSizeInMB": 7}}}`)
	want := map[string]string{"Publish rate limit/publishThrottlingRateInMsg": "5", "Publish rate limit/publishThrottlingRateInByte": "0", "Backlog quota/limitSize": "10", "policy": "producer_exception", "kind": "message_age",
		"Message retention/retentionTimeInMinutes": "60", "Message retention/retentionSizeInMb": "7"}
	for name, text := range want {
		if some[name] != text {
			t.Errorf("%s is %q, want %q", name, some[name], text)
		}
	}
	// A namespace has its rates by cluster; of two it is unknown which one is meant.
	some = read(`{"clusterSubscribeRate": {"standalone": {"subscribeThrottlingRatePerConsumer": 7, "ratePeriodInSecond": 30}},
		"topicDispatchRate": {"a": {"dispatchThrottlingRateInMsg": 1}, "b": {"dispatchThrottlingRateInMsg": 2}}}`)
	if some["Subscribe rate limit/subscribeThrottlingRatePerConsumer"] != "7" || some["Subscribe rate limit/ratePeriodInSecond"] != "30" || some["Dispatch rate limit/dispatchThrottlingRateInMsg"] != "0" {
		t.Errorf("by cluster: %v", some)
	}
	for _, rule := range pulsarRules(&all, nil) {
		if _, _, problem := rule.values(); problem != "" {
			t.Errorf("%s: %s", rule.title, problem)
		}
		rule.limits[len(rule.limits)-1].text = "x"
		if _, _, problem := rule.values(); problem == "" {
			t.Errorf("%s takes x", rule.title)
		}
	}
}

func TestRawRequests(t *testing.T) {
	if query := mqRawQuery("a=1\n\n b \nc = d=e"); !reflect.DeepEqual(query, map[string]string{"a": "1", "b": "", "c": "d=e"}) {
		t.Errorf("query %v", query)
	}
	w := &workspace{}
	w.connections = []connection{{ID: "q", DatabaseType: "mq", DriverProfile: "pulsar"}}
	page := newMqPage(w, target{ConnectionID: "q"}, mqState{Tenant: "a b", Namespace: "n/1", Topic: &mqTopic{Short: "t%", Persistent: false}})
	examples := newMqRaw(page).examples()
	if path := examples[5].path; path != "/admin/v2/non-persistent/a%20b/n%2F1/t%25/internalStats" {
		t.Errorf("path %s", path)
	}
	page.topic, page.namespace = nil, ""
	if examples = newMqRaw(page).examples(); examples[3].path != "" || examples[4].path != "" || examples[2].path == "" {
		t.Errorf("examples without a namespace %+v", examples)
	}
}
