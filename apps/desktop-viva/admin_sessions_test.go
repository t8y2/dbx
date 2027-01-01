package main

import (
	"slices"
	"testing"
	"time"
)

func TestSessionsAreSortedWithoutAValueLast(t *testing.T) {
	sessions := []serverSession{{PID: 1, User: ""}, {PID: 2, User: "b10"}, {PID: 3, User: "b9"}}
	pids := func(order sessionOrder) (pids []int64) {
		sorted := slices.Clone(sessions)
		slices.SortStableFunc(sorted, func(a, b serverSession) int { return order.compare(&a, &b) })
		for _, session := range sorted {
			pids = append(pids, session.PID)
		}
		return pids
	}
	if got := pids(sessionOrder{&postgresSessions[1], false}); !slices.Equal(got, []int64{3, 2, 1}) {
		t.Errorf("by user %v", got)
	}
	if got := pids(sessionOrder{&postgresSessions[1], true}); !slices.Equal(got, []int64{2, 3, 1}) {
		t.Errorf("by user from the last %v", got)
	}
	if got := pids(sessionOrder{&postgresSessions[0], true}); !slices.Equal(got, []int64{3, 2, 1}) {
		t.Errorf("by PID from the highest %v", got)
	}
}

func TestARangeOfSessionsLeavesOutTheOwn(t *testing.T) {
	p := &sessionsPage{shown: []serverSession{{PID: 1}, {PID: 2, Own: true}, {PID: 3}, {PID: 4}}, chosen: map[int64]bool{}}
	p.choose(0, false)
	p.choose(2, true)
	if !p.chosen[1] || p.chosen[2] || !p.chosen[3] || p.chosen[4] {
		t.Errorf("chosen %v", p.chosen)
	}
	p.choose(3, false)
	p.choose(2, true)
	if p.chosen[3] || p.chosen[4] || !p.chosen[1] {
		t.Errorf("after taking a range back %v", p.chosen)
	}
}

func TestRatesOfCounters(t *testing.T) {
	before := serverSample{at: time.Unix(100, 0), status: map[string]float64{"a": 10, "b": 9}}
	now := serverSample{at: time.Unix(104, 0), status: map[string]float64{"a": 12, "b": 3}}
	if now.rate(before, "a") != 0.5 || now.rate(before, "b") != 0 || now.rate(now, "a") != 0 {
		t.Errorf("rates %v %v %v", now.rate(before, "a"), now.rate(before, "b"), now.rate(now, "a"))
	}
	for _, test := range []struct{ got, want string }{
		{rateNumber(1234.5), "1,234.5"}, {rateNumber(0.4012), "0.401"}, {rateNumber(2), "2"},
		{byteRate(0), "0 B/s"}, {byteRate(512), "512 B/s"}, {byteRate(1048575), "1.0 MB/s"}, {byteRate(1536), "1.5 KB/s"},
		{uptime(45), "45s"}, {uptime(125), "2m 5s"}, {uptime(6300), "1h 45m"}, {uptime(90061), "1d 1h 1m"},
	} {
		if test.got != test.want {
			t.Errorf("got %q, want %q", test.got, test.want)
		}
	}
}
