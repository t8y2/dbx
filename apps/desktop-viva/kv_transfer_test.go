package main

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
)

func entryOf(key, value, lease string) bundleEntry {
	return bundleEntry{Key: utf8Value(key), Value: utf8Value(value), Facts: &bundleFacts{Lease: &lease}}
}

func TestComparingABundle(t *testing.T) {
	access := keysAccess{Grants: []keyGrant{{Access: "write", Resource: "prefix", Key: utf8Value("/a/"), End: utf8Value("/a0")}}}
	revision := "4"
	there := func(value string) *keyReply {
		return &keyReply{Found: true, Value: utf8Value(value), Facts: &keyFacts{Modified: &revision}}
	}
	transfer := keysTransfer{sync: true, policy: stopAtConflict}
	for _, test := range []struct {
		entry bundleEntry
		there *keyReply
		does  string
	}{
		{entryOf("/a/new", "1", "0"), &keyReply{}, keyCreated},
		{entryOf("/a/same", "1", "0"), &keyReply{Found: true, Value: &keyValue{"base64", "MQ=="}}, keyUnchanged},
		{entryOf("/a/other", "1", "0"), there("2"), keyUpdated},
		{entryOf("/a/leased", "1", "77"), &keyReply{}, keySkipped},
		{entryOf("/b/new", "1", "0"), &keyReply{}, keySkipped},
	} {
		row := compareKey(&test.entry, test.there, &access)
		if row.does != test.does {
			t.Errorf("%s: %s, want %s", row.name, row.does, test.does)
		}
		transfer.rows = append(transfer.rows, row)
	}
	for policy, want := range map[string]struct {
		chosen  []int
		blocked bool
	}{stopAtConflict: {[]int{0}, true}, skipConflicts: {[]int{0}, false}, overwriteThem: {[]int{0, 2}, false}} {
		transfer.policy = policy
		transfer.choose()
		if got := transfer.chosen(); !slices.Equal(got, want.chosen) || transfer.blocked() != want.blocked {
			t.Errorf("%s: %v, blocked %v", policy, got, transfer.blocked())
		}
	}
	if given(transfer.rows[2].before.Modified) != "4" {
		t.Error("the revision that was compared is lost")
	}
}

func TestReadingABundle(t *testing.T) {
	for text, want := range map[string]bool{
		`{"format":"dbx-etcd-bundle","version":1,"entries":[{"key":{"encoding":"utf8","data":"a"},"value":{"encoding":"base64","data":"AA=="}}]}`: true,
		`{"format":"dbx-etcd-bundle","version":1,"entries":[]}`:                                                                                   true,
		`{"format":"dbx-etcd-bundle","version":2,"entries":[]}`:                                                                                   false,
		`{"format":"dbx-etcd-bundle","version":1}`:                                                                                                false,
		`{"format":"dbx-etcd-bundle","version":1,"entries":[{"key":{"encoding":"utf8","data":"a"}}]}`:                                             false,
		`{"format":"dbx-etcd-bundle","version":1,"entries":[{"key":{"encoding":"utf8","data":"a"},"value":{"encoding":"base64","data":"!"}}]}`:    false,
		`[]`: false,
	} {
		if _, err := readBundle([]byte(text)); (err == nil) != want {
			t.Errorf("%s: %v", text, err)
		}
	}
}

func TestValuesAreCheckedByTheirFormat(t *testing.T) {
	good := map[string][]string{
		kvJSON: {"[1]"}, kvBinary: {"AA ==", ""}, "xml": {"<a/>"}, "properties": {"# c\na=1\nb = \\\n  rest of it\nc: 2"}, "kubernetes": {"", "apiVersion: v1\nkind: A\n---\napiVersion: v1\nkind: B"},
		"dockerfile": {"FROM a\nRUN b \\\n  && c\n# d\ncopy e f"}, "nginx": {"a { b; } # }"}, kvPlain: {"anything {"}, "sql": {"selec"},
	}
	bad := map[string][]string{
		kvJSON: {"{", ""}, kvBinary: {"A"}, "xml": {"<a>", "a"}, "properties": {"word", "a=1\\"}, "kubernetes": {"kind: A", "apiVersion: v1\nkind: A\n---\nkind: B"},
		"dockerfile": {"FORM a", "RUN a \\"}, "nginx": {"a {", "} {"},
	}
	for format, texts := range good {
		for _, text := range texts {
			if problem := valueProblem(text, format); problem != "" {
				t.Errorf("%s %q: %s", format, text, problem)
			}
		}
	}
	for format, texts := range bad {
		for _, text := range texts {
			if valueProblem(text, format) == "" {
				t.Errorf("%s %q is taken", format, text)
			}
		}
	}
}

