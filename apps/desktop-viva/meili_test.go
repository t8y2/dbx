package main

import (
	"reflect"
	"testing"
	"time"
)

func TestMeiliAddress(t *testing.T) {
	kind := kindByProfile(meiliStore)
	for typed, want := range map[string]string{
		"http://a.b:7700/search/": "http://a.b:7700/search", "https://a.b": "https://a.b:443", "http://a.b": "http://a.b:80", "a.b:7701": "", "http://": "",
	} {
		config := newConfig(kind)
		got := ""
		if err := (&meiliAddress{typed: typed}).take(&config); err == nil {
			got = connectionURLText(&config, kind, false)
		}
		if got != want {
			t.Errorf("%s: got %q, want %q", typed, got, want)
		}
	}
	config := newConfig(kind)
	config.External = []byte(`{"base_path":"old/","other":1}`)
	if config.meiliPath() != "/old" {
		t.Error("the path of an older connection is lost")
	}
	if config.setMeiliPath(""); string(config.External) != `{"other":1}` {
		t.Errorf("got %s", config.External)
	}
}

func TestTaskDurations(t *testing.T) {
	for text, want := range map[string]string{
		"": "-", "unknown": "unknown", "PT0.0123S": "12 ms", "PT2.16344321S": "2.16 sec", "PT1H2M3S": "1 hr 2 min", "PT119.6S": "2 min", "PT3599.6S": "1 hr", "PT1H59M30S": "2 hr", "P1DT23H30M": "2 d",
		"PT59.996S": "1 min", "PT0.9996S": "1 sec", "PT61S": "1 min 1 sec",
	} {
		if got := taskDuration(text); got != want {
			t.Errorf("%q: got %q, want %q", text, got, want)
		}
	}
}

func TestSortRulesOfMeilisearch(t *testing.T) {
	text := flipSort("year : DESC,, title", "price", "asc")
	if text != "year:desc, title:asc, price:asc" || !sortsBy(text, "title", "asc") || sortsBy(text, "year", "asc") {
		t.Errorf("got %s", text)
	}
	if text = flipSort(flipSort(text, "year", "desc"), "title", "desc"); text != "title:desc, price:asc" {
		t.Errorf("got %s", text)
	}
}

func TestDocumentsToImport(t *testing.T) {
	for text, want := range map[string][]string{`{"id":9007199254740993}`: {`{"id":9007199254740993}`}, `[{"a":1}, {"b":[]}]`: {`{"a":1}`, `{"b":[]}`}, `[]`: nil, `[1]`: nil, `"a"`: nil, `{`: nil} {
		if got, err := readDocuments([]byte(text)); !reflect.DeepEqual(got, want) || (err == nil) != (want != nil) {
			t.Errorf("%s: got %q %v", text, got, err)
		}
	}
}

func TestHitsKeepTheOrderAndTheKindOfTheirKeys(t *testing.T) {
	hit := meiliHit{ID: `"7"`, Document: `{"z":"a","big":9007199254740993,"list":[1, {"x":null}],"none":null}`, Marked: `{"z":"<mark>a</mark>"}`}
	if hit.read(); hit.key() != `__dbx_meilisearch_string_id__"7"` || hit.fields[0] != (jsonField{"z", "<mark>a</mark>"}) {
		t.Errorf("got %s %v", hit.key(), hit.fields)
	}
	hit = meiliHit{ID: "7", Document: hit.Document}
	if hit.read(); hit.key() != "7" || !reflect.DeepEqual(hit.fields, []jsonField{{"z", "a"}, {"big", "9007199254740993"}, {"list", `[1,{"x":null}]`}, {"none", ""}}) {
		t.Errorf("got %s %v", hit.key(), hit.fields)
	}
}

func TestMeiliSearchRequests(t *testing.T) {
	q := meiliQuery{text: " a ", sort: "", hybrid: true, embedder: " e ", semantic: 0.5, least: "2", limitText: "x", offsetText: "-3", limit: 20}
	q.take()
	want := map[string]any{"index": "m", "limit": 20, "offset": 0, "scores": false, "text": "a", "embedder": "e", "semanticRatio": float32(0.5), "leastScore": 1.0}
	if got := q.request("m", q.limit, q.offset); !reflect.DeepEqual(got, want) || q.limitText != "20" || q.offsetText != "0" {
		t.Errorf("got %v", got)
	}
}

func TestWhenKeysExpire(t *testing.T) {
	defer func(local *time.Location) { time.Local = local }(time.Local)
	time.Local = time.FixedZone("", 3600)
	for text, want := range map[string]any{" ": nil, "2027-01-02": "2027-01-01T23:00:00.000Z", "2027-01-02 03:04": "2027-01-02T02:04:00.000Z", "2027-01-02T03:04:05+02:00": "2027-01-02T01:04:05.000Z"} {
		if got, err := expiration(text); got != want || err != nil {
			t.Errorf("%q: got %v %v", text, got, err)
		}
	}
	if _, err := expiration("soon"); err == nil {
		t.Error("any text is a time")
	}
}
