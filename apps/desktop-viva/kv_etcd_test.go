package main

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestAccessCoversTheKeysOfARole(t *testing.T) {
	key := func(text string) *keyValue { return utf8Value(text) }
	binary := func(data string) *keyValue { return &keyValue{"base64", data} }
	access := keysAccess{Known: true, Grants: []keyGrant{
		{Access: "readwrite", Resource: "prefix", Key: key("/app/"), End: key("/app0")},
		{Access: "write", Resource: "key", Key: key("/one"), End: key("")},
		{Access: "read", Resource: "all"},
		{Access: "write", Resource: "prefix", Key: key("z"), End: binary("AA==")}, // without an end
	}}
	for name, want := range map[string]bool{
		"/app/": true, "/app/db/port": true, "/app": false, "/app0": false, "/apps": false,
		"/one": true, "/one/more": false, "z": true, "zz": true, "y": false, "": false,
	} {
		if got := access.covers(name, nil); got != want {
			t.Errorf("covers(%q) = %v", name, got)
		}
	}
	if !access.covers("shown in another way", binary("L2FwcC8A")) { // /app/ and a zero byte
		t.Error("the name as it is stored does not count")
	}
	if none := (keysAccess{}); none.writable() || none.covers("/app/", nil) {
		t.Error("nobody said that this may write")
	}
	if !fullAccess.covers("x", nil) {
		t.Error("root may write")
	}
}

func TestAccessStaysWhenTheServerDoesNotAnswer(t *testing.T) {
	var w workspace
	known := keysAccess{Known: true, Grants: []keyGrant{{Access: "write", Resource: "all"}}}
	w.learnAccess("a", known, nil)
	w.learnAccess("a", keysAccess{}, nil)
	w.learnAccess("a", fullAccess, errors.New("gone"))
	if got := w.keysAccess["a"]; !got.covers("x", nil) || got.Admin {
		t.Errorf("access = %+v", got)
	}
}

func summaryOf(name, value string) keySummary {
	revision := "7"
	return keySummary{Key: name, Value: utf8Value(value), keyFacts: keyFacts{Modified: &revision}}
}

func TestFindInKeys(t *testing.T) {
	keys := []keySummary{summaryOf("/app/Port", "5432"), summaryOf("/app/host", "the port is\nin another key"), summaryOf("/x", "")}
	for part, want := range map[string]string{inAllParts: "/app/Port /app/host", inKeys: "/app/Port", inValues: "/app/host"} {
		var names []string
		found, matched := findInKeys(keys, "PORT", part)
		for _, one := range found {
			names = append(names, one.name)
		}
		if got := strings.Join(names, " "); got != want || matched != len(found) {
			t.Errorf("%s: %s, %d matches", part, got, matched)
		}
	}
	many := make([]keySummary, keysFoundMost+5)
	for i := range many {
		many[i] = summaryOf("port", "")
	}
	if found, matched := findInKeys(many, "port", inAllParts); len(found) != keysFoundMost || matched != len(many) {
		t.Errorf("%d of %d", len(found), matched)
	}
	if line := aroundMatch(strings.Repeat("ä", 300)+"\nthe Port", "port", true); !strings.Contains(line, "the Port") || !strings.HasPrefix(line, "…") {
		t.Errorf("line = %q", line)
	}
}

