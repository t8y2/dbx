package main

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"runtime/debug"
	"slices"
	"testing"
	"time"

	"github.com/vivaui/viva/gfx"
)

// Presses at random what a page of Redis has, as TestRandomPressesOnANewClient does in a
// new window. Its server does not answer, so that every request also fails.
func TestRandomPressesOnARedisPage(t *testing.T) {
	library := os.Getenv("DBX_VIVA_LIBRARY")
	if library == "" {
		t.Skip("DBX_VIVA_LIBRARY names no library")
	}
	defer applyTheme(false)
	defer func(p preferences) { prefs = p }(prefs)
	for seed := range uint64(60) {
		if !pressRedisAtRandom(t, library, seed) {
			return
		}
	}
}

func pressRedisAtRandom(t *testing.T, library string, seed uint64) (alive bool) {
	random := rand.New(rand.NewPCG(seed, 7))
	var path []string
	defer func() {
		if failure := recover(); failure != nil {
			t.Errorf("seed %d: %v after %q\n%s", seed, failure, path[max(0, len(path)-8):], debug.Stack())
		}
	}()
	state := t.TempDir()
	given := json.RawMessage(`{"id": "r", "name": "Redis", "db_type": "redis", "host": "127.0.0.1", "port": 1, "username": "", "password": ""}`)
	core, err := openCore(library, sessionOptions{StateDir: state, Connections: []json.RawMessage{given}})
	if err != nil {
		t.Fatal(err)
	}
	defer core.close()
	w := &workspace{core: core}
	defer w.background.pending.Wait()
	if err := w.restore(state, []connection{{ID: "r", Name: "Redis", DatabaseType: "redis"}}); err != nil {
		t.Fatal(err)
	}
	page := w.openRedis(target{ConnectionID: "r", Database: "0"})
	fill := func() {
		if l := page.keys; len(l.all) == 0 && !l.busy() {
			l.failure, l.known, l.more = "", map[string]*redisKey{}, seed%2 == 0
			l.append(testKeys("a:1", "a:2", "a:b:3", "plain", "x:1"))
		}
		if v := &page.viewer; v.raw != "" && v.value == nil && !v.loading {
			fillViewer(v, []string{"hash", "list", "set", "zset", "string", "stream", "json"}[random.IntN(7)])
		}
	}
	canvas := &gfx.Canvas{}
	driver := openWindow(t, w, canvas)
	do := func(err error) {
		if err != nil {
			panic(err)
		}
	}
	for range 60 {
		time.Sleep(time.Millisecond) // for the core to answer
		fill()
		do(driver.Pump())
		do(driver.Advance(200 * time.Millisecond))
		var hits []gfx.Hit
		for _, hit := range canvas.Hits() {
			if hit.Bounds.X >= 262 && hit.Bounds.Y >= 76 || len(path) > 0 && random.IntN(20) == 0 {
				hits = append(hits, hit)
			}
		}
		if len(hits) == 0 {
			continue
		}
		hit := hits[random.IntN(len(hits))]
		if slices.Contains(leavesTheWindow, hit.Label) {
			continue
		}
		name, x, y := hit.Label, hit.Bounds.X+hit.Bounds.Width/2, hit.Bounds.Y+hit.Bounds.Height/2
		do(driver.Move(x, y))
		switch random.IntN(9) {
		case 0:
			path = append(path, name+" (menu)")
			do(driver.ClickButton(x, y, gfx.PointerButtonSecondary))
		case 1:
			path = append(path, name+" (double)")
			do(driver.DoubleClick(x, y))
		case 2:
			path = append(path, name+" (drag)")
			do(driver.Press(x, y, gfx.PointerButtonPrimary))
			do(driver.Move(x+20, y+70))
			do(driver.Release(x+20, y+70, gfx.PointerButtonPrimary))
		case 3:
			path = append(path, "Escape")
			do(driver.Key(gfx.KeyEscape, 0))
		default:
			path = append(path, name)
			do(driver.Click(x, y))
		}
	}
	t.Logf("%d: %q", seed, path)
	return true
}

// fillViewer shows a value of a kind that no server sent.
func fillViewer(v *keyViewer, kind string) {
	blob := func(text string) redisBlob { return redisBlob{Raw: rawKey(text), Encoding: "utf8"} }
	ttl, more, after, total := int64(90), uint64(7), "9-0", uint64(100)
	value := &redisValue{Display: "a", Raw: v.raw, TTL: ttl, Type: kind}
	data := &value.Data
	data.Kind = kind
	switch kind {
	case "string":
		data.Content = blob(`{"a": [1, "\u4e2d"]}`)
	case "json":
		data.Value = `{"a": 1}`
	case "stream":
		data.After, data.Total = &after, &total
		data.Entries = []streamEntry{{ID: "1700000000000-0", Fields: []streamField{{"type", "click"}, {"n", "1"}}}}
		v.stream.groups.items = []streamGroup{{Name: blob("workers"), Consumers: "2", Pending: "1", Last: "1-0"}}
		v.stream.groups.loaded = true
		v.stream.readers = v.raw == rawKey("plain")
	default:
		data.Cursor, data.Total = &more, &total
		for i := range 5 {
			text := fmt.Sprint("entry ", i)
			data.Items = append(data.Items, valueItem{Index: uint64(i), Score: fmt.Sprint(i), Field: blob(text), Value: blob(text), Member: blob(text), TTL: &ttl})
		}
	}
	v.value, v.seen = value, time.Now()
	if kind == "string" || kind == "json" {
		v.text.show(examine([]byte(firstText(data.Value, string(data.Content.bytes()))), true), true, false, kind == "json")
	}
	v.rows.show(data)
	v.stream.show(data)
}
