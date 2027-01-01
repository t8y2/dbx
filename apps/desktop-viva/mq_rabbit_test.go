package main

import (
	"reflect"
	"testing"
)

func TestFeaturesOfAQueue(t *testing.T) {
	yes := true
	topic := mqTopic{Persistent: true, AutoDelete: &yes, Arguments: map[string]any{"x-queue-type": "quorum", "x-message-ttl": 60000.0, "x-overflow": "reject", "x-new": []any{1.0}}}
	var labels []string
	for _, feature := range topic.features() {
		labels = append(labels, feature.label)
	}
	if want := []string{"D", "AD", "TTL", "2A"}; !reflect.DeepEqual(labels, want) {
		t.Errorf("features %q, want %q", labels, want)
	}
	if about := topic.features()[3].about; about != "x-new: [1] · x-overflow: reject" {
		t.Errorf("the others are told as %q", about)
	}
	if kind := topic.queueType(); kind != "quorum" {
		t.Errorf("type %q", kind)
	}
	if len((&mqTopic{}).features()) > 0 || (&mqTopic{}).queueType() != "" {
		t.Error("a queue nothing is known about is told to have something")
	}
}

func TestPagesEnd(t *testing.T) {
	pager := newMqPager()
	if pager.take(1, 100, 250, true); pager.pages() != 3 {
		t.Errorf("%d pages", pager.pages())
	}
	pager.page = 3
	if !pager.take(3, 100, 200, false) || pager.page != 2 {
		t.Errorf("after the last page is empty it stays on page %d", pager.page)
	}
	if pager.take(1, 100, 0, false) {
		t.Error("an empty list has a page before the first")
	}
	if _, searched := pager.asked("  ", "name", false)["search"]; searched {
		t.Error("blanks are searched for")
	}
}

func TestArgumentsOfABinding(t *testing.T) {
	if arguments, err := mqArguments(" "); arguments != nil || err != nil {
		t.Error("no arguments are needed")
	}
	for _, text := range []string{"[1]", "null", "{", "1"} {
		if _, err := mqArguments(text); err == nil {
			t.Errorf("%s is taken", text)
		}
	}
	if arguments, _ := mqArguments(`{"x-match": "all"}`); arguments["x-match"] != "all" {
		t.Errorf("arguments %v", arguments)
	}
}

func TestDefinitionOfAPolicyKeepsItsKinds(t *testing.T) {
	form := rabbitPolicyForm{policy: rabbitPolicy{Definition: map[string]any{"ha-sync-batch-size": 5.0, "max-age": "7D", "delivery-limit": 20.0}}}
	form.entries = []*rabbitEntry{{name: "ha-sync-batch-size", value: "5"}, {name: " max-length ", value: "10"}, {name: "max-age", value: "9"}, {name: "delivery-limit", value: "30"}, {value: "lost"}}
	want := map[string]any{"ha-sync-batch-size": 5.0, "max-length": 10.0, "max-age": "9", "delivery-limit": 30.0}
	if got := form.definition(); !reflect.DeepEqual(got, want) {
		t.Errorf("definition %#v, want %#v", got, want)
	}
}

func TestChangesNeverGoToAllHosts(t *testing.T) {
	stored := connection{ID: "q", DatabaseType: "mq", DriverProfile: "rabbitmq", Mq: `{"system": "rabbitmq", "virtualHost": "sales"}`}
	w := &workspace{}
	w.connections = []connection{stored}
	page := newMqPage(w, target{ConnectionID: "q"}, mqState{})
	if page.namespace != "sales" {
		t.Fatalf("the page starts in %q", page.namespace)
	}
	page.namespace = rabbitAllHosts
	if ref := page.ref(&mqTopic{Short: "a", Namespace: "orders"}); ref.Namespace != "orders" {
		t.Errorf("a queue of orders is changed in %q", ref.Namespace)
	}
	page.hosts = []string{"orders"}
	if host := page.hostToChange(); host != "orders" {
		t.Errorf("a form starts with %q", host)
	}
	sender := newMqSender(page)
	sender.topic, sender.exchange, sender.routing = "b", "events", "k"
	request := map[string]any{}
	if host, _ := sender.forRabbit(request); host != "" || request["namespace"] != nil || request["routingKey"] != "k" {
		t.Errorf("the message goes to %q with %v", host, request)
	}
	sender.topics = []mqTopic{{Short: "b", Namespace: "orders"}}
	if host, _ := sender.forRabbit(request); host != "orders" {
		t.Errorf("the message for a queue of orders goes to %q", host)
	}
}
