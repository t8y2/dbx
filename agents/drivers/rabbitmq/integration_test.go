package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestRabbitMQIntegration(t *testing.T) {
	if os.Getenv("RABBITMQ_INTEGRATION") != "1" {
		t.Skip("set RABBITMQ_INTEGRATION=1 to run against a real RabbitMQ broker")
	}
	host := envOrDefault("RABBITMQ_HOST", "127.0.0.1")
	amqpPort := envIntOrDefault(t, "RABBITMQ_PORT", 5672)
	managementPort := envIntOrDefault(t, "RABBITMQ_MANAGEMENT_PORT", 15672)
	username := envOrDefault("RABBITMQ_USERNAME", "dbx")
	password := envOrDefault("RABBITMQ_PASSWORD", "dbx-password")
	connection := jsonObject{
		"addresses": host,
		"port":      amqpPort,
		"username":  username,
		"password":  password,
		"properties": jsonObject{
			"management_port": managementPort,
		},
	}
	service := newServer()
	if _, err := service.connect(connection); err != nil {
		t.Fatal(err)
	}
	defer service.closeClients()

	probe, err := service.testConnection(connection)
	if err != nil {
		t.Fatal(err)
	}
	if probe.(jsonObject)["ok"] != true || probe.(jsonObject)["serverVersion"] == nil {
		t.Fatalf("unexpected probe %#v", probe)
	}
	badConnection := deepCopyObject(connection)
	badConnection["password"] = "definitely-wrong-password"
	if _, err := service.testConnection(badConnection); err == nil {
		t.Fatal("expected invalid credentials to fail")
	} else if !strings.Contains(normalizeErrorMessage(err), "authentication failed") {
		t.Fatalf("authentication error lost its actionable hint: %v", err)
	}

	suffix := fmt.Sprintf("%d", time.Now().UnixNano())
	vhost := "dbx-go-" + suffix
	queue := "queue-" + suffix
	exchange := "exchange-" + suffix
	policy := "policy-" + suffix
	user := "user-" + suffix

	defer managementSend(connection, "DELETE", "/api/users/"+urlEncodePathSegment(user), nil)
	defer managementSend(connection, "DELETE", "/api/vhosts/"+urlEncodeVhost(vhost), nil)

	if _, err := service.createNamespace(jsonObject{"namespace": vhost}); err != nil {
		t.Fatal(err)
	}
	if _, err := service.grantPermission(jsonObject{
		"user": username, "virtual_host": vhost, "configure": ".*", "write": ".*", "read": ".*",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := service.getTopicStats(jsonObject{"topic": "missing-" + suffix, "virtual_host": vhost}); err == nil {
		t.Fatal("expected missing queue lookup to fail")
	} else if !strings.Contains(normalizeErrorMessage(err), "was not found") {
		t.Fatalf("unexpected missing queue error: %v", err)
	}
	if _, err := service.createTopic(jsonObject{"topic": queue, "virtual_host": vhost, "durable": true}); err != nil {
		t.Fatalf("channel did not recover after a broker-forced close: %v", err)
	}
	if _, err := service.createExchange(jsonObject{
		"name": exchange, "type": "topic", "virtual_host": vhost, "durable": true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := service.bind(jsonObject{
		"source": exchange, "destination": queue, "destinationType": "queue", "routingKey": "orders.*", "virtual_host": vhost,
	}); err != nil {
		t.Fatal(err)
	}
	payload := "RabbitMQ Go Agent 世界"
	if _, err := service.sendMessage(jsonObject{
		"topic": queue, "exchange": exchange, "routingKey": "orders.created", "virtual_host": vhost,
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte(payload)),
		"headers":       jsonObject{"source": "integration", "attempt": 1},
	}); err != nil {
		t.Fatal(err)
	}

	peeked, err := service.peekMessages(jsonObject{"topic": queue, "virtual_host": vhost, "offset": 0, "count": 10})
	if err != nil {
		t.Fatal(err)
	}
	messages := peeked.(jsonObject)["messages"].([]jsonObject)
	if len(messages) != 1 || messages[0]["payloadText"] != payload || messages[0]["routingKey"] != "orders.created" {
		t.Fatalf("unexpected messages %#v", messages)
	}

	var stats any
	statsDeadline := time.Now().Add(10 * time.Second)
	for {
		stats, err = service.getTopicStats(jsonObject{"topic": queue, "virtual_host": vhost})
		if err == nil && stats.(jsonObject)["totalMessages"] == int64(1) {
			break
		}
		if time.Now().After(statsDeadline) {
			if err != nil {
				t.Fatal(err)
			}
			t.Fatalf("unexpected stats %#v", stats)
		}
		time.Sleep(250 * time.Millisecond)
	}
	config, err := service.getTopicConfig(jsonObject{"topic": queue, "virtual_host": vhost})
	if err != nil {
		t.Fatal(err)
	}
	if config.(jsonObject)["configs"].(jsonObject)["durable"] != true {
		t.Fatalf("unexpected config %#v", config)
	}
	consumers, err := service.listConsumers(jsonObject{"topic": queue, "virtual_host": vhost})
	if err != nil || len(consumers.(jsonObject)["consumers"].([]jsonObject)) != 0 {
		t.Fatalf("unexpected consumers %#v, %v", consumers, err)
	}

	topics, err := service.listTopics(jsonObject{"virtual_host": vhost})
	if err != nil || !containsNamedItem(topics.(jsonObject)["topics"].([]jsonObject), queue) {
		t.Fatalf("unexpected topics %#v, %v", topics, err)
	}
	exchanges, err := service.listExchanges(jsonObject{"virtual_host": vhost})
	if err != nil || !containsNamedItem(exchanges.(jsonObject)["exchanges"].([]jsonObject), exchange) {
		t.Fatalf("unexpected exchanges %#v, %v", exchanges, err)
	}
	bindings, err := service.listBindings(jsonObject{"virtual_host": vhost, "queue": queue})
	if err != nil || len(bindings.(jsonObject)["bindings"].([]jsonObject)) == 0 {
		t.Fatalf("unexpected bindings %#v, %v", bindings, err)
	}

	t.Run("argument types", func(t *testing.T) { testArgumentTypes(t, service, connection, vhost) })
	t.Run("move from an active queue", func(t *testing.T) { testMoveFromActiveQueue(t, service, connection, vhost) })
	t.Run("exact names", func(t *testing.T) { testExactNames(t, service, vhost) })

	if _, err := service.setPolicy(jsonObject{
		"virtual_host": vhost, "name": policy, "pattern": "^" + queue + "$", "applyTo": "queues",
		"definition": jsonObject{"max-length": 1000},
	}); err != nil {
		t.Fatal(err)
	}
	policies, err := service.listPolicies(jsonObject{"virtual_host": vhost})
	if err != nil || !containsNamedItem(policies.(jsonObject)["policies"].([]jsonObject), policy) {
		t.Fatalf("unexpected policies %#v, %v", policies, err)
	}
	if _, err := service.deletePolicy(jsonObject{"virtual_host": vhost, "name": policy}); err != nil {
		t.Fatal(err)
	}

	if _, err := service.createUser(jsonObject{"name": user, "password": "temporary-password", "tags": []any{"management", "monitoring"}}); err != nil {
		t.Fatal(err)
	}
	users, err := service.listUsers(jsonObject{})
	if err != nil || !containsNamedItem(users.(jsonObject)["users"].([]jsonObject), user) {
		t.Fatalf("unexpected users %#v, %v", users, err)
	}
	tags := ""
	for _, listed := range users.(jsonObject)["users"].([]jsonObject) {
		if listed["name"] == user {
			tags = strings.Join(listed["tags"].([]string), "|")
		}
	}
	if tags != "management|monitoring" {
		t.Fatalf("the tags of the user are %q", tags)
	}
	if _, err := service.grantPermission(jsonObject{"user": user, "virtual_host": vhost}); err != nil {
		t.Fatal(err)
	}
	t.Run("separate management account", func(t *testing.T) {
		// The business account can use AMQP but has no management tag.
		business := "sender-" + suffix
		if _, err := service.createUser(jsonObject{"name": business, "password": "sender-password", "tags": []any{}}); err != nil {
			t.Fatal(err)
		}
		defer managementSend(connection, "DELETE", "/api/users/"+urlEncodePathSegment(business), nil)
		if _, err := service.grantPermission(jsonObject{"user": business, "virtual_host": vhost}); err != nil {
			t.Fatal(err)
		}
		config := deepCopyObject(connection)
		config["virtual_host"] = vhost
		config["username"], config["password"] = business, "sender-password"
		config["management_auth"] = jsonObject{"username": user, "password": "temporary-password"}
		client := newServer()
		defer client.closeClients()
		if _, err := client.testEndpoints(config); err != nil {
			t.Fatal(err)
		}
		if _, err := client.connect(config); err != nil {
			t.Fatal(err)
		}
		topics, err := client.listTopics(jsonObject{})
		if err != nil || !containsNamedItem(topics.(jsonObject)["topics"].([]jsonObject), queue) {
			t.Fatalf("cannot list queues with management account: %v", err)
		}
		badAMQP := deepCopyObject(config)
		badAMQP["password"] = "wrong"
		if _, err := client.testEndpoints(badAMQP); err == nil || !strings.Contains(err.Error(), "Management API: OK") {
			t.Fatalf("AMQP rejection hid valid management login: %v", err)
		}
		badManagement := deepCopyObject(config)
		badManagement["management_auth"] = jsonObject{"username": business, "password": "sender-password"}
		if _, err := client.testEndpoints(badManagement); err == nil || !strings.Contains(err.Error(), "AMQP: OK") {
			t.Fatalf("management rejection hid valid AMQP login: %v", err)
		}
	})
	permissions, err := service.listPermissions(jsonObject{"user": user, "virtual_host": vhost})
	if err != nil || len(permissions.(jsonObject)["permissions"].([]jsonObject)) != 1 {
		t.Fatalf("unexpected permissions %#v, %v", permissions, err)
	}
	if _, err := service.revokePermission(jsonObject{"user": user, "virtual_host": vhost}); err != nil {
		t.Fatal(err)
	}
	if _, err := service.deleteUser(jsonObject{"name": user}); err != nil {
		t.Fatal(err)
	}

	namespaces, err := service.listNamespaces(jsonObject{})
	if err != nil || !containsNamedItem(namespaces.(jsonObject)["namespaces"].([]jsonObject), vhost) {
		t.Fatalf("unexpected namespaces %#v, %v", namespaces, err)
	}
	connections, err := service.listClientConnections(jsonObject{"all_vhosts": true})
	if err != nil || len(connections.(jsonObject)["connections"].([]jsonObject)) == 0 {
		t.Fatalf("unexpected connections %#v, %v", connections, err)
	}
	channels, err := service.listClientChannels(jsonObject{"all_vhosts": true})
	if err != nil || len(channels.(jsonObject)["channels"].([]jsonObject)) == 0 {
		t.Fatalf("unexpected channels %#v, %v", channels, err)
	}
	if _, err := service.getOverview(jsonObject{}); err != nil {
		t.Fatal(err)
	}
	nodes, err := service.listNodes(jsonObject{})
	if err != nil || len(nodes.(jsonObject)["nodes"].([]jsonObject)) == 0 {
		t.Fatalf("unexpected nodes %#v, %v", nodes, err)
	}
	cluster, err := service.describeCluster(jsonObject{})
	if err != nil || cluster.(jsonObject)["version"] == nil {
		t.Fatalf("unexpected cluster %#v, %v", cluster, err)
	}

	purged, err := service.purgeQueue(jsonObject{"topic": queue, "virtual_host": vhost})
	if err != nil || purged.(jsonObject)["purged"] != 1 {
		t.Fatalf("unexpected purge %#v, %v", purged, err)
	}
	if _, err := service.unbind(jsonObject{
		"source": exchange, "destination": queue, "destinationType": "queue", "routingKey": "orders.*", "virtual_host": vhost,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := service.deleteTopic(jsonObject{"topic": queue, "virtual_host": vhost}); err != nil {
		t.Fatal(err)
	}
	if _, err := service.deleteExchange(jsonObject{"name": exchange, "virtual_host": vhost}); err != nil {
		t.Fatal(err)
	}
	if client := service.vhostClients[vhost]; client != nil {
		client.close()
		delete(service.vhostClients, vhost)
	}
	if _, err := service.deleteNamespace(jsonObject{"namespace": vhost}); err != nil {
		t.Fatal(err)
	}
}

// testArgumentTypes sends every supported argument type through AMQP and reads
// it back from the broker.
func testArgumentTypes(t *testing.T, service *server, connection jsonObject, vhost string) {
	const arguments = `{
		"text":"a", "flag":true, "integer":9007199254740993, "negative":-5, "float":1.5, "exponent":2.5e-3, "whole":1.0,
		"array":[1, 2.5, "x", false, [3], {"deep":0.25}], "table":{"inner":{"list":["y", {"b":true}]}}
	}`
	call := func(method, params string) error {
		object := mustObject(t, params)
		object["virtual_host"] = vhost
		_, _, err := service.dispatch(method, object)
		return err
	}
	binding := `{"source":"typed", "destination":"typed", "destinationType":"queue", "routingKey":"", "arguments":` + arguments + `}`
	for _, step := range []struct{ method, params string }{
		{"mq_create_exchange", `{"name":"typed", "type":"headers"}`},
		{"mq_create_topic", `{"name":"typed", "configs":` + arguments + `}`},
		{"mq_bind", binding},
	} {
		if err := call(step.method, step.params); err != nil {
			t.Fatalf("%s: %v", step.method, err)
		}
	}
	sameJSON := func(name string, actual any) {
		t.Helper()
		// Compare values, because the broker may format a float differently.
		var got, want any
		encoded, err := json.Marshal(actual)
		if err != nil {
			t.Fatal(err)
		}
		if json.Unmarshal(encoded, &got) != nil || json.Unmarshal([]byte(arguments), &want) != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("%s arguments changed: %s", name, encoded)
		}
		for _, exact := range []string{`"integer":9007199254740993`, `"whole":1.0`} {
			if !strings.Contains(string(encoded), exact) {
				t.Fatalf("%s lost %s: %s", name, exact, encoded)
			}
		}
	}
	queue, err := managementGet(connection, "/api/queues/"+urlEncodeVhost(vhost)+"/typed")
	if err != nil {
		t.Fatal(err)
	}
	declared := queue.(map[string]any)["arguments"].(map[string]any)
	delete(declared, "x-queue-type") // added by recent brokers
	sameJSON("queue", declared)
	listBindings := func() []jsonObject {
		listed, err := service.listBindings(jsonObject{"virtual_host": vhost, "exchange": "typed"})
		if err != nil {
			t.Fatal(err)
		}
		return listed.(jsonObject)["bindings"].([]jsonObject)
	}
	bindings := listBindings()
	if len(bindings) != 1 {
		t.Fatalf("unexpected bindings %#v", bindings)
	}
	sameJSON("binding", bindings[0]["arguments"])

	// Unsupported values fail before anything is written.
	for _, value := range []string{`9223372036854775808`, `1e400`, `[1e400]`, `{"a":{"b":9223372036854775808}}`} {
		bad := `{"ok":1, "bad":` + value + `}`
		if err := call("mq_create_topic", `{"name":"rejected", "configs":`+bad+`}`); err == nil || !strings.Contains(err.Error(), "argument 'bad'") {
			t.Fatalf("queue argument %s was not rejected: %v", value, err)
		}
		if err := call("mq_bind", `{"source":"typed", "destination":"typed", "destinationType":"queue", "arguments":`+bad+`}`); err == nil {
			t.Fatalf("binding argument %s was not rejected", value)
		}
	}
	unordered := `{"source":"typed", "destination":"typed", "destinationType":"queue", "arguments":{"t":{"a":1, "b":2}}}`
	if err := call("mq_bind", unordered); err == nil || !strings.Contains(err.Error(), "only one key") {
		t.Fatalf("a binding that cannot be removed was not rejected: %v", err)
	}
	if err := call("mq_create_topic", `{"name":"table", "configs":{"t":{"a":1, "b":2.5}}}`); err != nil {
		t.Fatal(err)
	}
	if _, err := managementGet(connection, "/api/queues/"+urlEncodeVhost(vhost)+"/rejected"); err == nil {
		t.Fatal("a rejected queue was created")
	}
	if remaining := listBindings(); len(remaining) != 1 {
		t.Fatalf("a rejected binding was created: %#v", remaining)
	}

	// The listed arguments identify the binding again.
	listed, _ := json.Marshal(bindings[0])
	if err := call("mq_unbind", string(listed)); err != nil {
		t.Fatal(err)
	}
	if remaining := listBindings(); len(remaining) != 0 {
		t.Fatalf("the binding was not removed: %#v", remaining)
	}

	// null is AMQP void: a headers binding with it matches any value.
	present := `{"source":"typed", "destination":"typed", "destinationType":"queue", "arguments":{"tenant":null}}`
	if err := call("mq_bind", present); err != nil {
		t.Fatal(err)
	}
	for _, header := range []string{"tenant", "other"} {
		if _, err := service.sendMessage(jsonObject{
			"topic": "typed", "exchange": "typed", "routingKey": "", "virtual_host": vhost, "headers": jsonObject{header: "a"},
		}); err != nil {
			t.Fatal(err)
		}
	}
	if purged, err := service.purgeQueue(jsonObject{"topic": "typed", "virtual_host": vhost}); err != nil || purged.(jsonObject)["purged"] != 1 {
		t.Fatalf("a null argument did not match by presence: %#v, %v", purged, err)
	}
	if err := call("mq_unbind", present); err != nil {
		t.Fatal(err)
	}
	if remaining := listBindings(); len(remaining) != 0 {
		t.Fatalf("the null binding was not removed: %#v", remaining)
	}
}

// testMoveFromActiveQueue changes the source queue after the agent counted it
// and before RabbitMQ creates the shovel. The broker's own count decides.
func testMoveFromActiveQueue(t *testing.T, service *server, connection jsonObject, vhost string) {
	if _, err := managementGet(connection, "/api/shovels"); err != nil {
		t.Skip("the broker has no rabbitmq_shovel_management plugin")
	}
	channel, err := service.channelFor(jsonObject{"virtual_host": vhost})
	if err != nil {
		t.Fatal(err)
	}
	count := func(queue string) int {
		t.Helper()
		info, err := channel.QueueDeclarePassive(queue, true, false, false, false, nil)
		if err != nil {
			t.Fatal(err)
		}
		return info.Messages
	}
	waitFor := func(what string, done func() bool) {
		t.Helper()
		for deadline := time.Now().Add(20 * time.Second); !done(); time.Sleep(100 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for %s", what)
			}
		}
	}
	publish := func(queue string, messages int) {
		t.Helper()
		want := count(queue) + messages
		for index := 0; index < messages; index++ {
			if _, err := service.sendMessage(jsonObject{"topic": queue, "virtual_host": vhost, "payloadBase64": "bQ=="}); err != nil {
				t.Fatal(err)
			}
		}
		waitFor("published messages", func() bool { return count(queue) == want })
	}
	for name, test := range map[string]struct {
		change func(source string)
		moved  int
	}{
		"unchanged": {func(string) {}, 3},
		"published": {func(source string) { publish(source, 2) }, 5},
		"consumed": {func(source string) {
			if _, ok, err := channel.Get(source, true); !ok || err != nil {
				t.Fatalf("no message to consume: %v", err)
			}
		}, 2},
		"emptied": {func(source string) {
			if _, err := channel.QueuePurge(source, false); err != nil {
				t.Fatal(err)
			}
		}, 0},
	} {
		source, destination := "from-"+name, "to-"+name
		for _, queue := range []string{source, destination} {
			if _, err := service.createTopic(jsonObject{"name": queue, "virtual_host": vhost}); err != nil {
				t.Fatal(err)
			}
		}
		publish(source, 3)

		baseURLs, err := managementBaseURLs(connection)
		if err != nil {
			t.Fatal(err)
		}
		target, err := url.Parse(baseURLs[0])
		if err != nil {
			t.Fatal(err)
		}
		forward := httputil.NewSingleHostReverseProxy(target)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPut {
				test.change(source)
			}
			forward.ServeHTTP(w, r)
		}))
		proxied := deepCopyObject(connection)
		proxied["management_url"] = proxy.URL
		result, err := service.moveMessages(jsonObject{
			"connection": proxied, "source": source, "destination": destination, "virtual_host": vhost,
		})
		proxy.Close()
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if before := result.(jsonObject)["readyMessagesBeforeStart"]; before != int64(3) {
			t.Fatalf("%s: unexpected count before the start: %#v", name, before)
		}
		shovel := "/api/parameters/shovel/" + urlEncodeVhost(vhost) + "/" + stringOrEmpty(result.(jsonObject), "shovel")
		waitFor(name+" shovel to finish", func() bool {
			_, err := managementGet(connection, shovel)
			return err != nil
		})
		if moved, left := count(destination), count(source); moved != test.moved || left != 0 {
			t.Fatalf("%s: moved %d and left %d messages, want %d and 0", name, moved, left, test.moved)
		}
	}
}

