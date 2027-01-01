package main

import (
	"encoding/json"
	"math"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestNacosNamespacesHaveTheDefaultOneOnce(t *testing.T) {
	found := nacosNamespaces([]nacosNamespace{{ID: "", Name: "public"}, {ID: "dev", Name: "Development"}, {ID: "public", Name: "public"}})
	if len(found) != 2 || found[0].ID != "public" || found[1].ID != "dev" {
		t.Errorf("%+v", found)
	}
}

func TestNacosConsoleAddress(t *testing.T) {
	for _, test := range []struct {
		look nacosLook
		want string
	}{
		{nacosLook{Version: "v2", Address: "http://a:8848"}, "http://a:8848/nacos"},
		{nacosLook{Version: "v2", Address: "http://a:8848", Context: "/prefix/"}, "http://a:8848/prefix"},
		{nacosLook{Version: "v3", Plane: "console", Address: "http://a:8080"}, "http://a:8080"},
		{nacosLook{Version: "v3", Plane: "admin", Address: "http://a:8848"}, ""},
		{nacosLook{Version: "v3", Address: "http://a:8848", Console: "http://a:8080/"}, "http://a:8080"},
		{nacosLook{Implementation: "rnacos", Address: "http://a:8848", RNacosConsole: "http://a:10848/rnacos/"}, "http://a:10848/rnacos"},
		{nacosLook{Implementation: "rnacos", Address: "http://a:8848"}, ""},
		{nacosLook{}, ""},
	} {
		if got := test.look.console(); got != test.want {
			t.Errorf("%+v has %q, want %q", test.look, got, test.want)
		}
	}
}

func TestNacosNames(t *testing.T) {
	for _, test := range [][3]string{
		{"application.yaml", "yaml", "application.yaml"}, {"application", "yml", "application.yaml"}, {"a/b:c", "", "a_b_c.txt"}, {" .hidden ", "json", "hidden.json"}, {"", "text", "nacos-config.txt"},
	} {
		if got := exportedName(test[0], test[1]); got != test[2] {
			t.Errorf("%q is exported as %q, want %q", test[0], got, test[2])
		}
	}
	for name, want := range map[string]string{"a.yml": "yaml", "a.TXT": "text", "a.props": "properties", "json": "json", "a.conf": "", "": ""} {
		if got := formatOfName(name); got != want {
			t.Errorf("%q is %q, want %q", name, got, want)
		}
	}
	for text, want := range map[string]string{
		"": "-", "0": "-", "2026-01-02T03:04:05.678+08:00": "2026-01-02 03:04:05", "2026-01-02 03:04:05": "2026-01-02 03:04:05", "soon": "soon",
		"1700000000": time.Unix(1700000000, 0).Format(time.DateTime), "1700000000123": time.Unix(1700000000, 0).Format(time.DateTime),
	} {
		if got := shownAt(text); got != want {
			t.Errorf("%q shows as %q, want %q", text, got, want)
		}
	}
}

func nacosConnection(s nacosSettings) *connectionConfig {
	c := &connectionConfig{DatabaseType: "nacos"}
	c.keepNacos(s)
	return c
}

func TestCompleteNacos(t *testing.T) {
	on := true
	login := &nacosAuth{Kind: passwordLogin, Username: " nacos ", Password: "p"}
	for name, test := range map[string]struct {
		s       nacosSettings
		failure string
		address string
		context string
		port    int
	}{
		"a pasted address":       {s: nacosSettings{Address: " http://a:8848/nacos/ "}, address: "http://a:8848", context: "/nacos", port: 8848},
		"the usual path":         {s: nacosSettings{Address: "https://a"}, address: "https://a", context: "/nacos", port: 443},
		"a path of its own":      {s: nacosSettings{Address: "http://a", Context: "x"}, address: "http://a", context: "/x", port: 8848},
		"a page of the console":  {s: nacosSettings{Address: "http://a:8080/next/index.html", Version: "v3", Plane: consolePlane}, address: "http://a:8080", port: 8080},
		"version 3":              {s: nacosSettings{Address: "http://a:8848", Version: "v3"}, address: "http://a:8848", context: "/nacos", port: 8848},
		"r-nacos":                {s: nacosSettings{Address: "http://a:8848", Implementation: rNacos}, address: "http://a:8848", context: "/nacos", port: 8848},
		"no address":             {failure: "Nacos management address is required"},
		"no URL":                 {s: nacosSettings{Address: "a:8848"}, failure: "Nacos address must be a valid absolute URL"},
		"a login in the address": {s: nacosSettings{Address: "http://u:p@a"}, failure: "Nacos address must not contain embedded credentials"},
		"the page of r-nacos":    {s: nacosSettings{Address: "http://a:10848/rnacos", Implementation: rNacos}, failure: "The r-nacos primary address must use the Nacos-compatible API, not the independent console URL."},
		"history alone":          {s: nacosSettings{Address: "http://a", Implementation: rNacos, RNacosHistory: &on}, failure: "r-nacos configuration history requires a console URL."},
		"no login to inherit":    {s: nacosSettings{Address: "http://a", Implementation: rNacos, RNacosConsole: "http://a:10848"}, failure: "Primary authentication is None; configure separate console credentials."},
		"no user":                {s: nacosSettings{Address: "http://a", Login: &nacosAuth{Kind: passwordLogin}}, failure: "Nacos username is required"},
		"a wrong metrics URL":    {s: nacosSettings{Address: "http://a", Metrics: customMetrics, MetricsURL: "x"}, failure: "Enter an absolute HTTP or HTTPS Prometheus metrics URL without credentials or a fragment."},
		"a user":                 {s: nacosSettings{Address: "http://a", Login: login}, address: "http://a", context: "/nacos", port: 8848},
	} {
		c := nacosConnection(test.s)
		err := c.completeNacos()
		if test.failure != "" {
			if err == nil || err.Error() != test.failure {
				t.Errorf("%s: %v", name, err)
			}
			continue
		}
		if s := c.nacos(); err != nil || s.Address != test.address || s.Context != test.context || c.Port != test.port || c.Host != "a" {
			t.Errorf("%s: %v, %+v, %s:%d", name, err, s, c.Host, c.Port)
		}
	}
	c := nacosConnection(nacosSettings{Address: "http://a", Login: login, Managed: []string{"x"}})
	if err := c.completeNacos(); err != nil || c.Username != "nacos" || c.Password != "p" || len(c.nacos().Managed) != 1 {
		t.Errorf("a login is stored as %+v, %v", c.nacos(), err)
	}
}

func TestNacosServiceIsAsItWasSent(t *testing.T) {
	half, other := 0.5, 0.5000000001
	request := nacosServiceRequest{Metadata: json.RawMessage(`{"a":1,"b":"x"}`), Threshold: &half}
	detail := nacosServiceDetail{Metadata: json.RawMessage(`{"b":"x","a":1}`), Threshold: &other, Selector: json.RawMessage(`{"type":"none"}`)}
	if !request.has(&detail) {
		t.Error("the same service differs")
	}
	if detail.Metadata = nil; request.has(&detail) {
		t.Error("metadata are missing and not missed")
	}
	if _, err := objectIn("[1]", "Metadata"); err == nil || err.Error() != "Metadata must be a JSON object." {
		t.Errorf("a list is an object: %v", err)
	}
	if object, err := objectIn(" ", "Metadata"); err != nil || string(object) != "{}" {
		t.Errorf("nothing is %s, %v", object, err)
	}
}

func TestNacosInstancesKeepTheirOrder(t *testing.T) {
	instances := []nacosInstance{{IP: "10.0.0.10", Port: 80}, {IP: "10.0.0.9", Port: 90}, {IP: "10.0.0.9", Port: 80, Cluster: "B"}, {IP: "10.0.0.9", Port: 80}}
	var got []string
	for _, i := range shownInstances(instances, "") {
		got = append(got, i.address())
	}
	if want := []string{"10.0.0.9:80 · B", "10.0.0.9:80 · DEFAULT", "10.0.0.9:90 · DEFAULT", "10.0.0.10:80 · DEFAULT"}; !slices.Equal(got, want) {
		t.Errorf("%v", got)
	}
	if only := shownInstances(instances, "B, C"); len(only) != 1 {
		t.Errorf("the cluster has %v", only)
	}
}

func TestNacosPatchKeepsTheRest(t *testing.T) {
	off, weight, two := false, 2.5, 2.0
	instance := nacosInstance{Enabled: &off, Weight: &weight, Metadata: json.RawMessage(`{"a":1}`)}
	patch := nacosInstancePatch{Weight: &two}
	whole := patch.whole(&instance)
	if *whole.Weight != 2 || *whole.Enabled || string(whole.Metadata) != `{"a":1}` {
		t.Errorf("%+v", whole)
	}
	if patch.done(&instance) {
		t.Error("it is done before")
	}
	if patch.apply(&instance); !patch.done(&instance) || *instance.Enabled {
		t.Errorf("%+v", instance)
	}
}

func TestMatchesCSV(t *testing.T) {
	got := matchesCSV([]nacosMatch{{Group: "G", DataID: "=1+1", Line: 3, Snippet: `a "b"`}})
	if want := "\ufeff\"namespace\",\"group\",\"dataId\",\"lineNumber\",\"snippet\"\r\n\"public\",\"G\",\"'=1+1\",\"3\",\"a \"\"b\"\"\"\r\n"; got != want {
		t.Errorf("%q", got)
	}
}

func TestNacosAccess(t *testing.T) {
	var facts nacosAccessFacts
	err := json.Unmarshal([]byte(`{
		"users": [{"username": "ann", "roles": ["a", "b"]}, {"username": "root", "roles": ["ROLE_ADMIN"]}],
		"namespaces": [{"namespace": "", "namespaceShowName": "public"}, {"namespace": "dev", "namespaceShowName": "Development"}],
		"permissions": [
			{"role": "a", "resourceRaw": "dev:*:*", "actionRaw": "r", "parsedScope": {"kind": "namespace", "namespaceId": "dev"}},
			{"role": "b", "resourceRaw": "dev:*:*", "actionRaw": "w", "parsedScope": {"kind": "namespace", "namespaceId": "dev"}},
			{"role": "b", "resourceRaw": "old:*:*", "actionRaw": "r", "parsedScope": {"kind": "namespace", "namespaceId": "old"}},
			{"role": "b", "resourceRaw": "x:y:*", "actionRaw": "r", "parsedScope": {"kind": "custom"}},
			{"role": "c", "resourceRaw": "dev:*:*", "actionRaw": "r"}]}`), &facts)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, grant := range facts.grants(facts.user("ann")) {
		got = append(got, grant.name+" "+grant.action+" "+strings.Join(grant.roles, ","))
	}
	if want := []string{"Development rw a,b", "old (deleted namespace) r b", "x:y:* r b"}; !slices.Equal(got, want) {
		t.Errorf("%q", got)
	}
	if grants := facts.grants(facts.user("root")); len(grants) != 1 || grants[0].action != bothActions {
		t.Errorf("an administrator has %+v", grants)
	}
	if managed, advanced := facts.rules("b"); len(managed) != 2 || len(advanced) != 1 {
		t.Errorf("%+v, %+v", managed, advanced)
	}
}

func TestNacosRoleForm(t *testing.T) {
	yes := nacosCapability{Supported: true}
	form := newRoleForm(editForm, "a")
	form.had, form.members = setOf([]string{"ann"}), setOf([]string{"ann"})
	form.before, form.rules = map[string]string{"dev": "r"}, map[string]string{"dev": "r"}
	if !form.allowed(&nacosAccessing{}, 1, 1) {
		t.Error("a form that changes nothing needs no right")
	}
	if form.rules["dev"] = "rw"; form.allowed(&nacosAccessing{Grant: yes}, 1, 1) || !form.allowed(&nacosAccessing{Grant: yes, Revoke: yes}, 1, 1) {
		t.Error("another action takes the one before away")
	}
	form.rules["dev"] = "r"
	if form.members["bob"] = true; form.allowed(&nacosAccessing{RemoveRole: yes}, 1, 1) || !form.allowed(&nacosAccessing{AssignRole: yes}, 1, 1) {
		t.Error("another member needs the right to assign")
	}
	if form.confirms("ann") != "" {
		t.Error("an ordinary role is confirmed")
	}
	if form.admin = true; form.confirms("ann") != nacosAdmin {
		t.Error("another administrator is not confirmed")
	}
	if form.members["ann"] = false; form.confirms("ann") != "ann" {
		t.Error("to lock oneself out is not confirmed by name")
	}
	if delete(form.rules, "dev"); form.wrong() != "" {
		t.Error("administrators need no rules")
	}
	if form.admin = false; form.wrong() == "" {
		t.Error("a role without rules is fine")
	}
}

func TestNacosSamples(t *testing.T) {
	sample := func(at int64, text string) (s nacosSample) {
		if err := json.Unmarshal([]byte(text), &s); err != nil {
			t.Fatal(err)
		}
		s.at = time.Unix(at, 0)
		return s
	}
	a := sample(0, `{"metrics": {"status": "UP", "cpu": 0.5}, "prometheus": {"source": {"kind": "nacos", "endpoint": "e"}, "traffic": {"httpRequestsTotal": 10, "httpErrorsTotal": 1}}}`)
	b := sample(5, `{"prometheus": {"source": {"kind": "nacos", "endpoint": "e"}, "traffic": {"httpRequestsTotal": 30, "httpErrorsTotal": 6}}}`)
	if a.status != "UP" || a.measure("metrics", "cpu") != 0.5 || !math.IsNaN(b.measure("metrics", "cpu")) {
		t.Errorf("%+v", a)
	}
	if got := rateOf("traffic", "httpRequestsTotal")(&b, &a); got != 4 {
		t.Errorf("%v requests a second", got)
	}
	if got := percentageOf("httpErrorsTotal", "httpRequestsTotal")(&b, &a); got != 25 {
		t.Errorf("%v%% errors", got)
	}
	if got := rateOf("traffic", "httpRequestsTotal")(&a, &b); !math.IsNaN(got) {
		t.Errorf("a counter that was reset grew by %v", got)
	}
	if b.Prometheus.Source.Endpoint = "other"; !math.IsNaN(rateOf("traffic", "httpRequestsTotal")(&b, &a)) {
		t.Error("counters of two servers are compared")
	}
	if percent(0.25) != 25 || percent(40) != 40 || percent(140) != 100 || !math.IsNaN(percent(-1)) {
		t.Error("percents are wrong")
	}
}
