package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
)

var healthCheckPaths = map[string]string{
	"alarms":                       "alarms",
	"local_alarms":                 "local-alarms",
	"virtual_hosts":                "virtual-hosts",
	"node_is_quorum_critical":      "node-is-quorum-critical",
	"ready_to_serve_clients":       "ready-to-serve-clients",
	"quorum_queues_without_leader": "quorum-queues-without-elected-leaders/all-vhosts",
	"port_listener":                "port-listener",
}

// healthCheck runs one broker health check. A failed check is a result, not an
// error: RabbitMQ reports it as HTTP 503 with status "failed".
func (s *server) healthCheck(params jsonObject) (any, error) {
	check := stringOrDefault(params, "check", "alarms")
	path, known := healthCheckPaths[check]
	if !known {
		return nil, fmt.Errorf("Unknown health check '%s'", check)
	}
	if check == "port_listener" {
		port := integerOrNull(params, "port")
		if port == nil || *port < 1 || *port > 65535 {
			return nil, errors.New("port must be between 1 and 65535 for the port_listener check")
		}
		path += "/" + strconv.Itoa(*port)
	}
	connection, err := s.requireConnectionConfig(params)
	if err != nil {
		return nil, err
	}
	response, err := managementGet(connection, "/api/health/checks/"+path)
	var statusError *managementStatusError
	if errors.As(err, &statusError) && statusError.body != nil {
		switch {
		case statusError.status == http.StatusNotFound:
			return nil, fmt.Errorf("The health check '%s' is not supported by this RabbitMQ version", check)
		case statusError.status == http.StatusServiceUnavailable && stringOrEmpty(statusError.body, "status") == "failed":
			return healthCheckResult(check, statusError.body), nil
		}
	}
	if err != nil {
		return nil, err
	}
	body, ok := response.(map[string]any)
	if !ok {
		return nil, errors.New("Unexpected management API response for health check")
	}
	return healthCheckResult(check, jsonObject(body)), nil
}

func healthCheckResult(check string, body jsonObject) jsonObject {
	result := jsonObject{"check": check, "healthy": stringOrEmpty(body, "status") == "ok"}
	if reason := displayReason(body["reason"]); reason != "" {
		result["reason"] = reason
	}
	details := jsonObject{}
	for key, value := range body {
		if key != "status" && key != "reason" {
			details[key] = value
		}
	}
	if len(details) > 0 {
		result["details"] = details
	}
	return result
}

// field maps a management API key to the agent's name for it.
type field struct{ from, to string }

func pickFields(source jsonObject, fields []field) jsonObject {
	info := jsonObject{}
	for _, field := range fields {
		if value := source[field.from]; value != nil {
			info[field.to] = value
		}
	}
	return info
}

var quorumMemberFields = []field{
	{"Node Name", "node"},
	{"Raft State", "raftState"},
	{"Membership", "membership"},
	{"Last Log Index", "lastLogIndex"},
	{"Last Written", "lastWritten"},
	{"Last Applied", "lastApplied"},
	{"Commit Index", "commitIndex"},
	{"Snapshot Index", "snapshotIndex"},
	{"Term", "term"},
	{"Machine Version", "machineVersion"},
}

func (s *server) getQuorumStatus(params jsonObject) (any, error) {
	name, err := queueName(params)
	if err != nil {
		return nil, err
	}
	connection, err := s.requireConnectionConfig(params)
	if err != nil {
		return nil, err
	}
	vhost := effectiveVhost(params, connection)
	response, err := managementGet(connection,
		"/api/queues/quorum/"+urlEncodeVhost(vhost)+"/"+urlEncodePathSegment(name)+"/status")
	var statusError *managementStatusError
	if errors.As(err, &statusError) && statusError.body != nil {
		switch reason := stringOrEmpty(statusError.body, "reason"); {
		case reason == "classic_queue_not_supported" || reason == "not_quorum_queue":
			return nil, fmt.Errorf("Queue '%s' is not a quorum queue, so it has no quorum status", name)
		case statusError.status == http.StatusNotFound:
			return nil, fmt.Errorf("No quorum status for queue '%s': it was not found, the user cannot access virtual host '%s', or this RabbitMQ version does not report it", name, vhost)
		}
	}
	if err != nil {
		return nil, err
	}
	rows, ok := response.([]any)
	if !ok {
		return nil, errors.New("Unexpected management API response for quorum status")
	}
	members := make([]jsonObject, 0, len(rows))
	for _, value := range rows {
		if row, ok := value.(map[string]any); ok {
			members = append(members, pickFields(jsonObject(row), quorumMemberFields))
		}
	}
	return jsonObject{"queue": name, "vhost": vhost, "members": members}, nil
}

