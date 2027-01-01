package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"
)

type consulWeights struct {
	Passing int `json:"Passing"`
	Warning int `json:"Warning"`
}

func (w consulWeights) String() string { return fmt.Sprintf("%d / %d", w.Passing, w.Warning) }

type consulAddress struct {
	Address string `json:"Address"`
	Port    int    `json:"Port"`
}

// consulNode is a machine of the catalog.
type consulNode struct {
	ID         string            `json:"ID"`
	Name       string            `json:"Node"`
	Address    string            `json:"Address"`
	Datacenter string            `json:"Datacenter"`
	Meta       map[string]string `json:"NodeMeta"`
}

// consulInstance is a service on a node, as the catalog has it.
type consulInstance struct {
	consulNode
	Kind     string            `json:"ServiceKind"`
	Service  string            `json:"ServiceID"`
	Tags     []string          `json:"ServiceTags"`
	Own      string            `json:"ServiceAddress"`
	Port     int               `json:"ServicePort"`
	About    map[string]string `json:"ServiceMeta"`
	Weights  consulWeights     `json:"ServiceWeights"`
	Created  uint64            `json:"CreateIndex"`
	Modified uint64            `json:"ModifyIndex"`
}

func (i *consulInstance) key() string { return i.Name + "\x00" + i.Service }

// consulService is a service of a node, or of the agent.
type consulService struct {
	Kind       string                   `json:"Kind"`
	ID         string                   `json:"ID"`
	Name       string                   `json:"Service"`
	Tags       []string                 `json:"Tags"`
	Address    string                   `json:"Address"`
	Port       int                      `json:"Port"`
	Meta       map[string]string        `json:"Meta"`
	Weights    consulWeights            `json:"Weights"`
	Places     map[string]consulAddress `json:"TaggedAddresses"`
	Datacenter string                   `json:"Datacenter"`
	TagsChange bool                     `json:"EnableTagOverride"`
}

type consulNodeServices struct {
	Node     consulNode               `json:"Node"`
	Services map[string]consulService `json:"Services"`
}

// consulAgent is who answers at the address of the connection.
type consulAgent struct {
	Node    string `json:"node"`
	Address string `json:"address"`
}

// consulProblem is why a part of a page is not there.
type consulProblem struct{ part, text string }

type consulProblems []consulProblem

// note notes why a part is missing, or with nil that it is not.
func (p *consulProblems) note(part string, err error) {
	*p = slices.DeleteFunc(*p, func(one consulProblem) bool { return one.part == part })
	if err != nil {
		*p = append(*p, consulProblem{part, err.Error()})
	}
}

// consulServices are the services of the catalog, by their names or by their nodes, and those
// of the agent, which can be changed (ConsulServices.vue).
type consulServices struct {
	page    *consulPage
	asked   bool
	round   int // tells the replies of the last load from those it replaced
	loading bool
	byNode  bool
	query   ui.Field
	at      int // page of the list on the left

	tags     map[string][]string // of each service
	nodes    []consulNode
	service  string
	node     string
	problems consulProblems

	instances []consulInstance
	onNode    *consulNodeServices
	picks     int    // tells the reply for what is chosen from one for what was
	open      string // the row that shows more
	rowsAt    int

	local     []consulService
	paused    map[string]bool // those in maintenance
	agent     *consulAgent
	verifying bool
	localFind ui.Field
	localAt   int
	localOpen string
	detail    *consulService
	busy      string // the service of the agent that is changed
	told      string // what was done

	form      consulServiceForm
	watches   bool // the user wants to see what changes
	names     consulFollower
	instanced consulFollower
}

func (s *consulServices) workspace() *workspace { return s.page.workspace }
func (s *consulServices) id() string            { return s.page.at.ConnectionID }

// load reads everything. The catalog and the agent do not wait for each other.
func (s *consulServices) load() {
	w, id := s.workspace(), s.id()
	s.asked = true
	s.round++
	round := s.round
	s.loading, s.problems = true, nil
	askConsul(w, "services", id, struct{}{}, func(list consulList[map[string][]string], err error) {
		if s.round != round {
			return
		}
		if s.problems.note("Catalog services", err); err == nil {
			s.takeServices(list.Items)
		}
		s.settle(false)
	})
	askConsul(w, "nodes", id, struct{}{}, func(list consulList[[]consulNode], err error) {
		if s.round != round {
			return
		}
		if s.problems.note("Catalog nodes", err); err == nil {
			s.takeNodes(list.Items)
		}
		s.settle(true)
	})
	s.loadAgent()
}

func (s *consulServices) takeServices(tags map[string][]string) {
	for _, each := range tags {
		slices.Sort(each)
	}
	s.tags = tags
}

func (s *consulServices) takeNodes(nodes []consulNode) {
	slices.SortFunc(nodes, func(a, b consulNode) int { return cmp.Compare(a.Name, b.Name) })
	s.nodes = nodes
}