// testExactNames checks that names differing only in whitespace stay apart.
func testExactNames(t *testing.T, service *server, vhost string) {
	names := []string{"exact", " exact", "exact ", " exact\t"}
	for _, name := range names {
		if _, err := service.createTopic(jsonObject{"name": name, "virtual_host": vhost}); err != nil {
			t.Fatal(err)
		}
	}
	for index, name := range names {
		if _, err := service.getTopicStats(jsonObject{"name": name, "virtual_host": vhost}); err != nil {
			t.Fatalf("queue %q: %v", name, err)
		}
		if _, err := service.deleteTopic(jsonObject{"name": name, "virtual_host": vhost}); err != nil {
			t.Fatal(err)
		}
		topics, err := service.listTopics(jsonObject{"virtual_host": vhost})
		if err != nil {
			t.Fatal(err)
		}
		for other, candidate := range names {
			if listed := containsNamedItem(topics.(jsonObject)["topics"].([]jsonObject), candidate); listed != (other > index) {
				t.Fatalf("after deleting %q, queue %q listed: %v", name, candidate, listed)
			}
		}
	}
}

func containsNamedItem(items []jsonObject, name string) bool {
	for _, item := range items {
		if stringOrEmpty(item, "name") == name {
			return true
		}
	}
	return false
}

func envOrDefault(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

func envIntOrDefault(t *testing.T, key string, fallback int) int {
	t.Helper()
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(value)
	if err != nil {
		t.Fatalf("invalid %s: %v", key, err)
	}
	return parsed
}
