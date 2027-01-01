package main

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"
)

const (
	consulConfigs    = "config"
	consulIntentions = "intentions"
	consulChains     = "discovery"
	consulPeers      = "peering"
	consulExports    = "exported"
)

// consulConfig is a part of how the mesh is set up.
type consulConfig struct {
	Kind  string          `json:"kind"`
	Name  string          `json:"name"`
	Index uint64          `json:"modifyIndex"`
	Raw   json.RawMessage `json:"raw"`
}

// consulIntention says whether a service may call another.
type consulIntention struct {
	ID            string            `json:"ID"`
	From          string            `json:"SourceName"`
	To            string            `json:"DestinationName"`
	FromNamespace string            `json:"SourceNamespace"`
	ToNamespace   string            `json:"DestinationNamespace"`
	FromPartition string            `json:"SourcePartition"`
	ToPartition   string            `json:"DestinationPartition"`
	Action        string            `json:"Action"`
	Permissions   []json.RawMessage `json:"Permissions"`
}

// names tells the server which intention is meant that has no ID.
func (i *consulIntention) names() map[string]string {
	return map[string]string{"source": i.From, "destination": i.To}
}

type consulPeering struct {
	Name      string `json:"Name"`
	Partition string `json:"Partition"`
	State     string `json:"State"`
}

// consulChain is how the mesh finds who answers for a service.
type consulChain struct {
	Service    string                     `json:"ServiceName"`
	Datacenter string                     `json:"Datacenter"`
	Protocol   string                     `json:"Protocol"`
	Start      string                     `json:"StartNode"`
	Nodes      map[string]json.RawMessage `json:"Nodes"`
	Targets    json.RawMessage            `json:"Targets"`
}

type chainStep struct {
	id, sort string
	depth    int
	next     []string
}

// steps are the nodes of the chain from its start on, and then those that nothing leads to.
func (c *consulChain) steps() []chainStep {
	all := slices.Sorted(maps.Keys(c.Nodes))
	var steps []chainStep
	seen := map[string]bool{}
	type place struct {
		id    string
		depth int
	}
	walk := func(from string) {
		for queue := []place{{from, 0}}; len(queue) > 0; queue = queue[1:] {
			at := queue[0]
			data, known := c.Nodes[at.id]
			if !known || seen[at.id] {
				continue
			}
			seen[at.id] = true
			step := chainStep{id: at.id, sort: "node", depth: at.depth, next: nextInChain(data)}
			var node struct{ Type string }
			if json.Unmarshal(data, &node) == nil && node.Type != "" {
				step.sort = node.Type
			}
			steps = append(steps, step)
			for _, id := range step.next {
				queue = append(queue, place{id, at.depth + 1})
			}
		}
	}
	walk(c.Start)
	for _, id := range all {
		walk(id)
	}
	return steps
}

// nextInChain are the nodes that one leads to, wherever in it they are named.
func nextInChain(data json.RawMessage) []string {
	var node any
	_ = json.Unmarshal(data, &node) // the core has read it already
	var next []string
	var visit func(value any)
	visit = func(value any) {
		switch value := value.(type) {
		case []any:
			for _, each := range value {
				visit(each)
			}
		case map[string]any:
			for _, name := range slices.Sorted(maps.Keys(value)) {
				if id, text := value[name].(string); text && strings.EqualFold(name, "NextNode") {
					if id != "" && !slices.Contains(next, id) {
						next = append(next, id)
					}
				} else {
					visit(value[name])
				}
			}
		}
	}
	visit(node)
	return next
}

// consulMesh is how services reach each other (ConsulMesh.vue).
type consulMesh struct {
	page    *consulPage
	part    string
	asked   string // the part that was read last
	round   int
	loading bool
	problem string
	busy    bool
	editor  consulEditor

	sort    string // of the configuration that is listed
	configs []consulConfig

	intentions []consulIntention
	from, to   string
	matched    []consulIntention
	allowed    *bool

	service string
	chain   *consulChain

	peerings    []consulPeering
	peer, token string
	reveals     bool
	secret      consulSecret

	exports json.RawMessage
}

