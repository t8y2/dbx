package main

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// The bytes come from Python's pickle and from streams of the other formats, and the texts
// from the web client's decoders.
func TestDecodersReadWhatTheWebClientReads(t *testing.T) {
	data, err := os.ReadFile("testdata/redis_codecs.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Codec valueCodec `json:"codec"`
		Name  string     `json:"name"`
		Data  []byte     `json:"data"`
		Text  *string    `json:"text"`
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		value, ok := decodeStructured(c.Data, c.Codec)
		got := docJSON(value)
		if text, isText := value.(string); isText && c.Codec == pickleCodec {
			got = text
		}
		switch {
		case ok != (c.Text != nil):
			t.Errorf("%s %s: read is %v", c.Codec, c.Name, ok)
		case ok && got != *c.Text:
			t.Errorf("%s %s:\n%s\nnot\n%s", c.Codec, c.Name, got, *c.Text)
		}
	}
}

func TestMsgpackIsReadAsJSON(t *testing.T) {
	value, ok := decodeMsgpackValue(pack(nil, packed{{"b", 1}, {"a", []any{nil, true, 1.5, "x", []byte{0xff}}}, {"2", int(1) << 60}}))
	want := `{"2": "1152921504606846976", "b": 1, "a": [null, true, 1.5, "x", {"$bytes": "/w=="}]}`
	if !ok || flat(docJSON(value)) != flat(want) {
		t.Errorf("%v: %s", ok, docJSON(value))
	}
	if _, ok := decodeMsgpackValue([]byte("hello")); ok {
		t.Error("text was read as MessagePack")
	}
}

func flat(text string) string {
	var out bytes.Buffer
	if json.Compact(&out, []byte(text)) != nil {
		return text
	}
	return out.String()
}

func TestCompressedValuesAreReadUpToALimit(t *testing.T) {
	var small, wrapped, large bytes.Buffer
	z := gzip.NewWriter(&small)
	_, _ = z.Write([]byte("text"))
	_ = z.Close()
	w := zlib.NewWriter(&wrapped)
	_, _ = w.Write([]byte("text"))
	_ = w.Close()
	bomb := gzip.NewWriter(&large)
	for range 51 {
		_, _ = bomb.Write(make([]byte, 1<<20))
	}
	_ = bomb.Close()
	for codec, data := range map[valueCodec][]byte{gzipCodec: small.Bytes(), zlibCodec: wrapped.Bytes(), deflateCodec: wrapped.Bytes()[2:]} {
		if text, err := decompress(data, codec); string(text) != "text" || err != nil && codec != deflateCodec {
			t.Errorf("%s: %q %v", codec, text, err)
		}
	}
	if _, err := decompress(large.Bytes(), gzipCodec); err != errDecompressed {
		t.Error(err)
	}
	if _, err := decompress([]byte("text"), zlibCodec); err == nil {
		t.Error("text was decompressed")
	}
}

func TestJSONKeepsItsSpelling(t *testing.T) {
	d := parseJSONDetail(`{"n":1.10,"n":12345678901234567890,"s":"\u4e2d\"","e":{}}`)
	if d == nil || !strings.Contains(d.formatted, "1.10") || !strings.Contains(d.formatted, "12345678901234567890") || !strings.Contains(d.formatted, `"e": {}`) {
		t.Fatalf("%+v", d)
	}
	shown := withoutEscapes(d.formatted)
	if !strings.Contains(shown, `"中\""`) {
		t.Error(shown)
	}
	edited := strings.Replace(shown, "1.10", "2", 1)
	if back := withEscapes(d.formatted, edited); back != strings.Replace(d.formatted, "1.10", "2", 1) {
		t.Error(back)
	}
	if compact, ok := compactJSON(d.formatted, 0); !ok || compact != `{"n":1.10,"n":12345678901234567890,"s":"\u4e2d\"","e":{}}` {
		t.Error(compact)
	}
	if text := withoutEscapes(`"\ud83d\ude00 \\u4e2d \u0022 \ud83d"`); text != `"😀 \\u4e2d \u0022 \ud83d"` {
		t.Error(text)
	}
}

func TestJSONInAStringIsUnwrapped(t *testing.T) {
	d := parseJSONDetail(`"{\"a\":1}"`)
	if d == nil || d.wrapped != 1 || d.formatted != "{\n  \"a\": 1\n}" {
		t.Fatalf("%+v", d)
	}
	if text, _ := compactJSON(d.formatted, d.wrapped); text != `"{\"a\":1}"` {
		t.Error(text)
	}
	if d := parseJSONDetail(`"plain"`); d.wrapped != 0 || isContainer(d.value) {
		t.Errorf("%+v", d)
	}
}

func TestValuesAsYAMLAndXML(t *testing.T) {
	value, err := readDoc(`{"name": "Ada", "n": 1.50, "odd": "a: b", "list": [1, {"x": null, "y": []}, [2]], "none": {}, "1st": "<&>"}`)
	if err != nil {
		t.Fatal(err)
	}
	yaml := "name: Ada\nn: 1.50\nodd: \"a: b\"\nlist:\n  - 1\n  - x: null\n    y: []\n  - - 2\nnone: {}\n\"1st\": \"<&>\"\n"
	if got := docYAML(value); got != yaml {
		t.Errorf("%s", got)
	}
	xml := `<?xml version="1.0" encoding="UTF-8"?>
<root>
  <name>Ada</name>
  <n>1.50</n>
  <odd>a: b</odd>
  <list>1</list>
  <list>
    <x></x>

  </list>
  <list>2</list>
  <none>

  </none>
  <_1st>&lt;&amp;&gt;</_1st>
</root>`
	if got := docXML(value); got != xml {
		t.Errorf("%s", got)
	}
}

func TestTextInTheFormOfJSONIsLaidOut(t *testing.T) {
	for text, want := range map[string]string{
		`{"@type":"A","id":1L,"s":Set[1,2],"e":{ }}`: "{\n  \"@type\": \"A\",\n  \"id\": 1L,\n  \"s\": Set[\n    1,\n    2\n  ],\n  \"e\": {}\n}",
		`{plain}`: "", `[1] and more`: "", `{"a":1`: "", `{"a":[1}`: "", `{"a":1]`: "",
	} {
		if got, ok := looseJSON(text); ok != (want != "") || ok && got != want {
			t.Errorf("%s: %v %s", text, ok, got)
		}
	}
}
