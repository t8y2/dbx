package main

import (
	"encoding/json"
	"net"
	"net/url"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// consulScope is the part of a cluster that is asked. Namespaces and partitions are of
// Consul Enterprise.
type consulScope struct {
	Datacenter string `json:"datacenter"`
	Namespace  string `json:"namespace"`
	Partition  string `json:"partition"`
}

// consulTarget is the agent that services and checks may be registered at.
type consulTarget struct {
	Node    string `json:"node"`
	Address string `json:"address"`
}

// consulSettings are what a connection to Consul has of its own.
type consulSettings struct {
	Address     string        `json:"serverAddr"`
	Datacenter  string        `json:"datacenter,omitempty"`
	Namespace   string        `json:"namespace,omitempty"`
	Partition   string        `json:"partition,omitempty"`
	Consistency string        `json:"consistency"`
	SkipsTLS    bool          `json:"tlsSkipVerify,omitempty"`
	Target      *consulTarget `json:"agentTarget,omitempty"`
	Mesh        bool          `json:"consulMeshVisible,omitempty"`
	Operator    bool          `json:"consulOperatorVisible,omitempty"`
	Restores    bool          `json:"consulOperatorSnapshotRestoreEnabled,omitempty"`
	Autopilot   bool          `json:"consulOperatorAutopilotWriteEnabled,omitempty"`
	Raft        bool          `json:"consulOperatorRaftWriteEnabled,omitempty"`
	Keyring     bool          `json:"consulOperatorKeyringWriteEnabled,omitempty"`
	License     bool          `json:"consulOperatorLicenseWriteEnabled,omitempty"`
	Tunnelled   bool          `json:"tunnelled,omitempty"` // which consul.rs tells; it is not stored
}

// consulNames are the names that older connections have some settings by.
var consulNames = [][2]string{
	{"server_addr", "serverAddr"}, {"consulDatacenter", "datacenter"}, {"consul_datacenter", "datacenter"}, {"consulNamespace", "namespace"}, {"consul_namespace", "namespace"},
	{"consulPartition", "partition"}, {"consul_partition", "partition"}, {"consulConsistency", "consistency"}, {"consul_consistency", "consistency"},
	{"tls_skip_verify", "tlsSkipVerify"}, {"consulTlsSkipVerify", "tlsSkipVerify"}, {"consul_tls_skip_verify", "tlsSkipVerify"}, {"agent_target", "agentTarget"},
}

func readConsul(data []byte) (s consulSettings) {
	var found map[string]json.RawMessage
	_ = json.Unmarshal(data, &found) // a new connection has none
	for _, name := range consulNames {
		if value, old := found[name[0]]; old && found[name[1]] == nil {
			found[name[1]] = value
		}
	}
	data, _ = json.Marshal(found)
	_ = json.Unmarshal(data, &s)
	if s.Target == nil {
		s.Target = &consulTarget{}
	}
	if !slices.Contains([]string{"stale", "consistent"}, s.Consistency) {
		s.Consistency = "default"
	}
	return s
}

func (w *workspace) consulSettings(connectionID string) consulSettings {
	if c := w.connection(connectionID); c != nil {
		return readConsul([]byte(c.Consul))
	}
	return readConsul(nil)
}

func (s *consulSettings) scope() consulScope {
	return consulScope{s.Datacenter, s.Namespace, s.Partition}
}

// writeBlocked is why nothing can be registered at the agent of a connection whose node is
// called so, or "" (agentTarget.ts). Behind a name or a tunnel can be any of several agents.
func (s *consulSettings) writeBlocked(readOnly bool, node string) string {
	address, err := url.Parse(strings.TrimSpace(s.Address))
	switch {
	case readOnly:
		return tr("This connection is read-only. Service deregistration is disabled.")
	case s.Tunnelled:
		return tr("Agent writes are unavailable through Transport Layers. Connect directly to the target Agent.")
	case s.Target.Node == "" || s.Target.Address == "":
		return tr("Edit the connection and configure the Agent target node and address. The node must match the current Agent, and the address must match the connection endpoint.")
	case err != nil || address.Hostname() == "":
		return tr("The Consul connection address is invalid. Check the connection settings.")
	case address.Hostname() != "localhost" && net.ParseIP(address.Hostname()) == nil:
		return tr("Agent writes require a direct IP or localhost endpoint. DNS and load-balanced addresses are not supported.")
	case !sameAgent(address.Hostname(), s.Target.Address):
		return tr("The Agent target address does not match the connection endpoint. Check the connection settings.")
	case node == "":
		return tr("Unable to read the Agent identity. Writes are disabled. Check the connection and Agent read permissions, then refresh.")
	case node != s.Target.Node:
		return tr("The configured target node does not match the current Agent. Check the connection settings.")
	}
	return ""
}

// sameAgent reports whether two addresses are of one machine. Every name of this machine is.
func sameAgent(a, b string) bool {
	plain := func(text string) string { return strings.ToLower(strings.Trim(strings.TrimSpace(text), "[]")) }
	a, b = plain(a), plain(b)
	own := func(text string) bool {
		ip := net.ParseIP(text)
		return text == "localhost" || ip != nil && ip.IsLoopback()
	}
	return a == b || a == "localhost" && own(b) || b == "localhost" && own(a)
}

// askConsul runs a method of consul.rs on a connection and hands its reply to then.
func askConsul[T any](w *workspace, method, connectionID string, body any, then func(reply T, err error)) {
	w.background.run(func() func() {
		reply, err := callConsul[T](w.core, method, connectionID, body)
		return func() { then(reply, err) }
	})
}

func callConsul[T any](core *coreSession, method, connectionID string, body any) (reply T, err error) {
	return reply, core.call("consul."+method, struct {
		ConnectionID string `json:"connectionId"`
		Body         any    `json:"body"`
	}{connectionID, body}, &reply)
}

// consulList is a reply that tells what of it the user may not see.
type consulList[T any] struct {
	Items T `json:"items"`
	Meta  struct {
		Index    string `json:"index"`
		Filtered bool   `json:"filteredByAcls"`
	} `json:"metadata"`
}

// consulPageSize is how many rows a list shows at once.
const consulPageSize = 50

// pageOf is the part of a list that a page shows. It brings the page into the list.
func pageOf[T any](all []T, page *int) []T {
	*page = min(max(*page, 1), pagesOf(len(all), consulPageSize))
	from := (*page - 1) * consulPageSize
	return all[min(from, len(all)):min(from+consulPageSize, len(all))]
}

// declareConsulPages turns the pages of a list that is longer than one.
func declareConsulPages(total int, page *int) {
	if total > consulPageSize {
		declarePages(*page, pagesOf(total, consulPageSize), false, func(to int) { *page = to })
	}
}

// paired are the names and values of a map in the order of the names.
func paired(values map[string]string) []string {
	pairs := make([]string, 0, len(values))
	for name, value := range values {
		pairs = append(pairs, name+"="+value)
	}
	slices.Sort(pairs)
	return pairs
}

// toneBadge is a word in a frame of its color.
func toneBadge(text string, tint gfx.Color) ui.Box {
	return ui.Row().Height(20).PadX(7).Gap(4).Radius(10).Border(1, tint.WithAlpha(0.45)).Shrink(0).Items(ui.Center).Children(func() {
		ui.Text(text).FontSize(11).Weight(gfx.WeightMedium).Color(tint)
	})
}

// guardConsul calls proceed once the user has agreed to what there is to agree to before
// something at Consul is changed.
func (w *workspace) guardConsul(connectionID, about string, proceed func()) {
	w.gate.ask(w, target{ConnectionID: connectionID}, "Database administration", about, proceed)
}

// askConsulLoss asks before something is taken away. On production the question about that
// takes its place.
func (w *workspace) askConsulLoss(connectionID string, question redisQuestion) {
	about := tr(question.title) + "\n" + firstText(question.details, tr(question.message))
	w.gate.askOr(w, target{ConnectionID: connectionID}, "Database administration", about, func() { w.redis.question.ask(question) }, question.proceed)
}
