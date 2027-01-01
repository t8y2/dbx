package main

import (
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
)

func TestMqttFormats(t *testing.T) {
	for _, c := range []struct{ format, typed, bytes, shown string }{
		{mqttPlain, "21.5 °C", "32312e3520c2b043", "21.5 °C"},
		{mqttJSON, `{"b": 1, "a": [1.50, 12345678901234567890]}`, hex.EncodeToString([]byte(`{"b":1,"a":[1.50,12345678901234567890]}`)), "{\n  \"b\": 1,\n  \"a\": [\n    1.50,\n    12345678901234567890\n  ]\n}"},
		{mqttBase64, " aGk ", "6869", "aGk="},
		{mqttHex, "48 65 6C6c 6F", "48656c6c6f", "48 65 6c 6c 6f"},
		// The bytes are those of RFC 8949, appendix A, and of the specification of MessagePack.
		{mqttCBOR, `{"a": 1, "b": [2, 3]}`, "a26161016162820203", "{\n  \"a\": 1,\n  \"b\": [\n    2,\n    3\n  ]\n}"},
		{mqttCBOR, `[0, 23, 24, 1000, 1000000, 1000000000000, -1, -1000, 1.1, 1.0, true, null]`, "8c001718181903e81a000f42401b000000e8d4a51000203903e7fb3ff199999999999a01f5f6", ""},
		{mqttCBOR, `18446744073709551615`, "1bffffffffffffffff", "\"18446744073709551615\""[1:21]},
		{mqttMsgpack, `{"compact": true, "schema": 0}`, "82a7636f6d70616374c3a6736368656d6100", "{\n  \"compact\": true,\n  \"schema\": 0\n}"},
		{mqttMsgpack, `[127, 128, 256, 65536, 4294967296, -1, -32, -33, -129, -32769, -2147483649, 1.5]`, "9c7fcc80cd0100ce00010000cf0000000100000000ffe0d0dfd1ff7fd2ffff7fffd3ffffffff7fffffffcb3ff8000000000000", ""},
	} {
		payload, err := encodeMqtt(c.typed, c.format)
		if err != nil {
			t.Errorf("%s %s: %v", c.format, c.typed, err)
			continue
		}
		data, _ := base64.StdEncoding.DecodeString(payload)
		if got := hex.EncodeToString(data); got != c.bytes {
			t.Errorf("%s %s is %s, want %s", c.format, c.typed, got, c.bytes)
		}
		if got := decodeMqtt(payload, c.format); c.shown != "" && got != c.shown {
			t.Errorf("%s %s is shown as %q, want %q", c.format, c.typed, got, c.shown)
		}
	}
	for _, c := range [][2]string{{mqttHex, "4"}, {mqttHex, "zz"}, {mqttJSON, "{"}, {mqttCBOR, "1 2"}, {mqttBase64, "a*"}} {
		if _, err := encodeMqtt(c[1], c[0]); err == nil || !strings.HasPrefix(err.Error(), mqttFormats.name(c[0])) {
			t.Errorf("%s takes %q: %v", c[0], c[1], err)
		}
	}
	if payload, err := encodeMqtt("", mqttJSON); payload != "" || err != nil {
		t.Errorf("an empty message is %q, %v", payload, err)
	}
}