// settle chooses the first of the services or the nodes when what was chosen is not among
// them, and reads it if it shows.
func (s *consulServices) settle(nodes bool) {
	if _, ok := s.tags[s.service]; !ok {
		s.service = ""
		if names := s.all(false); len(names) > 0 {
			s.service = names[0]
		}
	}
	if !slices.ContainsFunc(s.nodes, func(n consulNode) bool { return n.Name == s.node }) {
		s.node = ""
		if names := s.all(true); len(names) > 0 {
			s.node = names[0]
		}
	}
	if s.byNode == nodes {
		s.loading = false
		s.readChosen()
	}
}

// all has every service, or every node.
func (s *consulServices) all(nodes bool) []string {
	if !nodes {
		return slices.Sorted(maps.Keys(s.tags))
	}
	var names []string
	for i := range s.nodes {
		if name := s.nodes[i].Name; name != "" {
			names = append(names, name)
		}
	}
	return names
}

// found are the names that the search leaves. A service is found by its tags too.
func (s *consulServices) found() []string {
	query := strings.ToLower(strings.TrimSpace(s.query.Text()))
	return slices.DeleteFunc(s.all(s.byNode), func(name string) bool {
		if !s.byNode {
			name += " " + strings.Join(s.tags[name], " ")
		}
		return !strings.Contains(strings.ToLower(name), query)
	})
}

func (s *consulServices) chosen() string {
	if s.byNode {
		return s.node
	}
	return s.service
}

func (s *consulServices) choose(name string) {
	if s.byNode {
		s.node = name
	} else {
		s.service = name
	}
	s.instances, s.onNode, s.open, s.rowsAt = nil, nil, "", 1
	s.readChosen()
	s.watchChosen()
}

func (s *consulServices) turn(byNode bool) {
	if s.byNode == byNode {
		return
	}
	s.byNode, s.at = byNode, 1
	s.choose(s.chosen())
	if s.watches {
		s.startWatches()
	}
}

func (s *consulServices) readChosen() {
	name := s.chosen()
	s.picks++
	picks := s.picks
	if name == "" {
		s.instances, s.onNode = nil, nil
		return
	}
	w, id := s.workspace(), s.id()
	if s.byNode {
		askConsul(w, "nodeServices", id, name, func(list consulList[consulNodeServices], err error) {
			if s.picks != picks {
				return
			}
			if s.problems.note("Node services", err); err == nil {
				s.onNode = &list.Items
			}
		})
		return
	}
	askConsul(w, "serviceNodes", id, name, func(list consulList[[]consulInstance], err error) {
		if s.picks != picks {
			return
		}
		if s.problems.note("Service instances", err); err == nil {
			s.instances = list.Items
		}
	})
}

// ofNode are the services of the node that is chosen.
func (s *consulServices) ofNode() []consulService {
	if s.onNode == nil {
		return nil
	}
	return sortedServices(s.onNode.Services)
}

func sortedServices(services map[string]consulService) []consulService {
	return slices.SortedFunc(maps.Values(services), func(a, b consulService) int {
		return cmp.Or(cmp.Compare(a.Name, b.Name), cmp.Compare(a.ID, b.ID))
	})
}

// loadAgent reads what runs at the agent, and who it is.
func (s *consulServices) loadAgent() {
	w, id, round := s.workspace(), s.id(), s.round
	s.agent, s.verifying = nil, true
	askConsul(w, "agent", id, nil, func(agent consulAgent, err error) {
		if s.round != round {
			return
		}
		s.verifying = false
		if s.problems.note("Agent", err); err == nil {
			s.agent = &agent
		}
	})
	askConsul(w, "localServices", id, nil, func(services map[string]consulService, err error) {
		if s.round != round {
			return
		}
		if s.problems.note("Local Agent services", err); err == nil {
			s.local = sortedServices(services)
		}
	})
	askConsul(w, "localChecks", id, nil, func(checks map[string]consulCheck, err error) {
		if s.round != round {
			return
		}
		if s.problems.note("Local Agent checks", err); err == nil {
			s.paused = map[string]bool{}
			for _, check := range checks {
				of, named := strings.CutPrefix(check.ID, "_service_maintenance:")
				if named || check.Type == "maintenance" {
					s.paused[firstText(check.Service, of)] = true
				}
			}
		}
	})
}

// foundLocal are the services of the agent that the search leaves.
func (s *consulServices) foundLocal() []consulService {
	query := strings.ToLower(strings.TrimSpace(s.localFind.Text()))
	return slices.DeleteFunc(slices.Clone(s.local), func(one consulService) bool {
		text := strings.Join([]string{one.Name, one.ID, one.Address, strconv.Itoa(one.Port), strings.Join(one.Tags, " "), strings.Join(paired(one.Meta), " ")}, " ")
		return !strings.Contains(strings.ToLower(strings.ReplaceAll(text, "=", " ")), query)
	})
}

// showLocal shows more of a service of the agent, or no more.
func (s *consulServices) showLocal(id string) {
	if s.detail = nil; s.localOpen == id {
		s.localOpen = ""
		return
	}
	s.localOpen = id
	askConsul(s.workspace(), "localService", s.id(), id, func(one consulService, err error) {
		if s.localOpen != id {
			return
		}
		if s.problems.note("Local service details", err); err == nil {
			s.detail = &one
		}
	})
}

