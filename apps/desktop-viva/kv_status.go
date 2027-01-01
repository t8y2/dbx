package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// etcdStatus is what the members of a cluster say about themselves; see etcd.status.
type etcdStatus struct {
	Cluster  etcdNumber   `json:"clusterId"`
	Revision etcdNumber   `json:"revision"`
	Leader   etcdNumber   `json:"leaderId"`
	Keys     etcdNumber   `json:"keyCount"`
	Alarms   []string     `json:"alarms"`
	Members  []etcdMember `json:"members"`
	Metrics  *etcdMetrics `json:"metrics"`
}

type etcdMember struct {
	Endpoint  string     `json:"endpoint"`
	ID        etcdNumber `json:"memberId"`
	Name      string     `json:"name"`
	Version   string     `json:"version"`
	Revision  etcdNumber `json:"revision"`
	Term      etcdNumber `json:"raftTerm"`
	Applied   etcdNumber `json:"raftAppliedIndex"`
	Size      etcdNumber `json:"dbSize"`
	InUse     etcdNumber `json:"dbSizeInUse"`
	Learner   bool       `json:"learner"`
	Reachable bool       `json:"reachable"`
	Latency   *uint64    `json:"latencyMs"`
	Errors    []string   `json:"errors"`
}

func (s *etcdStatus) reachable() int {
	count := 0
	for i := range s.Members {
		if s.Members[i].Reachable {
			count++
		}
	}
	return count
}

// endpoints are the members that answer. The leader comes last, as it is the last to be
// interrupted.
func (s *etcdStatus) endpoints() (endpoints []string, leader string) {
	for i := range s.Members {
		switch member := &s.Members[i]; {
		case !member.Reachable:
		case member.ID != "" && member.ID == s.Leader:
			leader = member.Endpoint
		default:
			endpoints = append(endpoints, member.Endpoint)
		}
	}
	if leader != "" {
		endpoints = append(endpoints, leader)
	}
	return endpoints, leader
}

// etcdMetrics are the numbers of /metrics by the names that dbx-core gives them.
type etcdMetrics struct {
	available bool
	texts     map[string]string
	numbers   map[string]float64
	series    map[string]map[string]float64 // by the method or the type of a request
}

func (m *etcdMetrics) UnmarshalJSON(data []byte) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}
	*m = etcdMetrics{texts: map[string]string{}, numbers: map[string]float64{}, series: map[string]map[string]float64{}}
	for name, field := range fields {
		var text string
		var number float64
		var series map[string]float64
		switch {
		case string(field) == "null":
		case name == "available":
			m.available = string(field) == "true"
		case json.Unmarshal(field, &text) == nil:
			m.texts[name] = text
		case json.Unmarshal(field, &number) == nil:
			m.numbers[name] = number
		case json.Unmarshal(field, &series) == nil:
			m.series[name] = series
		}
	}
	return nil
}

// figure is a number that the server may not have told.
type figure struct {
	value float64
	known bool
}

func known(value float64) figure { return figure{value, true} }

func (m *etcdMetrics) get(name string) figure {
	if m == nil || !m.available {
		return figure{}
	}
	value, ok := m.numbers[name]
	return figure{value, ok}
}

// metricsPair is a reading and the one before, from which rates come.
type metricsPair struct{ now, before *etcdMetrics }

// seconds is the time between the two, when they are of the same member.
func (p metricsPair) seconds() float64 {
	if p.now == nil || p.before == nil || !p.now.available || !p.before.available || p.now.texts["sourceUrl"] != p.before.texts["sourceUrl"] {
		return 0
	}
	return max(p.now.numbers["collectedAtMs"]-p.before.numbers["collectedAtMs"], 0) / 1000
}

// grown is how much a counter grew in a second. One that went down was reset.
func grown(now, before figure, seconds float64) figure {
	if seconds <= 0 || !now.known || !before.known || now.value < before.value {
		return figure{}
	}
	return known((now.value - before.value) / seconds)
}

func (p metricsPair) rate(name string) figure {
	return grown(p.now.get(name), p.before.get(name), p.seconds())
}

func seriesFigure(m *etcdMetrics, name, of string) figure {
	if m == nil || !m.available {
		return figure{}
	}
	value, ok := m.series[name][of]
	return figure{value, ok}
}

func (p metricsPair) seriesRate(name, of string) figure {
	return grown(seriesFigure(p.now, name, of), seriesFigure(p.before, name, of), p.seconds())
}

