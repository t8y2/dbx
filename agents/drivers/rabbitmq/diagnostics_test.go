package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

type fakeReply struct {
	status int
	body   string
}

// fakeBroker answers "METHOD escaped-path" keys, and like RabbitMQ sends a
// JSON 404 for anything else. It records every request it did not GET.
func fakeBroker(t *testing.T, replies map[string]fakeReply) (jsonObject, *[]*http.Request, *[]string) {
	t.Helper()
	requests, bodies := &[]*http.Request{}, &[]string{}
	broker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			data, _ := io.ReadAll(r.Body)
			*requests, *bodies = append(*requests, r), append(*bodies, string(data))
		}
		reply, known := replies[r.Method+" "+r.URL.EscapedPath()]
		if !known {
			reply = fakeReply{404, `{"error":"not_found","reason":"Not Found"}`}
		}
		w.WriteHeader(reply.status)
		_, _ = w.Write([]byte(reply.body))
	}))
	t.Cleanup(broker.Close)
	return jsonObject{"management_url": broker.URL, "virtual_host": "team/dev"}, requests, bodies
}

func call(t *testing.T, connection jsonObject, method string, params jsonObject) (jsonObject, error) {
	t.Helper()
	params["connection"] = connection
	result, _, err := newServer().dispatch(method, params)
	if err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	return mustObject(t, string(encoded)), nil
}

func wantError(t *testing.T, err error, parts ...string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected an error with %q", parts)
	}
	for _, part := range parts {
		if !strings.Contains(err.Error(), part) {
			t.Fatalf("%q is missing from %q", part, err)
		}
	}
}

func TestManagementErrorsKeepTheBrokerReason(t *testing.T) {
	for _, test := range []struct {
		name     string
		reply    fakeReply
		want     []string
		unwanted string
	}{
		{"reason", fakeReply{400, `{"error":"bad_request","reason":"Validation failed\n\n[{<<\"nope\">>,1}] are not recognised policy settings\n"}`},
			[]string{"HTTP 400", `Validation failed [{<<"nope">>,1}] are not recognised policy settings.`}, "plugin"},
		{"error only", fakeReply{500, `{"error":"internal_error"}`}, []string{"HTTP 500", ": internal_error."}, "plugin"},
		{"structured reason", fakeReply{400, `{"error":"bad_request","reason":{"key":"value"}}`}, []string{`{"key":"value"}`}, "plugin"},
		{"not found", fakeReply{404, `{"error":"not_found","reason":"Not Found"}`}, []string{"not found", "cannot access that virtual host"}, "plugin"},
		{"not found on 3.x", fakeReply{404, `{"error":"Object Not Found","reason":"Not Found"}`}, []string{"cannot access that virtual host"}, "plugin"},
		{"unauthorized", fakeReply{401, `{"error":"not_authorised","reason":"Not monitor user"}`}, []string{"Not monitor user", "management permission tag"}, "plugin"},
		{"html", fakeReply{404, `<html>404</html>`}, []string{"plugin must be enabled"}, "html"},
		{"other JSON", fakeReply{404, `{"message":"no route"}`}, []string{"plugin must be enabled"}, "no route"},
		{"empty", fakeReply{404, ``}, []string{"plugin must be enabled"}, "virtual host"},
	} {
		t.Run(test.name, func(t *testing.T) {
			connection, _, _ := fakeBroker(t, map[string]fakeReply{"GET /api/x": test.reply})
			_, err := managementGet(connection, "/api/x")
			wantError(t, err, test.want...)
			if strings.Contains(err.Error(), test.unwanted) {
				t.Fatalf("unwanted %q in %q", test.unwanted, err)
			}
		})
	}
}