var shovelFields = []field{
	{"name", "name"},
	{"vhost", "vhost"},
	{"type", "type"},
	{"state", "state"},
	{"blocked_status", "blockedStatus"},
	{"node", "node"},
	{"timestamp", "timestamp"},
	{"src_protocol", "srcProtocol"},
	{"src_queue", "srcQueue"},
	{"src_exchange", "srcExchange"},
	{"src_exchange_key", "srcExchangeKey"},
	{"src_address", "srcAddress"},
	{"dest_protocol", "destProtocol"},
	{"dest_queue", "destQueue"},
	{"dest_exchange", "destExchange"},
	{"dest_exchange_key", "destExchangeKey"},
	{"dest_address", "destAddress"},
	{"forwarded", "forwarded"},
	{"pending", "pending"},
	{"remaining", "remaining"},
	{"remaining_unacked", "remainingUnacked"},
}

// Free text and URIs, which can carry credentials.
var shovelRedactedFields = []field{{"src_uri", "srcUri"}, {"dest_uri", "destUri"}, {"reason", "reason"}}

func (s *server) listShovels(params jsonObject) (any, error) {
	rows, err := s.listPluginRows(params, "shovels", "rabbitmq_shovel_management", shovelFields, shovelRedactedFields)
	if err != nil {
		return nil, err
	}
	return jsonObject{"shovels": rows}, nil
}

var federationLinkFields = []field{
	{"id", "id"},
	{"vhost", "vhost"},
	{"type", "type"},
	{"status", "status"},
	{"upstream", "upstream"},
	{"exchange", "exchange"},
	{"upstream_exchange", "upstreamExchange"},
	{"queue", "queue"},
	{"upstream_queue", "upstreamQueue"},
	{"node", "node"},
	{"timestamp", "timestamp"},
}

var federationLinkRedactedFields = []field{{"uri", "uri"}, {"error", "error"}, {"reason", "reason"}}

func (s *server) listFederationLinks(params jsonObject) (any, error) {
	rows, err := s.listPluginRows(params, "federation-links", "rabbitmq_federation_management", federationLinkFields, federationLinkRedactedFields)
	if err != nil {
		return nil, err
	}
	return jsonObject{"links": rows}, nil
}

// listPluginRows lists a resource served by an optional management plugin and
// keeps only the named fields.
func (s *server) listPluginRows(params jsonObject, resource, plugin string, fields, redacted []field) ([]jsonObject, error) {
	connection, err := s.requireConnectionConfig(params)
	if err != nil {
		return nil, err
	}
	rows, err := managementGetAll(connection, managementListPath(params, connection, resource))
	var statusError *managementStatusError
	if errors.As(err, &statusError) && statusError.status == http.StatusNotFound && statusError.body != nil {
		// RabbitMQ sends the same 404 for a missing plugin and for a virtual host.
		if allVhostsRequested(params) {
			return nil, fmt.Errorf("The %s plugin is not enabled on this RabbitMQ broker", plugin)
		}
		return nil, fmt.Errorf("Either the %s plugin is not enabled on this RabbitMQ broker, or virtual host '%s' does not exist or the user cannot access it",
			plugin, effectiveVhost(params, connection))
	}
	if err != nil {
		return nil, err
	}
	result := make([]jsonObject, 0, len(rows))
	for _, value := range rows {
		row, ok := value.(map[string]any)
		if !ok {
			continue
		}
		info := pickFields(jsonObject(row), fields)
		for _, field := range redacted {
			if text := displayReason(row[field.from]); text != "" {
				info[field.to] = text
			}
		}
		result = append(result, info)
	}
	return result, nil
}

