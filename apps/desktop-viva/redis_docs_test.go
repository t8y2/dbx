package main

import (
	"slices"
	"strings"
	"testing"
)

// Part of what Redis 7.4 replies, once as pairs in a list and once as entries.
const testDocs = `[
	"set", ["summary", "Sets a value.", "group", "string", "arity", -3,
		"key_specs", [["begin_search", ["type", "index", "spec", ["index", 1]], "find_keys", ["type", "range", "spec", ["lastkey", 0, "keystep", 1, "limit", 0]]]],
		"arguments", [["name", "key", "type", "key"], ["name", "value", "type", "string"],
			["name", "condition", "type", "oneof", "flags", ["optional"], "arguments", [["name", "nx", "type", "pure-token", "token", "NX"], ["name", "xx", "type", "pure-token", "token", "XX"]]],
			["name", "expiration", "type", "oneof", "flags", ["optional"], "arguments", [["name", "seconds", "type", "integer", "token", "EX"], ["name", "keepttl", "type", "pure-token", "token", "KEEPTTL"]]]]],
	"config", ["summary", "A container.", "group", "server", "arity", -2, "subcommands", [
		{"key": "config|get", "value": [{"key": "summary", "value": "Reads."}, {"key": "group", "value": "server"}, {"key": "arity", "value": -3}]}]],
	"zunion", ["group", "sorted-set", "arity", -3,
		"key_specs", [["begin_search", ["type", "index", "spec", ["index", 1]], "find_keys", ["type", "keynum", "spec", ["keynumidx", 0, "firstkey", 1, "keystep", 1]]]]]
]`

func testCommands(t *testing.T) *commandDocs {
	t.Helper()
	docs := map[string]*commandDoc{}
	for i, text := range []string{testDocs, `[["get", 2, ["readonly"], 1, 1, 1], ["blpop", -3, ["write"], 1, -2, 1], ["mset", -3, [], 1, -1, 2], ["set", -3, [], 1, 1, 1]]`} {
		value, err := readDoc(text)
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			readDocs(value, docs)
		} else {
			readCatalog(value, docs)
		}
	}
	return newCommandDocs(docs)
}

func TestCommandsAreCompletedFromWhatTheServerSays(t *testing.T) {
	docs := testCommands(t)
	keys := func(string) []string { return []string{"a", "user:1", "my user", "b"} }
	for text, want := range map[string][]string{
		"":                 {"SET", "CONFIG", "BLPOP", "GET", "MSET", "ZUNION"},
		"s":                {"SET"},
		"config ":          {"GET"},
		"config g":         {"GET"},
		"get ":             {"a", "user:1", "my user", "b"},
		"GET user":         {"user:1", "my user"},
		"get a ":           {},
		"set a ":           {},
		"set a v ":         {"NX", "XX", "EX", "KEEPTTL"},
		"set a v nx ":      {"EX", "KEEPTTL"},
		"set a v EX ":      {},
		"set a v EX 5 ":    {},
		"set a v k":        {"KEEPTTL"},
		`set "a b" v x`:    {"XX"},
		"blpop a ":         {}, // it can be the time to wait
		"mset a 1 ":        {"a", "user:1", "my user", "b"},
		"mset a ":          {},
		"zunion 2 a ":      {"a", "user:1", "my user", "b"},
		"zunion 1 a ":      {},
		"nosuchcommand a ": {},
	} {
		_, found := docs.complete(text, keys)
		got := []string{}
		for _, c := range found {
			got = append(got, c.label)
		}
		if !slices.Equal(got, want) {
			t.Errorf("%q: %q, not %q", text, got, want)
		}
	}
	at, found := docs.complete("  se", keys)
	if at.from != 2 || found[0].insert != "SET key value" || !found[0].example {
		t.Errorf("%+v %+v", at, found[0])
	}
	if _, found := docs.complete("get my", keys); found[0].insert != `"my user"` {
		t.Errorf("%+v", found)
	}
}

func TestRepliesReadAsInATerminal(t *testing.T) {
	for _, c := range []struct{ command, value, want string }{
		{"get a", `"plain"`, "plain"},
		{"get a", `""`, `""`},
		{"get a", `null`, "(nil)"},
		{"get a", `"{\"a\":1}"`, "{\n  \"a\": 1\n}"},
		{"incr a", `42`, "(integer) 42"},
		{"zscore a b", `1.5`, "(double) 1.5"},
		{"lrange a 0 1", `["x", ["y", 2]]`, "1) \"x\"\n2) 1) \"y\"\n   2) (integer) 2"},
		{"lrange a 0 1", `[]`, "(empty array)"},
		{"hgetall a", `["f", "v", "g", "w"]`, "1) \"f\" => \"v\"\n2) \"g\" => \"w\""},
		{"zrange a 0 1 withscores", `[["m", 1.5]]`, `1) "m" => (double) 1.5`},
		{"config get x", `[{"key": "a", "value": true}]`, `1) "a" => (true)`},
		{"info", `[["10.0.0.1:1", "# Server\nx:1"], ["10.0.0.2:1", "# Server"]]`, "10.0.0.1:1\n# Server\nx:1\n10.0.0.2:1\n# Server"},
	} {
		value, err := readDoc(c.value)
		if err != nil {
			t.Fatal(err)
		}
		if got := consoleText(value, c.command); got != c.want {
			t.Errorf("%s %s:\n%s\nnot\n%s", c.command, c.value, got, c.want)
		}
	}
	if text := visibleText("a\x00b\tc"); text != "ab\tc" || strings.Contains(text, "\x00") {
		t.Errorf("%q", text)
	}
}
