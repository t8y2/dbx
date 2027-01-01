package main

import (
	"encoding/base64"
	"encoding/json"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const (
	consulQueries     = "queries"
	consulEvents      = "events"
	consulCoordinates = "coordinates"
)

// consulQuery finds instances of a service by more than its name.
type consulQuery struct {
	ID      string `json:"ID"`
	Name    string `json:"Name"`
	Service struct {
		Name string `json:"Service"`
	} `json:"Service"`
}

type consulAnswer struct {
	Nodes []struct {
		Node    consulNode    `json:"Node"`
		Service consulService `json:"Service"`
	} `json:"Nodes"`
	Datacenter string `json:"Datacenter"`
	DNS        struct {
		TTL string `json:"TTL"`
	} `json:"DNS"`
}

type consulEvent struct {
	ID            string          `json:"ID"`
	Name          string          `json:"Name"`
	Payload       string          `json:"Payload"`
	NodeFilter    string          `json:"NodeFilter"`
	ServiceFilter string          `json:"ServiceFilter"`
	TagFilter     string          `json:"TagFilter"`
	Time          json.RawMessage `json:"LTime"`
}

// text is what the event says.
func (e *consulEvent) text() string {
	data, err := base64.StdEncoding.DecodeString(e.Payload)
	if err != nil || !utf8.Valid(data) {
		return e.Payload
	}
	return string(data)
}

// consulCoordinate is where a node is, by how long others take to reach it.
type consulCoordinate struct {
	Node    string `json:"Node"`
	Segment string `json:"Segment"`
	Place   struct {
		Error      float64 `json:"Error"`
		Adjustment float64 `json:"Adjustment"`
		Height     float64 `json:"Height"`
	} `json:"Coord"`
}

// consulTools are prepared queries, events and how far the nodes are from each other
// (ConsulTools.vue).
type consulTools struct {
	page    *consulPage
	part    string
	asked   string
	round   int
	loading bool
	problem string
	busy    bool

	queries       []consulQuery
	name, service string // of the query that is made or changed
	editing       string // its ID, when it is there already
	answer        *consulAnswer
	details       string

	events []consulEvent
	event  consulFired

	coordinates []consulCoordinate
}

// consulFired is an event that is to be sent, and who is to hear it.
type consulFired struct{ name, payload, node, service, tag string }

const consulPayload = 100 // bytes that an event can have

func (e *consulFired) ready() bool {
	name := strings.TrimSpace(e.name)
	return name != "" && !strings.HasPrefix(name, "_") && len(name) <= 256 && len(e.payload) <= consulPayload
}

func (t *consulTools) workspace() *workspace { return t.page.workspace }
func (t *consulTools) id() string            { return t.page.at.ConnectionID }

func (t *consulTools) can() string {
	can := t.page.can
	switch {
	case can == nil:
		return ""
	case t.part == consulQueries:
		return can.Queries
	case t.part == consulEvents:
		return can.Events
	}
	return can.Coordinates
}

// missing reports whether the server has said that it does not have this.
func (t *consulTools) missing() bool {
	can := t.can()
	return can == "unsupported" || can == "disabled" || can == "forbidden"
}

func (t *consulTools) writes() bool { return !t.page.readOnly() && t.can() == consulSupported }

func (t *consulTools) load() {
	t.asked = t.part
	if t.missing() {
		return
	}
	switch t.part {
	case consulQueries:
		readTools(t, "queries", nil, func(found []consulQuery) { t.queries = found })
	case consulEvents:
		readTools(t, "events", struct{}{}, func(found []consulEvent) { t.events = found })
	case consulCoordinates:
		readTools(t, "coordinates", nil, func(found []consulCoordinate) { t.coordinates = found })
	}
}

// readTools reads what a part shows. Only the last read counts.
func readTools[T any](t *consulTools, method string, body any, take func(T)) {
	t.round++
	round := t.round
	t.loading, t.problem = true, ""
	askConsul(t.workspace(), method, t.id(), body, func(reply T, err error) {
		if t.round != round {
			return
		}
		if t.loading = false; err != nil {
			t.problem = err.Error()
			return
		}
		take(reply)
	})
}

// runTool does something and takes the reply.
func runTool[T any](t *consulTools, method string, body any, take func(T)) {
	t.busy, t.problem = true, ""
	askConsul(t.workspace(), method, t.id(), body, func(reply T, err error) {
		if t.busy = false; err != nil {
			t.problem = err.Error()
			return
		}
		take(reply)
	})
}

func (t *consulTools) store() {
	name, service := strings.TrimSpace(t.name), strings.TrimSpace(t.service)
	query := map[string]any{"name": name, "session": "", "service": map[string]any{"Service": service, "Near": "", "OnlyPassing": false, "Tags": []string{}}}
	method, label, body := "queryCreate", "Create", any(query)
	if t.editing != "" {
		method, label, body = "queryUpdate", "Update", []any{t.editing, query}
	}
	t.workspace().guardConsul(t.id(), tr(label)+": "+name, func() {
		runTool(t, method, body, func(json.RawMessage) {
			t.leave()
			t.load()
		})
	})
}

func (t *consulTools) leave() { t.editing, t.name, t.service = "", "", "" }

func (t *consulTools) edit(id string) {
	runTool(t, "query", id, func(raw json.RawMessage) {
		var query consulQuery
		if err := json.Unmarshal(raw, &query); err != nil {
			t.problem = err.Error()
			return
		}
		t.details, t.editing, t.name, t.service = spacedJSON(raw), query.ID, query.Name, query.Service.Name
	})
}

func (t *consulTools) remove(id string) {
	t.workspace().askConsulLoss(t.id(), redisQuestion{
		title: "Delete", action: "Delete", message: trf("Delete prepared query %s?", id),
		proceed: func() {
			runTool(t, "queryDelete", id, func(json.RawMessage) {
				if t.editing == id {
					t.leave()
				}
				t.load()
			})
		},
	})
}

func (t *consulTools) fire() {
	e := t.event
	name := strings.TrimSpace(e.name)
	t.workspace().guardConsul(t.id(), tr("Fire")+": "+name, func() {
		body := map[string]string{
			"name": name, "payloadBase64": base64.StdEncoding.EncodeToString([]byte(e.payload)),
			"nodeFilter": strings.TrimSpace(e.node), "serviceFilter": strings.TrimSpace(e.service), "tagFilter": strings.TrimSpace(e.tag),
		}
		runTool(t, "eventFire", body, func(json.RawMessage) {
			t.event.payload = ""
			t.load()
		})
	})
}

var (
	consulToolParts = words{{consulQueries, "Prepared queries"}, {consulEvents, "Events"}, {consulCoordinates, "Network coordinates"}}
	consulToolHints = map[string]string{
		consulQueries:     "Reusable service-discovery queries stored in Consul. Execute resolves matching healthy service instances; Explain shows the effective query. The simple editor changes only the name and target service, preserving advanced fields already stored by Consul.",
		consulEvents:      "Lightweight, best-effort messages distributed through Consul gossip. Events are transient diagnostics or notifications, not a durable message queue.",
		consulCoordinates: "Read-only network coordinates estimated by Consul to compare network proximity. They are not geographic locations.",
	}
)

func (t *consulTools) declare() {
	if t.page.can != nil && t.asked != t.part {
		t.load()
	}
	ui.Scroll().Fill().Pad(16).Children(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			part, turned := declareConsulBar(t.part, consulToolParts, func() {
				if t.busy || t.loading {
					ui.Spinner().Size(14, 14)
				}
			})
			if turned {
				t.part, t.problem = part, ""
				ui.Canvas().RequestFrame()
			}
			ui.Wrap(tr(consulToolHints[t.part])).FontSize(12).LineHeight(20).Color(mutedInk).FillWidth()
			if can := t.can(); can != consulSupported {
				declareMissing(trf("Capability: %s", consulCans.options().name(can)))
			}
			declareConsulProblem(t.problem)
			ui.Key(t.part)
			ui.Column().FillWidth().Gap(12).Children(func() {
				switch t.part {
				case consulQueries:
					t.declareQueries()
				case consulEvents:
					t.declareEvents()
				case consulCoordinates:
					t.declareCoordinates()
				}
			})
		})
	})
}