// blocked is why the services of the agent cannot be changed, or "".
func (s *consulServices) blocked() string { return s.page.writeBlocked(s.agent) }

func (s *consulServices) maintain(one consulService, on bool) {
	w := s.workspace()
	label := "Disable maintenance"
	if on {
		label = "Enable maintenance"
	}
	w.guardConsul(s.id(), tr(label)+": "+one.ID, func() {
		s.busy, s.told = one.ID, ""
		askConsul(w, "maintainService", s.id(), []any{one.ID, on, tr("DBX user request")}, func(_ json.RawMessage, err error) {
			s.busy = ""
			if s.problems.note("Write operation", err); err == nil {
				s.loadAgent()
			}
		})
	})
}

func (s *consulServices) deregister(one consulService) {
	w, node := s.workspace(), s.page.settings().Target.Node
	w.askConsulLoss(s.id(), redisQuestion{
		title: "Deregister", action: "Deregister",
		message: trf("Deregister local service %s from %s?", one.ID, node),
		details: tr("This removes the service registration and associated checks. The Catalog will sync afterward. The service process keeps running and may register itself again."),
		proceed: func() {
			s.busy, s.told = one.ID, ""
			askConsul(w, "deregisterService", s.id(), one.ID, func(_ json.RawMessage, err error) {
				s.busy = ""
				if s.problems.note("Write operation", err); err != nil {
					return
				}
				if s.localOpen == one.ID {
					s.localOpen = ""
				}
				s.load()
				s.told = trf("Service %s was deregistered from %s. Catalog synchronization may take a moment; the service may reappear if the application registers it again.", one.ID, node)
			})
		},
	})
}

// consulServiceForm registers a service at the agent.
type consulServiceForm struct {
	open                    bool
	name, id, address, tags string
	port                    string
	busy                    bool
}

func (s *consulServices) register() {
	f := &s.form
	name := strings.TrimSpace(f.name)
	if name == "" || f.busy {
		return
	}
	port, err := strconv.Atoi(firstText(strings.TrimSpace(f.port), "0"))
	if err != nil || port < 0 || port > 65535 {
		s.problems.note("Write operation", fmt.Errorf("%s: %s", tr("Port"), f.port))
		return
	}
	tags := []string{}
	for tag := range strings.SplitSeq(f.tags, ",") {
		if tag = strings.TrimSpace(tag); tag != "" {
			tags = append(tags, tag)
		}
	}
	w := s.workspace()
	w.guardConsul(s.id(), tr("Register")+": "+name, func() {
		f.busy = true
		askConsul(w, "registerService", s.id(), map[string]any{
			"id": strings.TrimSpace(f.id), "name": name, "tags": tags, "address": strings.TrimSpace(f.address), "port": port,
			"meta": map[string]string{}, "weights": consulWeights{1, 1}, "kind": "", "enableTagOverride": false, "proxy": nil, "checks": []any{},
		}, func(_ json.RawMessage, err error) {
			f.busy = false
			if s.problems.note("Write operation", err); err != nil {
				return
			}
			s.form = consulServiceForm{}
			s.load()
		})
	})
}

func (s *consulServices) stop() {
	s.watches = false
	s.names.end()
	s.instanced.end()
}

// startWatches hears what comes and goes, in the list and in what is chosen of it.
func (s *consulServices) startWatches() {
	s.watches = true
	w, kind := s.workspace(), "catalogServices"
	if s.byNode {
		kind = "catalogNodes"
	}
	s.names.follow(w, s.id(), "watch", map[string]any{"target": map[string]any{"kind": kind}}, func(reply json.RawMessage) {
		before := s.chosen()
		if kind == "catalogNodes" {
			s.takeNodes(consulItems[[]consulNode](reply))
		} else {
			s.takeServices(consulItems[map[string][]string](reply))
		}
		if s.settle(kind == "catalogNodes"); s.chosen() != before {
			s.watchChosen()
		}
	}, s.lost)
	s.watchChosen()
}

func (s *consulServices) watchChosen() {
	s.instanced.end()
	name := s.chosen()
	if !s.watches || name == "" {
		return
	}
	place := map[string]any{"kind": "catalogServiceNodes", "service": name}
	if s.byNode {
		place = map[string]any{"kind": "catalogNodeServices", "node": name}
	}
	byNode := s.byNode
	s.instanced.follow(s.workspace(), s.id(), "watch", map[string]any{"target": place}, func(reply json.RawMessage) {
		s.picks++ // a slower answer to an older question is out of date
		if byNode {
			of := consulItems[consulNodeServices](reply)
			s.onNode = &of
		} else {
			s.instances = consulItems[[]consulInstance](reply)
		}
	}, s.lost)
}

func (s *consulServices) lost(problem string) {
	s.stop()
	s.problems.note("Watch", fmt.Errorf("%s", problem))
}

func consulItems[T any](reply json.RawMessage) T {
	var list struct {
		Items T `json:"items"`
	}
	_ = json.Unmarshal(reply, &list)
	return list.Items
}
