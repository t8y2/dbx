package main

import (
	"strings"
	"testing"
)

func TestRedisChangeCommands(t *testing.T) {
	key := rawKey("a key")
	for _, test := range []struct {
		change map[string]any
		want   string
	}{
		{map[string]any{"kind": "setString", "value": "x y"}, `SET "a key" "x y" KEEPTTL`},
		{map[string]any{"kind": "rename", "to": rawKey("b")}, `RENAMENX "a key" b`},
		{map[string]any{"kind": "ttl", "ttl": int64(60)}, `EXPIRE "a key" 60`},
		{map[string]any{"kind": "ttl", "ttl": int64(-1)}, `PERSIST "a key"`},
		{map[string]any{"kind": "fieldTtl", "field": "f", "ttl": int64(60)}, `HEXPIRE "a key" 60 FIELDS 1 f`},
		{map[string]any{"kind": "fieldTtl", "field": "f", "ttl": int64(-1)}, `HPERSIST "a key" FIELDS 1 f`},
		{map[string]any{"kind": "updateField", "from": "f", "field": "f", "value": "1"}, `HSET "a key" f 1`},
		{map[string]any{"kind": "updateField", "from": "f", "field": "g", "value": "1"}, "HSET \"a key\" g 1\nHDEL \"a key\" f"},
		{map[string]any{"kind": "updateScored", "from": "m", "member": "n", "score": "2"}, "ZADD \"a key\" 2 n\nZREM \"a key\" m"},
		{map[string]any{"kind": "addEntry", "id": "*", "fields": [][2]string{{"f", "1"}, {"g", ""}}}, `XADD "a key" * f 1 g ""`},
	} {
		if got := redisChangeCommands(key, []map[string]any{test.change}); got != test.want {
			t.Errorf("%v\n got %s\nwant %s", test.change, got, test.want)
		}
	}
	if got := redisShownArgument(strings.Repeat("é", 2000)); len(got) > 2100*2 || !strings.HasSuffix(got, "in all)") {
		t.Errorf("a long value is shown as %q", got[len(got)-40:])
	}
}

func TestRedisGuard(t *testing.T) {
	w := &workspace{}
	w.connections = []connection{{ID: "1", ProductionDatabases: "2"}}
	proceeded := 0
	proceed := func() { proceeded++ }
	if w.guardRedis(target{ConnectionID: "1", Database: "0"}, fromRedisKeys, "DEL a", proceed, nil); proceeded != 1 || w.changes.gate.asking {
		t.Fatal("asked about a database that is not in production")
	}
	w.askRedis(target{ConnectionID: "1", Database: "2"}, fromRedisKeys, redisQuestion{commands: "DEL a", proceed: proceed})
	if gate := &w.changes.gate; proceeded != 1 || gate.shown != productionQuestion || gate.sql != "DEL a" || w.redis.question.open {
		t.Fatal("a delete in production does not ask one question")
	}
	w.changes.gate.agree()
	if proceeded != 2 || w.changes.gate.asking {
		t.Fatal("agreeing does not go ahead")
	}
}