func (t *consulTools) declareQueries() {
	if t.writes() {
		ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			lineOf(&t.name, "Query name")
			lineOf(&t.service, "Target service")
			label, icon := "Create", &lucide.Plus
			if t.editing != "" {
				label, icon = "Update", &lucide.Pencil
			}
			if enabled(textButton(label, primaryButton, icon), !t.busy && strings.TrimSpace(t.name) != "" && strings.TrimSpace(t.service) != "").Clicked() {
				ui.After(t.store)
			}
			if t.editing != "" && glyphButton("Cancel edit", 28, lucide.X, 14).Clicked() {
				ui.After(t.leave)
			}
		})
	}
	if !t.missing() {
		consulRows(len(t.queries), t.loading, "No prepared queries", func(i int) { t.declareQuery(t.queries[i]) })
	}
	if t.answer != nil {
		t.declareAnswer()
	}
	if t.details != "" {
		ui.Text(tr("Effective query")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		declareConsulJSON(t.details)
	}
}

func (t *consulTools) declareQuery(query consulQuery) {
	consulRow(firstText(query.Name, query.ID), trf("Target service: %s", query.Service.Name)+" · "+tr("ID")+" "+query.ID, func() {
		act := func(name string, icon gfx.Icon, do func()) {
			if enabled(glyphButton(name, 28, icon, 14), !t.busy).Clicked() {
				ui.After(do)
			}
		}
		act("Execute", lucide.Play, func() {
			t.details = ""
			runTool(t, "queryExecute", map[string]any{"query": query.ID, "limit": 100, "connect": false}, func(answer consulAnswer) { t.answer = &answer })
		})
		act("Explain", lucide.FileSearch, func() {
			runTool(t, "queryExplain", query.ID, func(raw json.RawMessage) { t.details = spacedJSON(raw) })
		})
		if t.writes() {
			act("Edit", lucide.Pencil, func() { t.edit(query.ID) })
			act("Delete", lucide.Trash2, func() { t.remove(query.ID) })
		}
	})
}