// average is the mean of a histogram in milliseconds since the reading before, or since the
// server began when nothing was counted since.
func average(sum, count, sumBefore, countBefore figure, seconds float64) figure {
	if !sum.known || !count.known || count.value <= 0 {
		return figure{}
	}
	if seconds > 0 && sumBefore.known && countBefore.known && sum.value >= sumBefore.value && count.value > countBefore.value {
		return known((sum.value - sumBefore.value) / (count.value - countBefore.value) * 1000)
	}
	return known(sum.value / count.value * 1000)
}

// average is that of a histogram by what its names begin with.
func (p metricsPair) average(name string) figure {
	sum, count := name+"SecondsSum", name+"SecondsCount"
	return average(p.now.get(sum), p.now.get(count), p.before.get(sum), p.before.get(count), p.seconds())
}

func (p metricsPair) latency(of string) figure {
	sum, count := "requestDurationSecondsSumByType", "requestDurationSecondsCountByType"
	return average(seriesFigure(p.now, sum, of), seriesFigure(p.now, count, of), seriesFigure(p.before, sum, of), seriesFigure(p.before, count, of), p.seconds())
}

func etcdPercentOf(part, whole figure) figure {
	if !part.known || !whole.known || whole.value <= 0 {
		return figure{}
	}
	return known(part.value / whole.value * 100)
}

func (f figure) say(format func(float64) string) string {
	if !f.known {
		return "-"
	}
	return format(f.value)
}

func (f figure) count() string {
	return f.say(func(v float64) string { return grouped(int(v)) })
}

func (f figure) perSecond() string {
	return f.say(func(v float64) string {
		digits := 2
		if v >= 100 {
			digits = 0
		} else if v >= 10 {
			digits = 1
		}
		return fmt.Sprintf("%.*f /s", digits, v)
	})
}

func (f figure) percent() string {
	return f.say(func(v float64) string { return fmt.Sprintf("%.1f%%", v) })
}

func (f figure) milliseconds() string {
	return f.say(func(v float64) string {
		if v >= 10 {
			return trf("%.1f ms", v)
		}
		return trf("%.2f ms", v)
	})
}

func (f figure) bytes() string {
	return f.say(func(v float64) string {
		size, unit := v, 0
		units := []string{"B", "KB", "MB", "GB", "TB"}
		for size >= 1024 && unit < len(units)-1 {
			size /= 1024
			unit++
		}
		if unit == 0 {
			return fmt.Sprintf("%.0f B", size)
		}
		return fmt.Sprintf("%.1f %s", size, units[unit])
	})
}

func (f figure) bytesPerSecond() string {
	if !f.known {
		return "-"
	}
	return f.bytes() + "/s"
}

func (f figure) duration() string {
	return f.say(func(v float64) string {
		seconds := int(max(v, 0))
		days, hours, minutes := seconds/86400, seconds%86400/3600, seconds%3600/60
		switch {
		case days > 0:
			return fmt.Sprintf("%dd %dh", days, hours)
		case hours > 0:
			return fmt.Sprintf("%dh %dm", hours, minutes)
		}
		return fmt.Sprintf("%dm", minutes)
	})
}

func (n etcdNumber) figure() figure {
	var value float64
	if _, err := fmt.Sscan(string(n), &value); err != nil {
		return figure{}
	}
	return known(value)
}

func (n etcdNumber) shown() string { return firstText(string(n), "-") }

func (core *coreSession) etcdStatus(connectionID string) (status etcdStatus, err error) {
	return status, core.call("etcd.status", map[string]any{"connectionId": connectionID}, &status)
}

// The health of a cluster, as far as this client sees it.
const (
	clusterHealthy  = "healthy"
	clusterWarning  = "warning"
	clusterCritical = "critical"
)

func (s *etcdStatus) health(readings metricsPair) string {
	leads := readings.now.get("hasLeader")
	if len(s.Alarms) > 0 || s.reachable() == 0 || leads.known && leads.value == 0 {
		return clusterCritical
	}
	troubled := s.reachable() < len(s.Members) || readings.now.get("proposalsPending").value > 0 || readings.rate("proposalsFailedTotal").value > 0
	for i := range s.Members {
		troubled = troubled || len(s.Members[i].Errors) > 0
	}
	if troubled {
		return clusterWarning
	}
	return clusterHealthy
}

// outdatedAgent reports whether the agent is too old to tell the state of a cluster.
func outdatedAgent(err error) bool {
	text := strings.ToLower(err.Error())
	for _, sign := range []string{"etcd_status_unsupported", "etcd_capability_unsupported", "unknown method: kv_status", "method not found: kv_status", "method not found: `kv_status`"} {
		if strings.Contains(text, sign) {
			return true
		}
	}
	return false
}

// timeZero is the date of a bundle that is not written to a file.
var timeZero time.Time
