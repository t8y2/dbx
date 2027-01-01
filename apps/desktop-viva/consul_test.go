package main

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestConsulSettingsOfAnOlderConnection(t *testing.T) {
	s := readConsul([]byte(`{"server_addr": "http://a:8500", "consulDatacenter": "dc2", "namespace": "new", "consul_namespace": "old", "consistency": "odd", "agent_target": {"node": "n", "address": "a"}}`))
	if s.Address != "http://a:8500" || s.Datacenter != "dc2" || s.Namespace != "new" || s.Consistency != "default" || s.Target.Node != "n" {
		t.Errorf("%+v", s)
	}
}

func TestConsulAgentIsWrittenToDirectly(t *testing.T) {
	to := func(address, node, own string) consulSettings {
		return consulSettings{Address: address, Target: &consulTarget{node, own}}
	}
	tunnelled := to("http://127.0.0.1:8500", "one", "127.0.0.1")
	tunnelled.Tunnelled = true
	for name, test := range map[string]struct {
		settings consulSettings
		readOnly bool
		node     string
		why      string // what the reason begins with, or "" when it can be written to
	}{
		"the agent":       {settings: to("http://127.0.0.1:8500", "one", "127.0.0.1"), node: "one"},
		"this machine":    {settings: to("http://localhost:8500", "one", "127.0.0.1"), node: "one"},
		"version 6":       {settings: to("http://[::1]:8500", "one", "localhost"), node: "one"},
		"read-only":       {settings: to("http://127.0.0.1:8500", "one", "127.0.0.1"), readOnly: true, node: "one", why: "This connection is read-only"},
		"a tunnel":        {settings: tunnelled, node: "one", why: "Agent writes are unavailable through"},
		"no target":       {settings: to("http://127.0.0.1:8500", "", ""), node: "one", why: "Edit the connection"},
		"a name":          {settings: to("http://consul:8500", "one", "consul"), node: "one", why: "Agent writes require a direct IP"},
		"another address": {settings: to("http://10.0.0.1:8500", "one", "10.0.0.2"), node: "one", why: "The Agent target address"},
		"nobody answers":  {settings: to("http://127.0.0.1:8500", "one", "127.0.0.1"), why: "Unable to read"},
		"another agent":   {settings: to("http://127.0.0.1:8500", "one", "127.0.0.1"), node: "two", why: "The configured target node"},
	} {
		why := test.settings.writeBlocked(test.readOnly, test.node)
		if (why == "") != (test.why == "") || !strings.HasPrefix(why, test.why) {
			t.Errorf("%s: %q", name, why)
		}
	}
}

func TestCompleteConsul(t *testing.T) {
	for name, test := range map[string]struct {
		settings consulSettings
		failure  string
		host     string
		port     int
		secure   bool
	}{
		"an address":         {settings: consulSettings{Address: " http://a:8501/ "}, host: "a", port: 8501},
		"no port":            {settings: consulSettings{Address: "http://a"}, host: "a", port: 8500},
		"encrypted":          {settings: consulSettings{Address: "https://a/consul"}, host: "a", port: 443, secure: true},
		"no address":         {settings: consulSettings{}, failure: "Enter an absolute HTTP"},
		"a login":            {settings: consulSettings{Address: "http://u:p@a"}, failure: "Enter an absolute HTTP"},
		"half a target":      {settings: consulSettings{Address: "http://a", Target: &consulTarget{Node: "n"}}, failure: "Agent target node and direct"},
		"a target elsewhere": {settings: consulSettings{Address: "http://a", Target: &consulTarget{"n", "b"}}, failure: "Agent direct address must match"},
	} {
		c := &connectionConfig{DatabaseType: "consul"}
		c.keepConsul(test.settings)
		err := c.completeConsul()
		if test.failure != "" {
			if err == nil || !strings.HasPrefix(err.Error(), test.failure) {
				t.Errorf("%s: %v", name, err)
			}
			continue
		}
		if err != nil || c.Host != test.host || c.Port != test.port || c.SSL != test.secure {
			t.Errorf("%s: %v, %s:%d, %v", name, err, c.Host, c.Port, c.SSL)
		}
	}
}

