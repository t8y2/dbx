package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/vivaui/viva/ui"
)

// consulCheck is a test of a node or a service, and how it went.
type consulCheck struct {
	Node        string          `json:"Node"`
	ID          string          `json:"CheckID"`
	Name        string          `json:"Name"`
	Status      string          `json:"Status"`
	Notes       string          `json:"Notes"`
	Output      string          `json:"Output"`
	Service     string          `json:"ServiceID"`
	ServiceName string          `json:"ServiceName"`
	Tags        []string        `json:"ServiceTags"`
	Type        string          `json:"Type"`
	Definition  json.RawMessage `json:"Definition"`
	Created     uint64          `json:"CreateIndex"`
	Modified    uint64          `json:"ModifyIndex"`
	Paused      bool            `json:"Maintenance"`
}

const (
	consulPassing  = "passing"
	consulWarning  = "warning"
	consulCritical = "critical"
	consulPaused   = "maintenance"
	consulAny      = "any"
	consulTTL      = "ttl"
)

func (c *consulCheck) key() string { return c.Node + "\x00" + c.ID }

// state is how the check went. In maintenance, which an agent only tells by the type, it does
// not count.
func (c *consulCheck) state() string {
	if c.Paused || c.Type == consulPaused {
		return consulPaused
	}
	return strings.ToLower(firstText(c.Status, "unknown"))
}

// sort is how the service is tested. An agent names it and the catalog only defines it.
func (c *consulCheck) sort() string {
	if c.Paused {
		return consulPaused
	}
	var defined struct{ TTL, HTTP, TCP, GRPC string }
	_ = json.Unmarshal(c.Definition, &defined) // one of another shape has none of these
	switch {
	case defined.TTL != "":
		return consulTTL
	case defined.HTTP != "":
		return "http"
	case defined.TCP != "":
		return "tcp"
	case defined.GRPC != "":
		return "grpc"
	case c.Type != "":
		return strings.ToLower(strings.TrimSpace(c.Type))
	case c.Service != "":
		return "service"
	}
	return "node"
}

// consulHealthy is an instance of a service with the checks that are about it.
type consulHealthy struct {
	Node    consulNode    `json:"Node"`
	Service consulService `json:"Service"`
	Checks  []consulCheck `json:"Checks"`
}

const (
	consulByState   = "state"
	consulByNode    = "node"
	consulByService = "service"
)

// consulHealth are the checks of the cluster, by how they went or by what they are about, and
// those of the agent, which can be changed (ConsulHealth.vue).
type consulHealth struct {
	page    *consulPage
	asked   bool
	round   int // tells the replies of the last load from those it replaced
	loading bool
	by      string
	state   string // that the checks are asked for
	name    string // of the node or the service they are asked for
	draft   string

	find   ui.Field
	status string // that are shown of those
	sort   string

	checks    []consulCheck
	instances []consulHealthy
	local     []consulCheck
	agent     *consulAgent
	verifying bool
	problems  consulProblems
	picked    string // the check that shows more

	at, instancesAt, localAt int

	busy     string // the check of the agent that is changed
	form     consulCheckForm
	follower consulFollower
}

func (h *consulHealth) workspace() *workspace { return h.page.workspace }
func (h *consulHealth) id() string            { return h.page.at.ConnectionID }

// question is what the checks are asked for, or "".
func (h *consulHealth) question() string {
	if h.by == consulByState {
		return h.state
	}
	return h.name
}

func (h *consulHealth) load() {
	w, id := h.workspace(), h.id()
	h.asked = true
	h.round++
	round := h.round
	h.loading, h.problems = true, nil
	h.ask(round)
	h.agent, h.verifying = nil, true
	askConsul(w, "agent", id, nil, func(agent consulAgent, err error) {
		if h.round != round {
			return
		}
		h.verifying = false
		if h.problems.note("Agent", err); err == nil {
			h.agent = &agent
		}
	})
	askConsul(w, "localChecks", id, nil, func(checks map[string]consulCheck, err error) {
		if h.round != round {
			return
		}
		if h.problems.note("Local Agent checks", err); err == nil {
			h.local = slices.SortedFunc(maps.Values(checks), func(a, b consulCheck) int {
				return cmp.Or(cmp.Compare(a.Name, b.Name), cmp.Compare(a.ID, b.ID))
			})
		}
	})
}

func (h *consulHealth) ask(round int) {
	question := h.question()
	if question == "" {
		h.checks, h.instances, h.loading = nil, nil, false
		return
	}
	if h.by == consulByService {
		askConsul(h.workspace(), "instances", h.id(), question, func(list consulList[[]consulHealthy], err error) {
			if h.round != round {
				return
			}
			h.loading = false
			if h.problems.note("Health checks", err); err == nil {
				h.takeInstances(list.Items)
			}
		})
		return
	}
	method := "healthInState"
	if h.by == consulByNode {
		method = "healthOfNode"
	}
	askConsul(h.workspace(), method, h.id(), question, func(list consulList[[]consulCheck], err error) {
		if h.round != round {
			return
		}
		h.loading = false
		if h.problems.note("Health checks", err); err == nil {
			h.checks, h.instances = list.Items, nil
		}
	})
}

// takeInstances takes the checks of a service. Those of a node come with each instance on it.
func (h *consulHealth) takeInstances(instances []consulHealthy) {
	h.instances, h.checks = instances, nil
	seen := map[string]bool{}
	for i := range instances {
		for _, check := range instances[i].Checks {
			if !seen[check.key()] {
				seen[check.key()] = true
				h.checks = append(h.checks, check)
			}
		}
	}
}

