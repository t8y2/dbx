package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func testViewer(t *testing.T, value string) *keyViewer {
	t.Helper()
	v := &keyViewer{raw: rawKey("a key"), value: &redisValue{}}
	if err := json.Unmarshal([]byte(value), v.value); err != nil {
		t.Fatal(err)
	}
	v.rows.viewer, v.stream.viewer = v, v
	v.rows.show(&v.value.Data)
	v.stream.show(&v.value.Data)
	return v
}

const testHash = `{"key_display":"a key","key_raw":"YSBrZXk=","ttl":60,"redis_type":"hash","data":{"kind":"hash","total":3,"scan_cursor":9,"items":[
	{"field":{"raw_base64":"ZjE=","encoding":"utf8"},"value":{"raw_base64":"PTErMQ==","encoding":"utf8"},"field_ttl":30},
	{"field":{"raw_base64":"Zg==","encoding":"utf8"},"value":{"raw_base64":"YSJi","encoding":"utf8"},"field_ttl":-1}]}}`

func TestInsertStatementsMakeTheKeyAgain(t *testing.T) {
	text, ok := testViewer(t, testHash).insertStatements()
	want := "-- Note: Only 2 of 3 items included\nHSET \"a key\" \"f1\" \"=1+1\" \"f\" \"a\\\"b\"\nHEXPIRE \"a key\" 30 FIELDS 1 \"f1\"\nEXPIRE \"a key\" 60"
	if !ok || text != want {
		t.Errorf("%v\n%s", ok, text)
	}
	binary := `{"key_display":"k","ttl":-1,"redis_type":"list","data":{"kind":"list","total":1,"items":[{"index":0,"value":{"raw_base64":"/w==","encoding":"binary"}}]}}`
	if _, ok := testViewer(t, binary).insertStatements(); ok {
		t.Error("bytes that are no text got a statement")
	}
}

func TestAKeyIsExportedAsTheWebClientDoes(t *testing.T) {
	v := testViewer(t, testHash)
	if got, want := v.value.Data.csv(), "field,value\r\n\"f1\",\"'=1+1\"\r\n\"f\",\"a\"\"b\""; got != want {
		t.Errorf("%q", got)
	}
	want := strings.TrimSuffix(flat(testHash), "}") + `,"export":{"scope":"loaded","complete":false,"exported":2,"total":3}}`
	var a, b any
	got := v.value.export(v.value.Data, "loaded", false, 2)
	if json.Unmarshal([]byte(got), &a) != nil || json.Unmarshal([]byte(want), &b) != nil {
		t.Fatal(got)
	}
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	if string(x) != string(y) {
		t.Errorf("%s\n%s", x, y)
	}
}

func TestEntriesThatAreReadTwiceShowOnce(t *testing.T) {
	r := &testViewer(t, testHash).rows
	fresh := append([]valueItem{}, r.items[1])
	fresh[0].Value = redisBlob{Raw: rawKey("new")}
	merged := r.merge(r.items, fresh)
	if text, _ := blobText(merged[1].Value); len(merged) != 2 || text != "new" {
		t.Errorf("%d %q", len(merged), text)
	}
}

func TestStreamCountsReadAsText(t *testing.T) {
	var counts []streamCount
	if err := json.Unmarshal([]byte(`[1234567, "18446744073709551615", null]`), &counts); err != nil {
		t.Fatal(err)
	}
	if counts[0].text() != "1,234,567" || counts[1].text() != "18446744073709551615" || counts[2].text() != "-" {
		t.Error(counts[0].text(), counts[1].text(), counts[2].text())
	}
	for ms, want := range map[streamCount]string{"999": "999 ms", "1500": "1.5 s", "61000": "1m 1s", "90061000": "1d 1h", "": "-"} {
		if got := ms.span(); got != want {
			t.Errorf("%s: %s", ms, got)
		}
	}
}