func TestNextConsulIndex(t *testing.T) {
	for _, test := range [][3]string{{"", "7", "7"}, {"7", "9", "9"}, {"9", "7", "1"}, {"9", "0", "1"}, {"9", "", "1"}, {"18446744073709551614", "18446744073709551615", "18446744073709551615"}} {
		if got := nextConsulIndex(test[0], test[1]); got != test[2] {
			t.Errorf("after %s, %s is %s", test[0], test[1], got)
		}
	}
}

func TestFoldersOfConsul(t *testing.T) {
	nodes := folderNodes(keyListing{Keys: []keySummary{{Key: "a/b"}, {Key: "a/c/"}, {Key: "a/"}}})
	var got []string
	for _, node := range nodes {
		kind := "key"
		if node.branch {
			kind = "folder"
		}
		got = append(got, kind+" "+node.label)
	}
	if want := "folder a, folder c, key b"; strings.Join(got, ", ") != want {
		t.Errorf("%q", got)
	}
	empty := &kvNode{path: "a/c/", branch: true}
	if empty.fill(&consulServer, inside{own: &keySummary{Key: "a/c/"}}, false); empty.branch || empty.key == nil {
		t.Error("a folder without keys in it is no key")
	}
	if empty.fill(&consulServer, inside{keyListing: keyListing{Filtered: true}}, false); !empty.branch {
		t.Error("a folder whose keys may not be seen is gone")
	}
}

func TestPathsOfKeys(t *testing.T) {
	for _, test := range []struct {
		server             *keyServer
		text, clean, above string
	}{
		{&consulServer, " /app/orders/url ", "app/orders/url", "app/orders/"}, {&consulServer, "app/orders/", "app/orders/", "app/"}, {&consulServer, "app", "app", ""},
		{&zooKeeperServer, "app//orders/", "/app/orders", "/app"}, {&etcdServer, " /app ", "/app", "/"},
	} {
		clean := test.server.clean(test.text)
		if above := test.server.parent(clean); clean != test.clean || above != test.above {
			t.Errorf("%q is %q in %q", test.text, clean, above)
		}
	}
}

func TestConsulBundle(t *testing.T) {
	var into consulTransfer
	if err := into.take([]byte(`{"format": "dbx-consul-kv-bundle", "version": 1, "source": {"datacenter": "dc1"}, "entries": [{}, {}]}`)); err != nil || into.count != 2 || into.from.Datacenter != "dc1" {
		t.Errorf("%v, %+v", err, into)
	}
	for _, text := range []string{"", "{}", `{"format": "dbx-etcd-bundle", "version": 1, "entries": []}`, `{"format": "dbx-consul-kv-bundle", "version": 2, "entries": []}`, `{"format": "dbx-consul-kv-bundle", "version": 1}`} {
		if into.take([]byte(text)) == nil {
			t.Errorf("%q is a bundle", text)
		}
	}
}

func TestConsulChecks(t *testing.T) {
	for name, test := range map[string]struct {
		check       consulCheck
		state, sort string
	}{
		"of an agent":    {consulCheck{Status: "passing", Type: "ttl"}, consulPassing, consulTTL},
		"defined":        {consulCheck{Status: "Critical", Definition: []byte(`{"HTTP": "http://a"}`), Service: "a"}, consulCritical, "http"},
		"in maintenance": {consulCheck{Status: "critical", Type: "ttl", Paused: true}, consulPaused, consulPaused},
		"of a service":   {consulCheck{Service: "a", Definition: []byte(`{}`)}, "unknown", "service"},
		"of a node":      {consulCheck{}, "unknown", "node"},
	} {
		if state, sort := test.check.state(), test.check.sort(); state != test.state || sort != test.sort {
			t.Errorf("%s: %s %s", name, state, sort)
		}
	}
	h := consulHealth{status: consulAny, sort: consulAny}
	node := consulCheck{Node: "n", ID: "serfHealth"}
	h.takeInstances([]consulHealthy{{Checks: []consulCheck{node, {Node: "n", ID: "a"}}}, {Checks: []consulCheck{node, {Node: "n", ID: "b"}}}})
	if len(h.found(h.checks)) != 3 {
		t.Errorf("the check of the node is there more than once: %v", h.checks)
	}
}