func TestReasonsAreBoundedAndRedacted(t *testing.T) {
	long := displayReason(strings.Repeat("ü", managementReasonMaxRunes+1))
	if long != strings.Repeat("ü", managementReasonMaxRunes)+"..." {
		t.Fatalf("unexpected shortened reason %q", long)
	}
	cut := displayReason(strings.Repeat("x", managementReasonMaxRunes-12) + " amqp://u:secret@host/v")
	if strings.Contains(cut, "secr") || strings.Contains(cut, "u:") {
		t.Fatalf("shortening exposed credentials in %q", cut)
	}
	for input, want := range map[string]string{
		`amqp:///orders`: `amqp:///orders`,
		`failed <<"amqps://u:secret@h:5671/v">> now`:    `failed <<"amqps://h:5671/v">> now`,
		`amqp://u:se@cr/et@h/v`:                         `amqp://h/v`,
		`amqp://u:it's<secret>@h/v`:                     `amqp://h/v`,
		`amqp://h/v?heartbeat=5&password=secret`:        `amqp://h/v`,
		`amqp://u:secret@h/v?password=secret`:           `amqp://h/v`,
		`amqp://h/v?password=sec@ret`:                   `amqp://***`,
		`amqp://u:sec?ret@h/v`:                          `amqp://***`,
		`a amqp://u:secret@h1 b http://u:secret@h2/x c`: `a amqp://h1 b http://h2/x c`,
		`user@example.com?x=1`:                          `user@example.com?x=1`,
	} {
		if got := redactURICredentials(input); got != want {
			t.Errorf("redact %q = %q, want %q", input, got, want)
		}
	}
}

func TestHealthCheckResults(t *testing.T) {
	connection, _, _ := fakeBroker(t, map[string]fakeReply{
		"GET /api/health/checks/alarms":                                           {200, `{"status":"ok"}`},
		"GET /api/health/checks/node-is-quorum-critical":                          {200, `{"reason":"single node cluster","status":"ok"}`},
		"GET /api/health/checks/port-listener/9999":                               {503, `{"ports":[5672],"reason":"No active listener","status":"failed","missing":9999}`},
		"GET /api/health/checks/quorum-queues-without-elected-leaders/all-vhosts": {503, `{"status":"failed","reason":"r","queues":[{"name":"q"}]}`},
		"GET /api/health/checks/local-alarms":                                     {503, `<html>Service Unavailable</html>`},
		"GET /api/health/checks/virtual-hosts":                                    {401, `{"error":"not_authorised","reason":"Login failed"}`},
	})
	for _, test := range []struct{ params, want string }{
		{`{}`, `{"check":"alarms","healthy":true}`},
		{`{"check":"node_is_quorum_critical"}`, `{"check":"node_is_quorum_critical","healthy":true,"reason":"single node cluster"}`},
		{`{"check":"port_listener","port":9999}`, `{"check":"port_listener","healthy":false,"reason":"No active listener","details":{"ports":[5672],"missing":9999}}`},
		{`{"check":"quorum_queues_without_leader"}`, `{"check":"quorum_queues_without_leader","healthy":false,"reason":"r","details":{"queues":[{"name":"q"}]}}`},
	} {
		result, err := call(t, connection, "mq_health_check", mustObject(t, test.params))
		if err != nil || !reflect.DeepEqual(result, mustObject(t, test.want)) {
			t.Errorf("%s: got %#v, %v", test.params, result, err)
		}
	}
	for params, want := range map[string]string{
		`{"check":"ready_to_serve_clients"}`:     "not supported by this RabbitMQ version",
		`{"check":"local_alarms"}`:               "HTTP 503",
		`{"check":"virtual_hosts"}`:              "Login failed",
		`{"check":"../users"}`:                   "Unknown health check",
		`{"check":"port_listener"}`:              "port must be",
		`{"check":"port_listener","port":70000}`: "port must be",
	} {
		_, err := call(t, connection, "mq_health_check", mustObject(t, params))
		wantError(t, err, want)
	}
}

func TestQuorumStatus(t *testing.T) {
	const base = "GET /api/queues/quorum/team%2Fdev/"
	connection, _, _ := fakeBroker(t, map[string]fakeReply{
		base + "reports%2Fdaily%20%231/status": {200, `[{"Node Name":"rabbit@a","Raft State":"leader","Membership":"voter","Commit Index":10,"Term":1,"Future":true}]`},
		base + "classic/status":                {503, `{"status":"failed","reason":"classic_queue_not_supported"}`},
		base + "stream/status":                 {503, `{"status":"failed","reason":"not_quorum_queue"}`},
	})
	result, err := call(t, connection, "mq_get_quorum_status", jsonObject{"name": "reports/daily #1"})
	want := mustObject(t, `{"queue":"reports/daily #1","vhost":"team/dev","members":[
      {"node":"rabbit@a","raftState":"leader","membership":"voter","commitIndex":10,"term":1}]}`)
	if err != nil || !reflect.DeepEqual(result, want) {
		t.Fatalf("got %#v, %v", result, err)
	}
	for name, message := range map[string]string{"classic": "not a quorum queue", "stream": "not a quorum queue", "gone": "was not found"} {
		_, err := call(t, connection, "mq_get_quorum_status", jsonObject{"name": name})
		wantError(t, err, message, name)
	}
	_, err = call(t, connection, "mq_get_quorum_status", jsonObject{"name": "q", "all_vhosts": true})
	wantError(t, err, "all_vhosts")
}