func (t *consulTools) declareAnswer() {
	a := t.answer
	told := trf("Execution result · %s instances · %s", strconv.Itoa(len(a.Nodes)), orDash(a.Datacenter))
	if a.DNS.TTL != "" {
		told += " · " + trf("DNS TTL %s", a.DNS.TTL)
	}
	ui.Text(told).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
	consulRows(len(a.Nodes), false, "No service instances matched this query", func(i int) {
		one := a.Nodes[i]
		place := orDash(firstText(one.Service.Address, one.Node.Address))
		if one.Service.Port != 0 {
			place += ":" + strconv.Itoa(one.Service.Port)
		}
		consulRow(one.Service.ID, one.Node.Name, func() { readCell(place).Mono().Color(ink) })
	})
}

func (t *consulTools) declareEvents() {
	e := &t.event
	if t.writes() {
		ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			lineOf(&e.name, "Event name")
			lineOf(&e.payload, "Payload")
			if enabled(textButton("Fire", primaryButton, &lucide.Play), !t.busy && e.ready()).Clicked() {
				ui.After(t.fire)
			}
		})
		ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			lineOf(&e.node, "Node regex (optional)")
			lineOf(&e.service, "Service regex (optional)")
			lineOf(&e.tag, "Tag regex (optional)")
		})
		tint := mutedInk
		if len(e.payload) > consulPayload {
			tint = danger
		}
		ui.Text(trf("Payload %s / 100 bytes", strconv.Itoa(len(e.payload)))).FontSize(11).Color(tint)
	}
	if t.missing() {
		return
	}
	consulRows(len(t.events), t.loading, "No recent events", func(i int) {
		one := t.events[i]
		var about []string
		for _, filter := range [][2]string{{"Node", one.NodeFilter}, {"Service", one.ServiceFilter}, {"Tags", one.TagFilter}} {
			if filter[1] != "" {
				about = append(about, tr(filter[0])+": "+filter[1])
			}
		}
		if one.Payload != "" {
			about = append(about, one.text())
		}
		consulRow(one.Name, orDash(strings.Join(about, " · ")), func() { readCell(trf("LTime %s", strings.Trim(string(one.Time), `"`))) })
	})
}

func (t *consulTools) declareCoordinates() {
	if t.missing() {
		return
	}
	shares := []float32{3, 2, 2, 2, 2}
	row := func(cells []string, tint gfx.Color) {
		ui.Row().FillWidth().PadY(8).DrawOver(drawLowerEdge).Children(func() {
			for i, cell := range cells {
				ui.KeyInt(i)
				ui.Row().Basis(0).Grow(shares[i]).MinWidth(0).PadX(12).Children(func() { readCell(cell).Color(tint) })
			}
		})
	}
	count := len(t.coordinates)
	if count > 0 {
		count++
	}
	consulRows(count, t.loading, "No network coordinates", func(i int) {
		if i == 0 {
			row([]string{tr("Node"), tr("Segment"), tr("Error"), tr("Adjustment"), tr("Height")}, mutedInk)
			return
		}
		one := t.coordinates[i-1]
		number := func(value float64) string { return strconv.FormatFloat(value, 'g', -1, 64) }
		row([]string{one.Node, firstText(one.Segment, tr("default")), number(one.Place.Error), number(one.Place.Adjustment), number(one.Place.Height)}, ink)
	})
}