func TestConsulSessionForm(t *testing.T) {
	for _, test := range []struct {
		ttl, delay string
		ok         bool
	}{{"", "", true}, {"30s", "15s", true}, {"1h30m", "0s", true}, {"9s", "15s", false}, {"25h", "15s", false}, {"30", "15s", false}, {"-30s", "15s", false}, {"30s", "61s", false}} {
		f := newConsulSessionForm()
		f.ttl, f.delay = test.ttl, test.delay
		if problem := f.problem(); (problem == "") != test.ok {
			t.Errorf("%+v: %q", test, problem)
		}
	}
	f := consulSessionForm{nodeChecks: " serfHealth, ,b", serviceChecks: "a@team, b"}
	request := f.request()
	if !slices.Equal(request["nodeChecks"].([]string), []string{"serfHealth", "b"}) || request["ttl"] != nil ||
		!slices.Equal(request["serviceChecks"].([]consulServiceCheck), []consulServiceCheck{{"a", "team"}, {"b", ""}}) {
		t.Errorf("%+v", request)
	}
}

func TestConsulSessionIsRenewedInTime(t *testing.T) {
	for ttl, in := range map[string]time.Duration{"10s": 5 * time.Second, "3600s": 30 * time.Second, "1s": time.Second, "": 10 * time.Second} {
		if got := renewConsulIn(ttl); got != in {
			t.Errorf("%s: %s", ttl, got)
		}
	}
}

func TestConsulLockOfAnotherIsLeftAlone(t *testing.T) {
	held := func(by string) *keyReply {
		return &keyReply{Found: true, Facts: &keyFacts{Session: &by}}
	}
	for name, test := range map[string]struct {
		seen *keyReply
		free bool
		ok   bool
	}{
		"take a new key":   {seen: &keyReply{}, ok: true},
		"take a free key":  {seen: held(""), ok: true},
		"take one's own":   {seen: held("me"), ok: true},
		"take another's":   {seen: held("you")},
		"free one's own":   {seen: held("me"), free: true, ok: true},
		"free another's":   {seen: held("you"), free: true},
		"free a free key":  {seen: held(""), free: true},
		"free what is not": {seen: &keyReply{}, free: true},
	} {
		lock := consulLock{session: "me", seen: test.seen}
		if why := lock.why(test.free); (why == "") != test.ok {
			t.Errorf("%s: %q", name, why)
		}
	}
}

func TestConsulChainIsFollowedFromItsStart(t *testing.T) {
	chain := consulChain{Start: "router", Nodes: map[string]json.RawMessage{
		"a lone one": []byte(`{}`),
		"end":        []byte(`{"Type": "resolver"}`),
		"router":     []byte(`{"Type": "router", "Routes": [{"NextNode": "split"}, {"NextNode": "end"}, {"NextNode": "elsewhere"}]}`),
		"split":      []byte(`{"Type": "splitter", "Splits": [{"NextNode": "end"}, {"NextNode": "router"}]}`),
	}}
	var told []string
	for _, step := range chain.steps() {
		told = append(told, fmt.Sprint(step.depth, " ", step.id, " ", step.sort, " ", len(step.next)))
	}
	if want := []string{"0 router router 3", "1 split splitter 2", "1 end resolver 0", "0 a lone one node 0"}; !slices.Equal(told, want) {
		t.Errorf("%q", told)
	}
}

func TestSecretOfATokenIsTakenOut(t *testing.T) {
	for text, want := range map[string][2]string{
		`{"B": 1, "SecretID": "s", "A": {"SecretID": 2}}`: {`{"B":1,"A":{"SecretID": 2}}`, "s"},
		`{"SecretID": "s"}`: {`{}`, "s"},
		`{"B": 1}`:          {`{"B": 1}`, ""},
		`null`:              {`null`, ""},
	} {
		if rest, secret := withoutField([]byte(text), "SecretID"); string(rest) != want[0] || secret != want[1] {
			t.Errorf("%s: %s %q", text, rest, secret)
		}
	}
}

func TestConsulEventThatCanBeSent(t *testing.T) {
	for _, test := range []struct {
		event consulFired
		ok    bool
	}{{consulFired{name: "deploy"}, true}, {consulFired{name: " "}, false}, {consulFired{name: "_own"}, false}, {consulFired{name: "a", payload: strings.Repeat("é", 51)}, false}, {consulFired{name: "a", payload: strings.Repeat("a", 100)}, true}} {
		if test.event.ready() != test.ok {
			t.Errorf("%+v", test.event)
		}
	}
}
