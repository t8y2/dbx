package main

import (
	"encoding/json"
	"math"
	"reflect"
	"testing"
)

func TestDecodeThrift(t *testing.T) {
	record := "\x08\x00\x01\x00\x00\x00\x2a" + "\x0b\x00\x02\x00\x00\x00\x02hi" + "\x0a\x00\x03\x7f\xff\xff\xff\xff\xff\xff\xff" +
		"\x0f\x00\x04\x02\x00\x00\x00\x02\x01\x00" + "\x0d\x00\x05\x0b\x08\x00\x00\x00\x01\x00\x00\x00\x01k\x00\x00\x00\x07" + "\x00"
	const fields = `{
  "1": 42,
  "2": "hi",
  "3": "9223372036854775807",
  "4": [
    true,
    false
  ],
  "5": {
    "k": 7
  }
}`
	call := "\x80\x01\x00\x01\x00\x00\x00\x04ping\x00\x00\x00\x07\x00"
	const called = `{
  "method": "ping",
  "type": "CALL",
  "seqId": 7,
  "fields": {}
}`
	for name, test := range map[string]struct{ data, want string }{
		"a structure":         {record, fields},
		"a call":              {call, called},
		"an old call":         {"\x00\x00\x00\x04ping\x01\x00\x00\x00\x07\x00", called},
		"a call in a frame":   {"\x00\x00\x00\x11" + call, called},
		"bytes in text":       {"\x0b\x00\x01\x00\x00\x00\x02\x00\xff\x00", "{\n  \"1\": {\n    \"$bytes\": \"00ff\"\n  }\n}"},
		"text":                {"hello, world", ""},
		"more than one":       {record + "\x00", ""},
		"cut off":             {record[:20], ""},
		"a list without end":  {"\x0f\x00\x01\x02\x7f\xff\xff\xff\x00", ""},
		"a field that is two": {"\x02\x00\x01\x01\x02\x00\x01\x01\x00", ""},
		"nothing":             {"\x00", ""},
	} {
		value, ok := decodeThrift([]byte(test.data))
		if got := ""; ok != (test.want != "") || ok && docJSON(value) != test.want {
			if ok {
				got = docJSON(value)
			}
			t.Errorf("%s: %v %s", name, ok, got)
		}
	}
}

func TestRoughCounts(t *testing.T) {
	for n, want := range map[int64]string{0: "0", 9999: "9999", 10_000: "10k", 12_345: "12k", 999_499: "999k", 999_500: "1M", 1_250_000: "1.3M", 45_000_000_000: "45B", math.MaxInt64: "9.2E"} {
		if got := mqRoughCount(n); got != want {
			t.Errorf("%d: %s, want %s", n, got, want)
		}
	}
	if got := mqNumber(-1234567); got != "-1,234,567" {
		t.Error(got)
	}
	for size, want := range map[float64]string{0: "0 B", 512: "512 B", 1536: "1.5 KB", 5 << 40: "5 TB"} {
		if got := mqBytes(size); got != want {
			t.Errorf("%f: %s, want %s", size, got, want)
		}
	}
}

func TestKafkaConfigsAreReadByLine(t *testing.T) {
	configs, ok := kafkaConfigs("retention.ms = 1=2 \r\n\n cleanup.policy=compact")
	if want := map[string]string{"retention.ms": " 1=2 ", "cleanup.policy": "compact"}; !ok || !reflect.DeepEqual(configs, want) {
		t.Errorf("%q", configs)
	}
	for _, text := range []string{"a", "=1", "a=1\na=2"} {
		if _, ok := kafkaConfigs(text); ok {
			t.Errorf("%q is taken", text)
		}
	}
	if got := mqHeaders("a: b\nno name\n : x\nurl: http://h:1\n"); !reflect.DeepEqual(got, map[string]string{"a": "b", "url": "http://h:1"}) {
		t.Errorf("%q", got)
	}
}

func TestRetentionInWholeUnits(t *testing.T) {
	stored, _, readable := readRetention(json.RawMessage(`{"configs": {"retention.ms": {"value": "90000"}, "retention.bytes": "-1"}}`))
	if !readable || *stored.ms != 90000 || *stored.bytes != -1 {
		t.Fatal(stored)
	}
	if ms, size := inUnits(stored.ms, minuteMs), inUnits(stored.bytes, megabyte); ms != "1" || size != "-1" {
		t.Error(ms, size)
	}
	small := int64(100)
	for _, test := range []struct {
		text   string
		stored *int64
		want   string
	}{
		{"1", stored.ms, "exact 90000"}, {"2", stored.ms, ""}, {"", nil, "Not set (inherits broker default)"}, {"-1", nil, "Unlimited"},
		{"0", &small, "small 100"}, {"0", nil, "0 = expire immediately (subject to the broker cleanup cycle)"},
	} {
		if got := retentionNote(test.text, test.stored, minuteMs, "exact %d", "small %d"); got != test.want {
			t.Errorf("%q: %q, want %q", test.text, got, test.want)
		}
	}
	if _, refused, readable := readRetention(json.RawMessage(`{"configSupported": false, "unsupportedReason": "old"}`)); readable || refused != "old" {
		t.Error(refused, readable)
	}
}

func TestMessagesAreFoundAndOrdered(t *testing.T) {
	p := &mqPage{looked: mqLook{System: kafkaQueue}}
	p.workspace = &workspace{}
	b := newMqBrowser(p, false)
	text := func(s string) *string { return &s }
	b.found.Messages = []mqMessage{
		{ID: "1", Published: "100", Text: text("Alpha")}, {ID: "2", Text: text("beta")}, {ID: "3", Published: "300", Key: "alpha"}, {ID: "4", Published: "200", Headers: map[string]string{"x": "ALPHA"}},
	}
	order := func() (ids string) {
		b.arrange()
		for _, i := range b.shown {
			ids += b.found.Messages[i].ID
		}
		return ids
	}
	if got := order(); got != "3412" {
		t.Error("newest first:", got)
	}
	b.oldest = true
	if got := order(); got != "1432" {
		t.Error("oldest first:", got)
	}
	if b.search = " alpha "; order() != "143" {
		t.Error("found:", order())
	}
}

func TestPeekOptions(t *testing.T) {
	p := &mqPage{looked: mqLook{System: kafkaQueue}}
	p.workspace = &workspace{}
	b := newMqBrowser(p, false)
	if options, problem := b.options(); problem != "" || !reflect.DeepEqual(options, map[string]any{"startPosition": "latest"}) {
		t.Error(options, problem)
	}
	b.partition, b.keyword, b.from, b.offset = " 2 ", " x ", "offset", "7"
	if options, problem := b.options(); problem != "" || !reflect.DeepEqual(options, map[string]any{"startPosition": "offset", "partition": int64(2), "keyword": "x", "offset": int64(7)}) {
		t.Error(options, problem)
	}
	for _, spoil := range []func(){func() { b.offset = "" }, func() { b.offset = "1.5" }, func() { b.offset, b.partition = "1", "-1" }, func() { b.partition, b.from = "", "timestamp" }} {
		if spoil(); func() bool { _, problem := b.options(); return problem == "" }() {
			t.Error("taken", b.offset, b.partition, b.from)
		}
	}
}
