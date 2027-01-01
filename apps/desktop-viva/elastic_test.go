package main

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestElasticSettings(t *testing.T) {
	for _, test := range []struct {
		stored   string
		want     elasticSettings
		complete string
	}{
		{``, elasticSettings{}, ``},
		{`{"mode":"direct","authType":"basic"}`, elasticSettings{}, ``},
		{`{"mode":"kibana","kibanaBasePath":"kibana/s/default/","connectivityCheckDisabled":" Yes "}`,
			elasticSettings{Mode: kibanaProxy, BasePath: "kibana/s/default/", Unchecked: true},
			`{"mode":"kibana","kibanaBasePath":"/kibana/s/default","connectivityCheckDisabled":true}`},
		{`{"kibanaBasePath":"/old","connectivityCheckPath":" get orders/_search\nbody","indexGroupingPattern":" \\d+$ "}`,
			elasticSettings{BasePath: "/old", CheckPath: " get orders/_search\nbody", Grouping: ` \d+$ `},
			`{"connectivityCheckPath":"/orders/_search","indexGroupingPattern":"\\d+$"}`},
		{`{"authType":"apiKey","connectivityCheckPath":"GET /"}`, elasticSettings{Auth: apiKeyAuth, CheckPath: "GET /"}, `{"authType":"apiKey"}`},
	} {
		config := newConfig(kindByProfile("elasticsearch"))
		config.Username, config.Password, config.External = "me", " key ", json.RawMessage(test.stored)
		if got := config.elastic(); got != test.want {
			t.Errorf("%s has the settings %+v", test.stored, got)
		}
		config.completeElastic()
		if string(config.External) != test.complete {
			t.Errorf("%s is completed to %s", test.stored, config.External)
		}
		if keyed := test.want.Auth == apiKeyAuth; keyed != (config.Username == "" && config.Password == "key") {
			t.Errorf("%s leaves the login %q, %q", test.stored, config.Username, config.Password)
		}
	}
}

func TestElasticURLs(t *testing.T) {
	kind := kindByProfile("elasticsearch")
	parsed, err := parseConnectionURL("https://me:p%40w@search.example:9243", kind)
	if err != nil || parsed.kind != kind || parsed.host != "search.example" || parsed.port != 9243 || parsed.password != "p@w" || !parsed.ssl {
		t.Fatalf("the URL is read as %+v, %v", parsed, err)
	}
	config := newConfig(kind)
	parsed.apply(&config)
	if text := connectionURLText(&config, kind, true); text != "https://me:p%40w@search.example:9243" {
		t.Errorf("it is written as %s", text)
	}
	config.setElastic(elasticSettings{Auth: apiKeyAuth})
	if text := connectionURLText(&config, kind, true); text != "https://search.example:9243" {
		t.Errorf("with a key it is %s", text)
	}
}

func TestIndexPatterns(t *testing.T) {
	for _, test := range []struct {
		pattern, index string
		matches        bool
	}{
		{"orders", "orders", true}, {"orders", "orders-1", false}, {"logs-2026.*", "logs-2026.01", true}, {"logs-2026.*", "logs-2026x01", false},
		{"a?c*", "abc", true}, {"a?c*", "ac", false}, {"*", "", true},
	} {
		if indexMatches(test.pattern, test.index) != test.matches {
			t.Errorf("%s is for %s: %v", test.pattern, test.index, !test.matches)
		}
	}
	for name, one := range map[string]bool{"orders-2026.01": true, "订单": true, "Orders": false, ".hidden": false, "logs-*": false, "a/b": false, "": false} {
		if namesOneIndex(name) != one {
			t.Errorf("%q names one index: %v", name, !one)
		}
	}
}