func TestShovelsAndFederationLinksReturnSafeFieldsOnly(t *testing.T) {
	connection, _, _ := fakeBroker(t, map[string]fakeReply{
		"GET /api/shovels/team%2Fdev": {200, `[{"name":"s","vhost":"team/dev","type":"dynamic","state":"terminated","node":"n",
          "src_uri":"amqp://u:secret@h/v?password=secret","src_queue":"a","dest_uri":"amqp:///x","dest_queue":"b",
          "forwarded":7,"remaining":"unlimited","reason":"cannot reach amqp://u:secret@h","definition":{"password":"secret"}}]`},
		"GET /api/federation-links": {200, `[{"id":"1","vhost":"v","type":"queue","status":"error","upstream":"up","queue":"a",
          "upstream_queue":"b","uri":"amqp://u:secret@h","error":"amqp://u:secret@h refused","local_channel":{"user":"secret"}}]`},
	})
	shovels, err := call(t, connection, "mq_list_shovels", jsonObject{})
	want := mustObject(t, `{"shovels":[{"name":"s","vhost":"team/dev","type":"dynamic","state":"terminated","node":"n",
      "srcUri":"amqp://h/v","srcQueue":"a","destUri":"amqp:///x","destQueue":"b","forwarded":7,"remaining":"unlimited",
      "reason":"cannot reach amqp://h"}]}`)
	if err != nil || !reflect.DeepEqual(shovels, want) {
		t.Fatalf("got %#v, %v", shovels, err)
	}
	links, err := call(t, connection, "mq_list_federation_links", jsonObject{"all_vhosts": true})
	want = mustObject(t, `{"links":[{"id":"1","vhost":"v","type":"queue","status":"error","upstream":"up","queue":"a",
      "upstreamQueue":"b","uri":"amqp://h","error":"amqp://h refused"}]}`)
	if err != nil || !reflect.DeepEqual(links, want) {
		t.Fatalf("got %#v, %v", links, err)
	}
}

func TestMissingPluginIsNamed(t *testing.T) {
	connection, _, _ := fakeBroker(t, nil)
	for method, plugin := range map[string]string{
		"mq_list_shovels":          "rabbitmq_shovel_management",
		"mq_list_federation_links": "rabbitmq_federation_management",
	} {
		_, err := call(t, connection, method, jsonObject{"virtual_host": "gone"})
		wantError(t, err, plugin, "virtual host 'gone'")
		_, err = call(t, connection, method, jsonObject{"all_vhosts": true})
		wantError(t, err, plugin)
		if strings.Contains(err.Error(), "virtual host") {
			t.Errorf("no virtual host was given: %v", err)
		}
	}
}