func TestKeysFile(t *testing.T) {
	now := time.Date(2027, 1, 1, 9, 30, 0, 0, time.UTC)
	keys := []keySummary{summaryOf("/a|b", "1,\"2\"\n3"), {Key: "x", Bytes: &keyValue{"base64", "/w=="}, Value: &keyValue{"base64", "AAE="}}}
	csv, err := keysFile(keys, keyFileFormats[1], "", "", "prefix", now)
	if want := "Key,Value,Value Encoding,Revision,Version,Lease\r\n/a|b,\"1,\"\"2\"\"\n3\",utf8,7,,\r\n[base64:/w==],AAE=,base64,,,"; err != nil || string(csv) != want {
		t.Errorf("csv = %q, %v", csv, err)
	}
	markdown, _ := keysFile(keys[:1], keyFileFormats[2], "", "", "prefix", now)
	if want := "| /a\\|b | 1,\"2\"<br>3 | utf8 | 7 |  |  |"; !strings.HasSuffix(string(markdown), want) {
		t.Errorf("markdown = %q", markdown)
	}
	data, _ := keysFile(keys, keyFileFormats[0], "/a", "12", "prefix", now)
	var bundle keysBundle
	if err := json.Unmarshal(data, &bundle); err != nil {
		t.Fatal(err)
	}
	if bundle.Format != "dbx-etcd-bundle" || given(bundle.Revision) != "12" || bundle.Exported != "2027-01-01T09:30:00.000Z" || len(bundle.Entries) != 2 {
		t.Errorf("bundle = %+v", bundle)
	}
	if last := bundle.Entries[1]; last.Key.Data != "/w==" || last.Value.Data != "AAE=" || last.Format != kvBinary {
		t.Errorf("entry = %+v", last)
	}
	if _, err := keysFile([]keySummary{{Key: "old"}}, keyFileFormats[0], "", "", "", now); err == nil {
		t.Error("a key without its value was written")
	}
}

func TestKeyFormat(t *testing.T) {
	for text, want := range map[string]string{
		"": kvPlain, "hello": kvPlain, `{"a":1}`: kvJSON, `{"a":`: kvPlain, "<a><b/></a>": "xml", "<a>": kvPlain,
		"#!/bin/bash\necho": "shell", "FROM alpine\nRUN ls": "dockerfile", "server { listen 80; }": "nginx",
		"apiVersion: v1\nkind: Pod": "kubernetes", "select 1": "sql", "a.b=1\nc=2": "properties", "a: 1\nb: 2": "yaml",
	} {
		if got := keyFormat(utf8Value(text)); got != want {
			t.Errorf("%q is %s, want %s", text, got, want)
		}
	}
}

func TestMarkingAFolderMarksItsKeys(t *testing.T) {
	p := keysPage{picked: map[string]bool{}}
	p.keys = []keySummary{{Key: "/app"}, {Key: "/app/a"}, {Key: "/app/b"}, {Key: "/other"}}
	p.roots = kvTree(p.keys)
	tally(p.roots, p.picked)
	app := findKey(p.roots, func(n *kvNode) bool { return n.path == "/app" })
	p.pick(app.children[0])
	if app.keys != 3 || app.marked != 1 {
		t.Errorf("%d of %d", app.marked, app.keys)
	}
	p.pick(app)
	if len(p.picked) != 3 || app.marked != 3 {
		t.Errorf("picked = %v", p.picked)
	}
	p.keys = p.keys[1:] // somebody deleted /app
	p.roots = kvTree(p.keys)
	p.keepPicked()
	names := make([]string, 0, 2)
	for _, key := range p.pickedKeys() {
		names = append(names, key.Key)
	}
	if !slices.Equal(names, []string{"/app/a", "/app/b"}) {
		t.Errorf("picked = %v", names)
	}
	p.pick(findKey(p.roots, func(n *kvNode) bool { return n.path == "/app" }))
	if len(p.picked) != 0 {
		t.Errorf("picked = %v", p.picked)
	}
}

func TestEtcdNumbers(t *testing.T) {
	var event watchEvent
	if err := json.Unmarshal([]byte(`{"eventType":"put","revision":9223372036854775807,"key":"a"}`), &event); err != nil || event.Revision != "9223372036854775807" {
		t.Errorf("revision = %q, %v", event.Revision, err)
	}
	if err := json.Unmarshal([]byte(`{"revision":"12"}`), &event); err != nil || event.Revision != "12" {
		t.Errorf("revision = %q, %v", event.Revision, err)
	}
	if event.change() != "create" {
		t.Errorf("change = %s", event.change())
	}
}