func TestCBORFromOthers(t *testing.T) {
	for _, c := range []struct{ bytes, shown string }{
		{"9f018202039f0405ffff", "[\n  1,\n  [\n    2,\n    3\n  ],\n  [\n    4,\n    5\n  ]\n]"}, // without lengths
		{"bf61610161629f0203ffff", "{\n  \"a\": 1,\n  \"b\": [\n    2,\n    3\n  ]\n}"},
		{"7f657374726561646d696e67ff", "streaming"},
		{"f93c00", "1"}, {"f9c400", "-4"}, {"f90001", "5.960464477539063e-8"}, {"fa47c35000", "100000"}, {"f97e00", "null"},
		{"c11a514b67b0", "1363896240"}, // a time
		{"42fffe", "{\n  \"$bytes\": \"//4=\"\n}"},
		{"3bffffffffffffffff", "-18446744073709551616"},
		{"a1016161", "{\n  \"1\": \"a\"\n}"},
	} {
		data, _ := hex.DecodeString(c.bytes)
		if got := decodeMqtt(base64.StdEncoding.EncodeToString(data), mqttCBOR); got != c.shown {
			t.Errorf("%s is %q, want %q", c.bytes, got, c.shown)
		}
	}
	// Cut short, with more behind it, and with an end that is nowhere open.
	for _, bytes := range []string{"", "19", "a161", "0001", "ff", "81ff", "9fff00", "a1ff00", "bf01ff", "5bffffffffffffffff", "1f", "df", "7f01ff", strings.Repeat("81", 300)} {
		data, _ := hex.DecodeString(bytes)
		if value, ok := decodeCBOR(data); ok {
			t.Errorf("%s is %v", bytes, value)
		}
	}
}

func TestMqttFilters(t *testing.T) {
	for filter, valid := range map[string]bool{"a": true, "a/+/c": true, "#": true, "a/#": true, "+": true, "/": true, "": false, "a/#/b": false, "a#": false, "a+/b": false} {
		if validMqttFilter(filter) != valid {
			t.Errorf("%q: %v", filter, !valid)
		}
	}
}

func TestMqttTree(t *testing.T) {
	deep := strings.Repeat("x/", 20) + "end"
	tree := mqttTree([]string{"b", "a/2", "a/1", "/lead", deep}, map[string]int{"a/1": 3, deep: 1})
	if len(tree) != 4 || tree[0].path != "" || tree[0].children[0].path != "/lead" || tree[1].path != "a" || tree[1].topic {
		t.Fatalf("%+v", tree)
	}
	if one := tree[1].children[0]; one.path != "a/1" || one.count != 3 || !one.topic {
		t.Errorf("%+v", one)
	}
	levels, at := 1, tree[3]
	for len(at.children) > 0 {
		at, levels = at.children[0], levels+1
	}
	if levels != mqttMostLevels || at.path != deep || at.count != 1 {
		t.Errorf("%d levels, the last is %+v", levels, at)
	}
	level := mqttTree([]string{"Home/Hall/temp"}, nil)[0]
	level.children[0].children[0].saved = &mqttTopic{Alias: "Warmth"}
	if !level.has("hall") || !level.has("warm") || level.has("garden") {
		t.Error("the search finds the wrong ones")
	}
}

func TestMqttFields(t *testing.T) {
	fields := mqttFields(`{"t": 1.5, "on": true, "a/b": {"x~": [7, "8"]}}`)
	if len(fields) != 2 || fields[0] != (mqttField{"/t", 1.5}) || fields[1] != (mqttField{"/a~1b/x~0/0", 7}) {
		t.Errorf("%+v", fields)
	}
	if fields := mqttFields("42"); len(fields) != 1 || fields[0].path != "$" {
		t.Errorf("%+v", fields)
	}
	if n := len(mqttFields("[" + strings.Repeat("1,", 500) + "1]")); n != mqttMostFields {
		t.Errorf("%d fields", n)
	}
	if mqttFields("no") != nil || mqttFields(`"`+strings.Repeat("a", mqttMostMeasure)+`"`) != nil {
		t.Error("what is no JSON, or too much, has fields")
	}
}

// mqttTestMessages are some of each kind, the last one first.
func mqttTestMessages(count int) (messages []*mqttMessage) {
	for i := range count {
		text := fmt.Sprintf(`{"t": %d, "on": true}`, i)
		message := &mqttMessage{Topic: "home/" + []string{"hall", "door"}[i%2], Base64: base64.StdEncoding.EncodeToString([]byte(text)), Text: &text, At: int64(1700000000000 - i*1000), Retain: i == 3}
		switch i % 4 {
		case 1:
			message.Text, message.Base64 = nil, "oWFhAQ=="
		case 2:
			message.Direction = mqttSent
		case 3:
			long := strings.Repeat("line\n", 40)
			message.Text = &long
		}
		messages = append(messages, message)
	}
	return messages
}

