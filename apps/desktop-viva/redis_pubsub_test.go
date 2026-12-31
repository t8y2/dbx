package main

import (
	"fmt"
	"reflect"
	"testing"
	"time"
)

func TestRedisChannelHistory(t *testing.T) {
	var names []string
	for i := range redisChannelsMost + 2 {
		names = redisNamesWith(names, fmt.Sprint("c", i))
	}
	names = redisNamesWith(redisNamesWith(names, "c5"), "C5")
	if len(names) != redisChannelsMost || names[0] != "C5" || names[1] != "c5" || names[2] != "c31" {
		t.Errorf("%q", names)
	}
	field := redisNameField{names: func() []string { return names }}
	field.field.SetText(" C5")
	if got := field.found(); !reflect.DeepEqual(got, []string{"C5", "c5"}) {
		t.Errorf("found %q", got)
	}
}

func TestRedisMessagesKept(t *testing.T) {
	var s redisPubSub
	for i := range 3 {
		s.hear(make([]redisMessage, 300), time.Unix(int64(i), 0))
	}
	if len(s.messages) != redisMessagesMost || s.messages[0].number != 401 {
		t.Error(len(s.messages), s.messages[0].number)
	}
}

func TestSlowLogOrder(t *testing.T) {
	a, b := "a", "b"
	s := redisSlowLog{entries: []slowLogEntry{{ID: 1, Micros: 5}, {ID: 2, Micros: 9, Client: &a}, {ID: 3, Micros: 7, Client: &b}}}
	order := func() (ids []uint64) {
		for _, entry := range s.entries {
			ids = append(ids, entry.ID)
		}
		return ids
	}
	for _, step := range []struct {
		column slowLogColumn
		want   []uint64
	}{{slowLogDuration, []uint64{1, 3, 2}}, {slowLogDuration, []uint64{2, 3, 1}}, {slowLogClient, []uint64{2, 3, 1}}, {slowLogClient, []uint64{3, 2, 1}}, {slowLogID, []uint64{1, 2, 3}}} {
		if s.sortBy(step.column); !reflect.DeepEqual(order(), step.want) {
			t.Errorf("by %d: %v", step.column, order())
		}
	}
}
