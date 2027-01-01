package main

import (
	"strings"
	"testing"
)

func TestTheEventsOfTheLastMomentAreTakenOnce(t *testing.T) {
	event := func(time, sql string) traceEvent { return traceEvent{Time: time, Event: "rpc_completed", SQL: sql} }
	var c traceCursor
	if got := c.take([]traceEvent{event("1", "a"), event("2", "b"), event("2", "b")}); len(got) != 3 {
		t.Errorf("the first batch has %d events", len(got))
	}
	got := c.take([]traceEvent{event("2", "b"), event("2", "b"), event("2", "b"), event("2", "c"), event("3", "a")})
	if len(got) != 3 || got[0].SQL != "b" || got[1].SQL != "c" || got[2].Time != "3" {
		t.Errorf("new are %+v", got)
	}
	if c.take(nil) != nil || len(c.take([]traceEvent{event("3", "a")})) != 0 {
		t.Error("an event was taken twice")
	}
}

func TestAnExportedEventIsNoFormula(t *testing.T) {
	micro := int64(1500)
	text := string(traceCSV([]traceEvent{{SQL: "=1,\"x\"", Duration: &micro, Login: "sa"}, {SQL: "gone"}}, []int{0}))
	if lines := strings.Split(text, "\r\n"); len(lines) != 3 || lines[1] != `,,,"'=1,""x""",1.5,,,,,,sa,,,` {
		t.Errorf("%q", text)
	}
}