// moveMessages does what "Move messages" does in the management UI: it creates
// a shovel that deletes itself after moving as many messages as the source
// queue holds when RabbitMQ starts the shovel. RabbitMQ takes that count itself
// and does not report it here, so the count in the result is only the one read
// just before, and an active queue can have changed in between.
func (s *server) moveMessages(params jsonObject) (any, error) {
	source, err := requireBindingName(params, "source")
	if err != nil {
		return nil, err
	}
	destination, err := requireBindingName(params, "destination")
	if err != nil {
		return nil, err
	}
	if source == destination {
		return nil, errors.New("The source and destination queue must be different")
	}
	connection, err := s.requireConnectionConfig(params)
	if err != nil {
		return nil, err
	}
	vhost := effectiveVhost(params, connection)
	sourceInfo, err := movableQueue(connection, vhost, source)
	if err != nil {
		return nil, err
	}
	if _, err := movableQueue(connection, vhost, destination); err != nil {
		return nil, err
	}
	suffix := make([]byte, 8)
	if _, err := rand.Read(suffix); err != nil {
		return nil, err
	}
	name := "dbx-move-" + hex.EncodeToString(suffix)
	readyBefore := s.readyMessages(params, source, sourceInfo)
	_, err = managementSend(connection, http.MethodPut,
		"/api/parameters/shovel/"+urlEncodeVhost(vhost)+"/"+urlEncodePathSegment(name),
		jsonObject{"value": moveShovel(vhost, source, destination)})
	if err != nil {
		var statusError *managementStatusError
		if errors.As(err, &statusError) {
			switch reason := statusError.reason(); {
			case strings.Contains(reason, "component shovel not found"):
				return nil, errors.New("The rabbitmq_shovel plugin is not enabled on this RabbitMQ broker")
			case strings.Contains(reason, "may not use a URI without"):
				// Other users would have to store their password in the shovel definition.
				return nil, errors.New("This RabbitMQ version only lets administrators move messages. Use a connection whose management user is an administrator user")
			}
		}
		return nil, err
	}
	return jsonObject{"ok": true, "shovel": name, "readyMessagesBeforeStart": readyBefore}, nil
}

func moveShovel(vhost, source, destination string) jsonObject {
	uri := "amqp:///" + urlEncodeVhost(vhost)
	return jsonObject{
		"src-protocol":             "amqp091",
		"src-uri":                  uri,
		"src-queue":                source,
		"src-prefetch-count":       1000,
		"src-delete-after":         "queue-length",
		"dest-protocol":            "amqp091",
		"dest-uri":                 uri,
		"dest-queue":               destination,
		"dest-add-forward-headers": false,
		"ack-mode":                 "on-confirm",
	}
}

// movableQueue looks a queue up before a move, because a shovel declares a
// missing queue and retries forever on one it cannot consume.
func movableQueue(connection jsonObject, vhost, name string) (jsonObject, error) {
	response, err := managementGet(connection, "/api/queues/"+urlEncodeVhost(vhost)+"/"+urlEncodePathSegment(name))
	var statusError *managementStatusError
	if errors.As(err, &statusError) && statusError.status == http.StatusNotFound && statusError.body != nil {
		return nil, fmt.Errorf("Queue '%s' was not found in virtual host '%s', or the user cannot access that virtual host", name, vhost)
	}
	if err != nil {
		return nil, err
	}
	object, ok := response.(map[string]any)
	if !ok {
		return nil, errors.New("Unexpected management API response for queue lookup")
	}
	queue := jsonObject(object)
	if queueTypeFromQueue(queue) == "stream" {
		return nil, fmt.Errorf("Queue '%s' is a stream; messages can only be moved between classic and quorum queues", name)
	}
	if boolOrDefault(queue, "exclusive", false) {
		return nil, fmt.Errorf("Queue '%s' is exclusive to another connection, so its messages cannot be moved", name)
	}
	return queue, nil
}

// readyMessages asks the queue itself, because management statistics lag by
// several seconds. They are the fallback when AMQP cannot reach the queue.
func (s *server) readyMessages(params jsonObject, name string, info jsonObject) int64 {
	if channel, err := s.channelFor(params); err == nil {
		if queue, err := channel.QueueDeclarePassive(name, false, false, false, false, nil); err == nil {
			return int64(queue.Messages)
		}
	}
	return longOrDefault(info, "messages_ready", 0)
}