func (m *consulMesh) workspace() *workspace { return m.page.workspace }
func (m *consulMesh) id() string            { return m.page.at.ConnectionID }

func (m *consulMesh) can() string {
	can := m.page.can
	switch {
	case m.part == consulChains:
		return consulSupported
	case can == nil:
		return ""
	case m.part == consulConfigs:
		return can.Configs
	case m.part == consulIntentions:
		return can.Intentions
	case m.part == consulPeers:
		return can.Peering
	}
	return can.Exports
}

func (m *consulMesh) writes() bool { return !m.page.readOnly() && m.can() == consulSupported }

// runMesh asks for something of the mesh or changes it, and takes the reply if the part still
// shows.
func runMesh[T any](m *consulMesh, method string, body any, take func(T)) {
	m.busy, m.problem = true, ""
	part := m.part
	askConsul(m.workspace(), method, m.id(), body, func(reply T, err error) {
		m.busy = false
		if m.part != part {
			return
		}
		if err != nil {
			m.problem = err.Error()
			return
		}
		take(reply)
	})
}

// readMesh reads what a part shows. Only the last read counts.
func readMesh[T any](m *consulMesh, method string, body any, take func(T)) {
	m.round++
	round := m.round
	m.loading, m.problem = true, ""
	askConsul(m.workspace(), method, m.id(), body, func(reply T, err error) {
		if m.round != round {
			return
		}
		if m.loading = false; err != nil {
			m.problem = err.Error()
			return
		}
		take(reply)
	})
}

func (m *consulMesh) load() {
	m.asked = m.part
	switch m.part {
	case consulConfigs:
		m.configs = nil
		readMesh(m, "meshConfigs", strings.TrimSpace(m.sort), func(found []consulConfig) { m.configs = found })
	case consulIntentions:
		m.matched = nil
		readMesh(m, "intentions", nil, func(found []consulIntention) { m.intentions = found })
	case consulChains:
		if service := strings.TrimSpace(m.service); service != "" {
			readMesh(m, "discoveryChain", service, func(chain consulChain) { m.chain = &chain })
		}
	case consulPeers:
		readMesh(m, "peerings", nil, func(found []consulPeering) { m.peerings = found })
	case consulExports:
		readMesh(m, "exportedServices", nil, func(found json.RawMessage) { m.exports = found })
	}
}

func (m *consulMesh) turn(part string) {
	m.part, m.problem, m.secret, m.loading = part, "", consulSecret{}, false
	m.round++
}

func (m *consulMesh) show(title, before, text string, send func(item json.RawMessage, done func(error))) {
	m.editor.show(consulEditor{
		title: tr(title), before: before, text: text, action: "Apply with CAS", review: "Review Service Mesh changes", readOnly: !m.writes(),
		send: func(item json.RawMessage, done func(error)) {
			send(item, func(err error) {
				if done(err); err == nil {
					m.load()
				}
			})
		},
	})
}

// send sends what the editor has, which is only taken when nobody else has changed it since.
func (m *consulMesh) send(method string, body any, done func(error)) {
	askConsul(m.workspace(), method, m.id(), body, func(_ json.RawMessage, err error) { done(err) })
}

func (m *consulMesh) editConfig(of *consulConfig) {
	sort, index := strings.TrimSpace(m.sort), uint64(0)
	before, text := "", indentedText(map[string]any{"Kind": sort, "Name": ""})
	if of != nil {
		index, before = of.Index, spacedJSON(of.Raw)
		text = before
	}
	m.show("Service Mesh config entry", before, text, func(item json.RawMessage, done func(error)) {
		var named struct{ Kind, Name string }
		_ = json.Unmarshal(item, &named) // the server says what is missing
		m.send("meshConfigApply", map[string]any{"kind": firstText(named.Kind, sort), "name": named.Name, "expectedModifyIndex": index, "raw": item}, done)
	})
}

func indentedText(value any) string {
	text, _ := json.MarshalIndent(value, "", "  ")
	return string(text)
}

