package main

import (
	"encoding/json"
	"fmt"
	"testing"
)

func TestParseRedisBackup(t *testing.T) {
	file := func(entries string) string { return `{"format":"dbx-redis-v1","entries":[` + entries + `]}` }
	good := `{"key_raw":"YQ==","payload":"AAECAwQFBgcICQoL","ttl_ms":-1}`
	entries, err := parseRedisBackup([]byte(file(good + `,{"key_raw":"Yg==","payload":"AAECAwQFBgcICQoL","ttl_ms":900}`)))
	if err != nil || len(entries) != 2 || entries[0].TTL != -1 || entries[1] != (redisBackupEntry{"Yg==", "AAECAwQFBgcICQoL", 900}) {
		t.Fatal(entries, err)
	}
	for _, bad := range []string{
		"", "[]", file(""), `{"format":"other","entries":[` + good + `]}`, file(good + "," + good),
		file(`{"key_raw":"YQ==","payload":"AAECAwQFBgcICQoL"}`),              // no TTL
		file(`{"key_raw":"YQ==","payload":"AAECAwQFBgcICQoL","ttl_ms":0}`),   // expired
		file(`{"key_raw":"YQ==","payload":"AAECAwQFBgcICQoL","ttl_ms":1.5}`), // no whole number
		file(`{"key_raw":"YQ==","payload":"AAEC","ttl_ms":-1}`),              // too short
		file(`{"key_raw":"YR==","payload":"AAECAwQFBgcICQoL","ttl_ms":-1}`),  // bits that are lost
		file(`{"key_raw":"Y Q==","payload":"AAECAwQFBgcICQoL","ttl_ms":-1}`), // not base64
	} {
		if _, err := parseRedisBackup([]byte(bad)); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
}

// The records are those of redisExport.spec.ts where that has them.
func TestRedisRecord(t *testing.T) {
	blob := func(text string) string { return fmt.Sprintf(`{"raw_base64":%q,"encoding":"utf8"}`, rawKey(text)) }
	for _, test := range []struct{ value, json, csv string }{
		{
			`{"key_display":"k","ttl":-1,"redis_type":"string","data":{"kind":"string","content":` + blob("=1\n\"x\"") + `}}`,
			`{"key":"k","type":"string","ttl":-1,"value":"=1\n\"x\""}`,
			"\"k\",\"string\",\"-1\",\"'=1\n\"\"x\"\"\"",
		},
		{
			`{"key_display":"h","ttl":60,"redis_type":"hash","data":{"kind":"hash","items":[{"field":` + blob("f") + `,"value":{"raw_base64":"/w==","encoding":"binary"},"field_ttl":5}]}}`,
			`{"key":"h","type":"hash","ttl":60,"value":[{"field":"f","value":"\\xff","field_ttl":5}]}`,
			`"h","hash","60","[{""field"":""f"",""value"":""\\xff"",""field_ttl"":5}]"`,
		},
		{
			`{"key_display":"s","ttl":-1,"redis_type":"stream","data":{"kind":"stream","entries":[{"id":"1-0","fields":[{"field":"a","value":"1"}]}]}}`,
			`{"key":"s","type":"stream","ttl":-1,"value":[{"id":"1-0","fields":[{"field":"a","value":"1"}]}]}`,
			`"s","stream","-1","[{""id"":""1-0"",""fields"":[{""field"":""a"",""value"":""1""}]}]"`,
		},
	} {
		var value redisValue
		if err := json.Unmarshal([]byte(test.value), &value); err != nil {
			t.Fatal(err)
		}
		if got, err := value.record("json"); err != nil || got != test.json {
			t.Errorf("JSON %s, %v\nwant %s", got, err, test.json)
		}
		if got, err := value.record("csv"); err != nil || got != test.csv {
			t.Errorf("CSV %s, %v\nwant %s", got, err, test.csv)
		}
	}
	cut := redisValue{Type: "string"}
	cut.Data.Kind, cut.Data.Truncated = "string", true
	if _, err := cut.record("json"); err == nil {
		t.Error("a part of a value is exported as all of it")
	}
}

func TestRedisBlobText(t *testing.T) {
	if got := (redisBlob{rawKey("\x83\xa1a\x01\\ é"), "binary"}).text(); got != `\x83\xa1a\x01\\ \xc3\xa9` {
		t.Error(got)
	}
	if got := (redisBlob{rawKey("a\x01é"), "utf8"}).text(); got != "a\x01é" {
		t.Errorf("%q", got)
	}
}