// reload asks for something else, and goes on to watch that if it was watched.
func (h *consulHealth) reload() {
	watches := h.follower.running()
	h.follower.end()
	h.picked, h.checks, h.instances = "", nil, nil
	h.load()
	if watches {
		h.watch()
	}
}

func (h *consulHealth) turn(by string) {
	if h.by != by {
		h.by, h.name, h.draft = by, "", ""
		h.reload()
	}
}

// matches reports whether a check is among what the user wants to see.
func (h *consulHealth) matches(c *consulCheck) bool {
	if h.status != consulAny && c.state() != h.status || h.sort != consulAny && c.sort() != h.sort {
		return false
	}
	text := strings.Join([]string{c.Name, c.ID, c.Node, c.ServiceName, c.Service, c.Output, c.Notes, c.Type, strings.Join(c.Tags, " "), string(c.Definition)}, " ")
	return strings.Contains(strings.ToLower(text), strings.ToLower(strings.TrimSpace(h.find.Text())))
}

func (h *consulHealth) found(checks []consulCheck) []consulCheck {
	var found []consulCheck
	for i := range checks {
		if h.matches(&checks[i]) {
			found = append(found, checks[i])
		}
	}
	return found
}

func (h *consulHealth) narrowed() bool {
	return strings.TrimSpace(h.find.Text()) != "" || h.status != consulAny || h.sort != consulAny
}

func (h *consulHealth) narrow() { h.at, h.localAt, h.picked = 1, 1, "" }

func (h *consulHealth) widen() {
	h.find = ui.Field{}
	h.status, h.sort = consulAny, consulAny
	h.narrow()
}

// sorts are the ways that something here is tested.
func (h *consulHealth) sorts() []string {
	var sorts []string
	for _, checks := range [][]consulCheck{h.checks, h.local} {
		for i := range checks {
			sorts = append(sorts, checks[i].sort())
		}
	}
	slices.Sort(sorts)
	return slices.Compact(sorts)
}

func (h *consulHealth) watch() {
	question := h.question()
	if question == "" {
		return
	}
	place := map[string]any{"kind": "healthState", "state": question}
	switch h.by {
	case consulByNode:
		place = map[string]any{"kind": "healthNode", "node": question}
	case consulByService:
		place = map[string]any{"kind": "healthServiceInstances", "service": question, "passing": nil}
	}
	instances := h.by == consulByService
	h.follower.follow(h.workspace(), h.id(), "watch", map[string]any{"target": place}, func(reply json.RawMessage) {
		if instances {
			h.takeInstances(consulItems[[]consulHealthy](reply))
		} else {
			h.checks = consulItems[[]consulCheck](reply)
		}
	}, func(problem string) { h.problems.note("Watch", fmt.Errorf("%s", problem)) })
}

func (h *consulHealth) blocked() string { return h.page.writeBlocked(h.agent) }

// write changes something at the agent and reads what it has then.
func (h *consulHealth) write(id, method string, body any, done func()) {
	h.busy = id
	askConsul(h.workspace(), method, h.id(), body, func(_ json.RawMessage, err error) {
		h.busy = ""
		if h.problems.note("Write operation", err); err != nil {
			return
		}
		if done != nil {
			done()
		}
		h.load()
	})
}

// tell tells the agent how a check went that waits to be told.
func (h *consulHealth) tell(c consulCheck, status string) {
	h.workspace().guardConsul(h.id(), c.ID+": "+status, func() {
		h.write(c.ID, "passCheck", []string{c.ID, status}, nil)
	})
}

func (h *consulHealth) deregister(c consulCheck) {
	h.workspace().askConsulLoss(h.id(), redisQuestion{
		title: "Deregister", action: "Deregister",
		message: trf("Deregister check %s from %s?", c.ID, h.page.settings().Target.Node),
		proceed: func() { h.write(c.ID, "deregisterCheck", c.ID, nil) },
	})
}

// consulCheckForm registers a check at the agent.
type consulCheckForm struct {
	open                                   bool
	name, id, service                      string
	sort                                   string
	endpoint, args, ttl, interval, timeout string
}

func newConsulCheckForm() consulCheckForm {
	return consulCheckForm{sort: consulTTL, ttl: "30s", interval: "10s", timeout: "2s"}
}

func (f *consulCheckForm) definition() map[string]any {
	if f.sort == consulTTL {
		return map[string]any{"type": consulTTL, "ttl": f.ttl}
	}
	made := map[string]any{"type": f.sort, "interval": f.interval, "timeout": f.timeout}
	args := append([]string{}, strings.Fields(f.args)...)
	switch f.sort {
	case "http":
		made["url"], made["method"], made["tlsSkipVerify"] = f.endpoint, "GET", false
	case "tcp":
		made["address"] = f.endpoint
	case "grpc":
		made["address"], made["tls"] = f.endpoint, false
	case "docker":
		made["containerId"], made["shell"], made["args"] = f.endpoint, "", args
	case "script":
		made["args"] = args
	}
	return made
}

func (h *consulHealth) register() {
	f := &h.form
	name := strings.TrimSpace(f.name)
	if name == "" || h.busy != "" || h.blocked() != "" {
		return
	}
	check := map[string]any{"id": strings.TrimSpace(f.id), "name": name, "notes": "", "serviceId": strings.TrimSpace(f.service), "status": consulCritical, "definition": f.definition()}
	h.workspace().guardConsul(h.id(), tr("Register")+": "+name, func() {
		h.write(name, "registerCheck", check, func() { h.form = newConsulCheckForm() })
	})
}