func (m *consulMesh) editExports() {
	runMesh(m, "meshConfigs", "exported-services", func(found []consulConfig) {
		before, text, index := "", indentedText(map[string]any{"Kind": "exported-services", "Name": "default", "Services": []any{}}), uint64(0)
		if len(found) > 0 {
			before, index = spacedJSON(found[0].Raw), found[0].Index
			text = before
		}
		m.show("Exported Services", before, text, func(item json.RawMessage, done func(error)) {
			var named struct{ Name string }
			_ = json.Unmarshal(item, &named) // the server says what is missing
			m.send("exportedServicesApply", []any{firstText(named.Name, "default"), index, item}, done)
		})
	})
}

// editIntention reads an intention whole before it shows it: a list has only parts of those
// without an ID.
func (m *consulMesh) editIntention(of *consulIntention) {
	show := func(before, text string) {
		m.show("Intentions", before, text, func(item json.RawMessage, done func(error)) { m.send("intentionUpsert", item, done) })
	}
	if of == nil {
		show("", `{
  "SourceName": "",
  "DestinationName": "",
  "Action": "allow",
  "Permissions": []
}`)
		return
	}
	runMesh(m, "intention", of.names(), func(whole json.RawMessage) {
		text := spacedJSON(whole)
		show(text, text)
	})
}

func (m *consulMesh) ask(message, method string, body any) {
	m.workspace().askConsulLoss(m.id(), redisQuestion{
		title: "Delete", action: "Delete", message: message,
		proceed: func() { runMesh(m, method, body, func(json.RawMessage) { m.load() }) },
	})
}

func (m *consulMesh) removeConfig(of consulConfig) {
	m.ask(trf("Delete %s/%s?", of.Kind, of.Name), "meshConfigDelete", []any{of.Kind, of.Name, of.Index})
}

func (m *consulMesh) removeIntention(of consulIntention) {
	if of.ID != "" {
		m.ask(trf("Delete intention %s?", of.ID), "intentionDelete", of.ID)
		return
	}
	m.ask(trf("Delete intention %s -> %s?", of.From, of.To), "intentionDeleteExact", of.names())
}

// check asks whether one service may call the other.
func (m *consulMesh) check() {
	pair := consulIntention{From: strings.TrimSpace(m.from), To: strings.TrimSpace(m.to)}
	runMesh(m, "intentionCheck", pair.names(), func(reply struct{ Allowed bool }) { m.allowed = &reply.Allowed })
}

func (m *consulMesh) match(by, name string) {
	runMesh(m, "intentionMatch", map[string]string{"by": by, "name": strings.TrimSpace(name)}, func(found []consulIntention) { m.matched = found })
}

func (m *consulMesh) makeToken() {
	name := strings.TrimSpace(m.peer)
	m.workspace().guardConsul(m.id(), tr("Generate token")+": "+name, func() {
		runMesh(m, "peeringToken", map[string]string{"PeerName": name}, func(made struct {
			Token string `json:"PeeringToken"`
		}) {
			m.peer = ""
			m.load()
			m.secret = consulSecret{text: made.Token}
		})
	})
}

func (m *consulMesh) establish() {
	name := strings.TrimSpace(m.peer)
	m.workspace().guardConsul(m.id(), tr("Establish")+": "+name, func() {
		runMesh(m, "peeringEstablish", map[string]string{"PeerName": name, "PeeringToken": strings.TrimSpace(m.token)}, func(json.RawMessage) {
			m.peer, m.token = "", ""
			m.load()
		})
	})
}

// peeringState is how far the connection to another cluster is.
func peeringState(state string) string {
	switch strings.ToLower(state) {
	case "pending":
		return tr("Pending")
	case "establishing":
		return tr("Establishing")
	case "active":
		return tr("Active")
	case "failing":
		return tr("Failing")
	case "deleting":
		return tr("Deleting")
	case "terminated":
		return tr("Terminated")
	}
	return firstText(state, tr("Unknown"))
}