func TestMqttMessagesStayWhatTheyWere(t *testing.T) {
	p := &mqttPage{mqttState: mqttState{Direction: mqttAll}}
	p.take(mqttTestMessages(4), true)
	if p.messages[0].folded || !p.messages[3].folded {
		t.Error("a long payload is not closed, or a short one is")
	}
	second := p.messages[1]
	second.folded = true
	twice := mqttTestMessages(4)
	p.take(append([]*mqttMessage{mqttTestMessages(1)[0]}, twice...), true)
	if len(p.messages) != 5 || p.messages[2] != second || p.messages[0].number == p.messages[1].number {
		t.Errorf("messages %v", p.messages)
	}
	if p.messages[1].number != 4 || p.messages[0].number != 5 {
		t.Errorf("of two that are the same the new one is %d and the old one %d", p.messages[0].number, p.messages[1].number)
	}
	if len(p.heard) != 2 {
		t.Errorf("topics %q", p.heard)
	}
}

func TestMqttMessagesThatMatch(t *testing.T) {
	p := &mqttPage{mqttState: mqttState{Direction: mqttAll}}
	p.take(mqttTestMessages(8), true)
	count := func(direction, search, topic string) int {
		p.Direction, p.Search, p.received.chosen = direction, search, topic
		return len(p.matching())
	}
	if all, sent, received, found, chosen := count(mqttAll, "", ""), count(mqttSent, "", ""), count(mqttReceived, "", ""), count(mqttAll, " LINE ", ""), count(mqttReceived, "", "home/hall"); all != 8 || sent != 2 || received != 6 || found != 2 || chosen != 2 {
		t.Errorf("%d, %d sent, %d received, %d found, %d of a topic", all, sent, received, found, chosen)
	}
	p.Direction, p.received.chosen = mqttAll, ""
	p.metrics.measure(p)
	if p.MetricTopic != "home/door" || len(p.metrics.paths) != 0 {
		t.Errorf("topic %q, paths %q", p.MetricTopic, p.metrics.paths)
	}
	p.MetricTopic = "home/hall"
	p.metrics.measure(p)
	if value, ok := p.metrics.samples[0].value("/t"); len(p.metrics.samples) != 2 || !ok || value != 0 {
		t.Errorf("samples %+v", p.metrics.samples)
	}
}

func TestMqttSubscriptionSteps(t *testing.T) {
	for _, c := range []struct {
		edited, topic string
		on, active    bool
		want          string
	}{
		{"", "a", true, false, "saveTopic subscribe"},
		{"", "a", false, false, "saveTopic"},
		{"a", "a", false, true, "saveTopic unsubscribe"},
		{"a", "b", true, true, "saveTopic subscribe unsubscribe deleteTopic"},
		{"a", "b", false, true, "saveTopic unsubscribe deleteTopic"},
		{"a", "b", false, false, "saveTopic deleteTopic"},
	} {
		form := mqttTopicForm{edited: c.edited, on: c.on}
		var made []string
		for _, step := range form.steps(c.topic, c.active) {
			made = append(made, strings.TrimPrefix(step.method, "mqtt."))
			if step.method == "mqtt.deleteTopic" && step.fields["topic"] != c.edited {
				t.Errorf("%+v deletes %v", c, step.fields)
			}
		}
		if got := strings.Join(made, " "); got != c.want {
			t.Errorf("%+v: %s", c, got)
		}
	}
}

func TestMqttTopicsSomethingWasSentTo(t *testing.T) {
	var all []mqttSentTopic
	for i := range mqttMostSent + 5 {
		all = mqttSentWith(all, mqttSentTopic{Topic: fmt.Sprint(i)})
	}
	all = mqttSentWith(all, mqttSentTopic{Topic: "10"})
	if len(all) != mqttMostSent || all[0].Topic != "5" || all[len(all)-1].Topic != "10" {
		t.Errorf("%d topics from %v to %v", len(all), all[0], all[len(all)-1])
	}
	if all = mqttSentWith(all, mqttSentTopic{Topic: "10", Retain: true}); all[len(all)-2].Topic != "10" {
		t.Error("one that is sent in another way took the place of the first")
	}
}