func TestFieldsOfAMapping(t *testing.T) {
	for facts, want := range map[string][]string{
		`{"i":{"mappings":{"dynamic":"strict","properties":{"a":{},"b":{}},"runtime":{"c":{}}}}}`: {"a", "b", "c"},
		`{"i":{"mappings":{}}}`:                                    {},
		`{"i":{"mappings":{"dynamic":false,"_meta":{"x":1}}}}`:     {},
		`{"i":{"mappings":{"_doc":{"properties":{"a":{}}}}}}`:      nil, // a type of a server before 7
		`{"i":{"mappings":{"dynamic":{"properties":{"a":{}}}}}}`:   nil,
		`{"i":{"mappings":{"properties":[]}}}`:                     nil,
		`{"i":{"mappings":{"properties":{}}},"j":{"mappings":{}}}`: nil,
		`{"other":{"mappings":{"properties":{"a":{}}}}}`:           nil,
	} {
		fields := mappedFields(json.RawMessage(facts), "i")
		var names []string
		for name := range fields {
			names = append(names, name)
		}
		slices.Sort(names)
		if (fields == nil) != (want == nil) || !slices.Equal(names, want) {
			t.Errorf("%s has the fields %v", facts, fields)
		}
	}
}

func TestReplicasOfAnIndex(t *testing.T) {
	count := func(settings string) int {
		if n := replicaCount(json.RawMessage(`{"i":{"settings":{"index":`+settings+`}}}`), "i"); n != nil {
			return *n
		}
		return -1
	}
	for settings, want := range map[string]int{
		`{"number_of_replicas":"1"}`: 1, `{"number_of_replicas":0,"auto_expand_replicas":"false"}`: 0, `{"number_of_replicas":"1","auto_expand_replicas":"0-1"}`: -1, `{}`: -1,
		`{"number_of_replicas":"2147483648"}`: -1, `{"number_of_replicas":"-1"}`: -1,
	} {
		if got := count(settings); got != want {
			t.Errorf("%s has %d replicas", settings, got)
		}
	}
}

func TestTheRequestForAnIndex(t *testing.T) {
	form := indexForm{name: "orders-2026", shards: "2", replicas: "0"}
	if problem, ready := form.problem(); problem != "" || !ready || form.request() != "PUT /orders-2026\n{\n  \"settings\": {\n    \"number_of_shards\": 2,\n    \"number_of_replicas\": 0\n  }\n}" {
		t.Errorf("the request is %s", form.request())
	}
	form.fields = []*indexField{{name: "a", kind: "text"}, {name: " b ", kind: "date"}}
	var body struct {
		Mappings struct{ Properties map[string]map[string]string }
	}
	_, text, _ := strings.Cut(form.request(), "\n")
	if err := json.Unmarshal([]byte(text), &body); err != nil || body.Mappings.Properties["b"]["type"] != "date" || len(body.Mappings.Properties) != 2 {
		t.Errorf("the request is %s: %v", text, err)
	}
	form.fields[1].name = "a "
	if problem, ready := form.problem(); problem == "" || ready {
		t.Error("two fields have the same name")
	}
}

func TestIndicesInTheTree(t *testing.T) {
	answers := map[string]string{
		"tree.profile": `{}`,
		"tree.objects": `{"objects":[{"name":"logs-1","kind":"COLLECTION","tableType":"SEARCH_INDEX","aliases":["Newest"]},{"name":"orders","kind":"COLLECTION","tableType":"SEARCH_INDEX"}]}`,
	}
	call := func(method string, _, result any) error { return json.Unmarshal([]byte(answers[method]), result) }
	tree := newSidebarTree(call, func(work func() func()) { work()() }, func() {}, func() {})
	connections := []connection{{ID: "e", Name: "Search", DatabaseType: "elasticsearch"}}
	tree.follow(connections)
	s := &sidebar{workspace: &workspace{connections: connections}, contents: tree}
	tree.below = s.below
	expect(t, s.arrangedRows(), "+Search\n")
	tree.open(tree.roots[0], nil)
	all := "-Search\n  Search indexes in this connection...\n  logs-1\n  orders\n"
	expect(t, s.arrangedRows(), all)
	if index := tree.roots[0].children[0]; index.at.Database != elasticPlace || index.branch() {
		t.Errorf("the index is in %q", index.at.Database)
	}
	s.indices["e"].query = "newest"
	expect(t, s.arrangedRows(), "-Search\n  Search indexes in this connection...\n  logs-1\n")
	s.indices["e"].query = ""
	pin, _ := s.pinOf(tree.roots[0].children[1])
	s.groups.pins = []string{pin.key()}
	expect(t, s.arrangedRows(), "-Search\n  Search indexes in this connection...\n  orders\n  logs-1\n")
}
