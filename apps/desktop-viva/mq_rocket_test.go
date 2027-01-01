package main

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestReadTraces(t *testing.T) {
	line := func(parts ...string) string { return strings.Join(parts, rocketFieldEnd) }
	pub := line("Pub", "1700000000000", "region", "maker", "orders", "ID1", "TagA", "key-1 key-2", "10.0.0.1:10911", "12", "3", "Normal_Msg", "OFF1", "true", "10.0.0.9")
	before := line("SubBefore", "1700000000001", "null", "billing", "R1", "ID1", "0", "key-1")
	after := line("SubAfter", "R1", "ID1", "5", "false", "", "0", "1700000000009", "billing")
	steps := rocketSteps(pub + rocketRecordEnd + before + rocketRecordEnd + after + rocketRecordEnd + "nonsense")
	if len(steps) != 4 {
		t.Fatalf("%d steps", len(steps))
	}
	field := func(step rocketStep, name string) string {
		for i := 0; i < len(step.fields); i += 2 {
			if step.fields[i] == name {
				return step.fields[i+1]
			}
		}
		return "none"
	}
	if s := steps[0]; s.kind != "Pub" || s.at != 1700000000000 || s.success == nil || !*s.success || field(s, "Cost") != "3 ms" || field(s, "Client host") != "10.0.0.9" {
		t.Errorf("pub %+v", s)
	}
	if s := steps[1]; s.kind != "SubBefore" || s.success != nil || field(s, "Region") != "none" || field(s, "Retry") != "0" || field(s, "Client host") != "none" {
		t.Errorf("before %+v", s)
	}
	if s := steps[2]; s.kind != "SubAfter" || s.at != 1700000000009 || s.success == nil || *s.success || field(s, "Group") != "billing" || field(s, "Keys") != "" {
		t.Errorf("after %+v", s)
	}
	if s := steps[3]; s.kind != "" || s.raw != "nonsense" {
		t.Errorf("nonsense %+v", s)
	}
	if steps := rocketSteps(strings.Replace(before, rocketFieldEnd, "@", 1)); len(steps) != 1 || steps[0].kind != "SubBefore" {
		t.Errorf("the other way to write a kind: %+v", steps)
	}
	if steps := rocketSteps(line("Pub", "1", "2")); steps[0].kind != "" {
		t.Error("a record that is cut off is read")
	}
}

func TestMessagesOfEveryAgent(t *testing.T) {
	var answer rocketAnswer
	if err := json.Unmarshal([]byte(`{"messages": [{"msgId": "A", "queueId": 2, "queueOffset": "7", "keys": "k", "tags": "t", "storeTimestamp": 1700000000000, "payloadBase64": "aGk=", "headers": {"n": 1}}]}`), &answer); err != nil {
		t.Fatal(err)
	}
	m := answer.all()[0]
	if m.ID != "A" || *m.Queue != 2 || *m.Offset != 7 || m.Key != "k" || m.Tag != "t" || m.Stored != 1700000000000 || m.payload() != "hi" || m.Headers["n"] != "1" {
		t.Errorf("message %+v", m)
	}
	if err := json.Unmarshal([]byte(`{"message": {"messageId": "B"}}`), &answer); err != nil || answer.all()[0].ID != "B" {
		t.Errorf("one message: %v %+v", err, answer)
	}
	if bytes := (rocketMessage{Base64: "/w=="}); bytes.payload() != "/w==" {
		t.Error("bytes are shown as text")
	}
}

func TestKindsOfTopicsAndGroups(t *testing.T) {
	for want, topic := range map[string]mqTopic{"FIFO": {MessageType: "order"}, "SYSTEM": {Internal: true}, "UNSPECIFIED": {MessageType: "odd"}, "DLQ": {MessageType: "DLQ", Internal: true}} {
		if kind := topic.rocketKind(); kind != want || topic.rocketOwn() != (want == "FIFO" || want == "UNSPECIFIED") {
			t.Errorf("%+v is %s", topic, kind)
		}
	}
	for want, group := range map[string]mqSubscription{"FIFO": {Type: "Orderly"}, "SYSTEM": {GroupType: "system", Type: "x"}, "NORMAL": {Type: "push"}} {
		if kind := group.rocketKind(); kind != want {
			t.Errorf("%+v is %s", group, kind)
		}
	}
	groups := []mqSubscription{{Name: "a"}, {Name: "c", Topics: []string{"orders"}}, {Name: "b"}}
	sortRocketGroups(groups, "orders")
	if groups[0].Name != "c" || groups[1].Name != "a" {
		t.Errorf("groups %+v", groups)
	}
	if topics := rocketTraceTopics([]mqTopic{{Short: "my-trace"}, {Short: "orders"}, {Short: rocketTraces}}); !reflect.DeepEqual(topics, []string{rocketTraces, "my-trace"}) {
		t.Errorf("traces in %q", topics)
	}
	if value := rocketSetting(json.RawMessage(`{"value": "4"}`)) + rocketSetting(json.RawMessage(`8`)) + rocketSetting(nil); value != "48" {
		t.Errorf("settings %q", value)
	}
}

func TestQuestionsAboutMessages(t *testing.T) {
	stored := connection{ID: "q", DatabaseType: "mq", DriverProfile: "rocketmq", Mq: `{"system": "rocketmq"}`}
	w := &workspace{}
	w.connections = []connection{stored}
	m := newRocketMessages(newMqPage(w, target{ConnectionID: "q"}, mqState{}), false)
	m.topic, m.most = "orders", "900"
	method, fields, err := m.question()
	if method != "mq.messagesByTopic" || err != nil || fields["maxNum"] != 200 || fields["end"].(int64)-fields["begin"].(int64) < 23*3600_000 {
		t.Errorf("by topic: %s %v %v", method, fields, err)
	}
	m.until = m.since
	if _, _, err := m.question(); err == nil {
		t.Error("an empty span of time is asked about")
	}
	for by, want := range map[string]string{"key": "mq.messagesByKey", "msgId": "mq.viewMessage"} {
		m.by, m.key, m.id = by, "", ""
		if _, _, err := m.question(); err == nil {
			t.Errorf("nothing is asked about by %s", by)
		}
		m.key, m.id = "x", "x"
		if method, _, _ := m.question(); method != want {
			t.Errorf("by %s: %s", by, method)
		}
	}
	m.topic, m.group = "%DLQ%billing", "g"
	if method, fields, _ := m.question(); method != "mq.peek" || fields["sub"] != "g" {
		t.Errorf("dead letters: %s %v", method, fields)
	}
	m.deadByKey = true
	if method, _, _ := m.question(); method != "mq.messagesByKey" {
		t.Errorf("dead letters by key: %s", method)
	}
}