func metricsOf(t *testing.T, text string) *etcdMetrics {
	t.Helper()
	var metrics etcdMetrics
	if err := json.Unmarshal([]byte(text), &metrics); err != nil {
		t.Fatal(err)
	}
	return &metrics
}

func TestRatesOfTheDashboard(t *testing.T) {
	before := metricsOf(t, `{"available":true,"sourceUrl":"a","collectedAtMs":1000,"grpcRequestsTotal":100,"walFsyncDurationSecondsSum":1,"walFsyncDurationSecondsCount":100,"grpcMethodRequestsTotal":{"Put":1,"Range":50}}`)
	now := metricsOf(t, `{"available":true,"sourceUrl":"a","collectedAtMs":3000,"grpcRequestsTotal":150,"walFsyncDurationSecondsSum":1.5,"walFsyncDurationSecondsCount":110,"mvccPutTotal":null,"grpcMethodRequestsTotal":{"Put":21,"Range":54,"Txn":900}}`)
	pair := metricsPair{now, before}
	for what, got := range map[string]string{
		"25.0 /s": pair.rate("grpcRequestsTotal").perSecond(), "50.0 ms": pair.average("walFsyncDuration").milliseconds(), "-": pair.rate("mvccPutTotal").perSecond(),
		"10.0 /s": pair.seriesRate("grpcMethodRequestsTotal", "Put").perSecond(),
	} {
		if got != what {
			t.Errorf("%s, want %s", got, what)
		}
	}
	if got := busiestMethods(pair); !slices.Equal(got, []string{"Put", "Range", "Txn"}) {
		t.Errorf("methods = %v", got)
	}
	// Without a reading before there is no rate, and the average is that since the start.
	first := metricsPair{now: now}
	if first.rate("grpcRequestsTotal").known || first.average("walFsyncDuration").milliseconds() != "13.6 ms" {
		t.Errorf("average = %s", first.average("walFsyncDuration").milliseconds())
	}
	now.texts["sourceUrl"] = "another member"
	if pair.rate("grpcRequestsTotal").known {
		t.Error("the counters of two members were compared")
	}
	if text := (figure{}).bytesPerSecond() + known(1536).bytes() + known(90061).duration(); text != "-1.5 KB1d 1h" {
		t.Errorf("text = %s", text)
	}
}

func TestHealthOfACluster(t *testing.T) {
	member := func(id string, reachable bool) etcdMember {
		return etcdMember{ID: etcdNumber(id), Endpoint: "http://" + id, Reachable: reachable}
	}
	status := etcdStatus{Leader: "1", Members: []etcdMember{member("1", true), member("2", true), member("3", true)}}
	if got := status.health(metricsPair{}); got != clusterHealthy {
		t.Errorf("health = %s", got)
	}
	endpoints, leader := status.endpoints()
	if strings.Join(endpoints, " ") != "http://2 http://3 http://1" || leader != "http://1" {
		t.Errorf("endpoints = %v, leader %s", endpoints, leader)
	}
	status.Members[2].Reachable = false
	if got := status.health(metricsPair{}); got != clusterWarning {
		t.Errorf("health = %s", got)
	}
	status.Alarms = []string{"NOSPACE"}
	if got := status.health(metricsPair{}); got != clusterCritical {
		t.Errorf("health = %s", got)
	}
	if !outdatedAgent(errors.New("Agent RPC error: Unknown method: kv_status")) || outdatedAgent(errors.New("timeout")) {
		t.Error("an old agent is not told from a failure")
	}
}

func TestPermissionsOfOldAgents(t *testing.T) {
	for want, grant := range map[string]keyGrant{
		"all": {Key: utf8Value(""), End: &keyValue{"base64", "AA=="}}, "prefix": {Key: utf8Value("/a"), End: utf8Value("/b")}, "key": {Key: utf8Value("/a"), End: utf8Value("")},
	} {
		if got := grant.resource(); got != want {
			t.Errorf("%s, want %s", got, want)
		}
	}
}