func TestMoveMessagesCreatesASelfDeletingShovel(t *testing.T) {
	const queues = "GET /api/queues/team%2Fdev/"
	replies := map[string]fakeReply{
		queues + "a":         {200, `{"name":"a","type":"classic","messages_ready":4}`},
		queues + "b":         {200, `{"name":"b","type":"quorum"}`},
		queues + "stream":    {200, `{"name":"stream","type":"stream"}`},
		queues + "exclusive": {200, `{"name":"exclusive","type":"classic","exclusive":true}`},
	}
	for name, test := range map[string]struct{ source, destination, want string }{
		"same queue":            {"a", "a", "must be different"},
		"blank source":          {" ", "b", "source is required"},
		"missing source":        {"gone", "b", "'gone' was not found"},
		"missing destination":   {"a", "gone", "'gone' was not found"},
		"stream source":         {"stream", "b", "is a stream"},
		"stream destination":    {"a", "stream", "is a stream"},
		"exclusive destination": {"a", "exclusive", "is exclusive"},
	} {
		connection, writes, _ := fakeBroker(t, replies)
		_, err := call(t, connection, "mq_move_messages", jsonObject{"source": test.source, "destination": test.destination})
		wantError(t, err, test.want)
		if len(*writes) != 0 {
			t.Errorf("%s: a shovel was created", name)
		}
	}

	// The shovel name is random, so the broker accepts any PUT.
	var path, body string
	status, reply := 201, ""
	broker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			_, _ = w.Write([]byte(replies["GET "+r.URL.EscapedPath()].body))
			return
		}
		data, _ := io.ReadAll(r.Body)
		path, body = r.URL.EscapedPath(), string(data)
		w.WriteHeader(status)
		_, _ = w.Write([]byte(reply))
	}))
	defer broker.Close()
	connection := jsonObject{"management_url": broker.URL}
	move := func() (jsonObject, error) {
		return call(t, connection, "mq_move_messages", jsonObject{"source": "a", "destination": "b", "virtual_host": "team/dev"})
	}
	first, err := move()
	if err != nil {
		t.Fatal(err)
	}
	name := stringOrEmpty(first, "shovel")
	if !strings.HasPrefix(name, "dbx-move-") || path != "/api/parameters/shovel/team%2Fdev/"+name || longOrDefault(first, "readyMessagesBeforeStart", 0) != 4 {
		t.Fatalf("unexpected result %#v for %s", first, path)
	}
	want := mustObject(t, `{"value":{"src-protocol":"amqp091","src-uri":"amqp:///team%2Fdev","src-queue":"a",
      "src-prefetch-count":1000,"src-delete-after":"queue-length","dest-protocol":"amqp091","dest-uri":"amqp:///team%2Fdev",
      "dest-queue":"b","dest-add-forward-headers":false,"ack-mode":"on-confirm"}}`)
	if !reflect.DeepEqual(mustObject(t, body), want) {
		t.Fatalf("unexpected shovel %s", body)
	}
	if second, err := move(); err != nil || stringOrEmpty(second, "shovel") == name {
		t.Fatalf("shovel names must be unique: %#v, %v", second, err)
	}
	status, reply = 400, `{"error":"bad_request","reason":"Validation failed\n\ncomponent shovel not found\n"}`
	_, err = move()
	wantError(t, err, "rabbitmq_shovel plugin")
	// RabbitMQ 4.4.2 refuses URIs without credentials from other users.
	status, reply = 400, `{"error":"bad_request","reason":"Validation failed\n\nuser \"sim_policy\" may not use a URI without a hostname or a username\n"}`
	_, err = move()
	wantError(t, err, "administrator user")
}

func TestCloseConnectionSendsTheReason(t *testing.T) {
	connection, writes, _ := fakeBroker(t, map[string]fakeReply{"DELETE /api/connections/c1": {204, ""}})
	for _, reason := range []string{"", "maintenance"} {
		if _, err := call(t, connection, "mq_close_connection", jsonObject{"name": "c1", "reason": reason}); err != nil {
			t.Fatal(err)
		}
		sent := (*writes)[len(*writes)-1].Header
		if _, present := sent["X-Reason"]; present != (reason != "") || sent.Get("X-Reason") != reason {
			t.Errorf("reason %q was sent as %#v", reason, sent["X-Reason"])
		}
	}
}

func TestNodeAlarmsAreOptional(t *testing.T) {
	node := nodeInfoFromJSON(mustObject(t, `{"name":"n","mem_alarm":true,"disk_free_alarm":false,"being_drained":false,"disk_free_limit":50}`))
	if node["memAlarm"] != true || node["diskFreeAlarm"] != false || node["beingDrained"] != false || node["diskFreeLimit"] != int64(50) {
		t.Fatalf("unexpected node %#v", node)
	}
	bare := nodeInfoFromJSON(jsonObject{"name": "n"})
	for _, key := range []string{"memAlarm", "diskFreeAlarm", "beingDrained", "diskFreeLimit"} {
		if _, present := bare[key]; present {
			t.Errorf("%s must be omitted when the broker does not report it", key)
		}
	}
}
