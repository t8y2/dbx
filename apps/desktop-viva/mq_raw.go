package main

import (
	"encoding/json"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// mqRaw sends any request to the administration of Pulsar (RawApiPanel.vue).
type mqRaw struct {
	page    *mqPage
	request mqRequest
	method  string
	path    string
	query   string
	body    string
	problem string
	common  bool // the usual requests are shown
	answer  *mqRawAnswer
	text    sqlView
}

type mqRawAnswer struct {
	Status int             `json:"status"`
	Body   json.RawMessage `json:"body"`
	Text   string          `json:"text"`
}

// shown is the answer as text.
func (a *mqRawAnswer) shown() string {
	if a.Text != "" {
		return a.Text
	}
	if text, ok := indented(string(a.Body)); ok {
		return text
	}
	return string(a.Body)
}

var mqRawMethods = []string{"GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"}

func newMqRaw(p *mqPage) *mqRaw { return &mqRaw{page: p, method: "GET", path: "/admin/v2/"} }

func (*mqRaw) load() {}

// reads reports whether the request changes nothing.
func (r *mqRaw) reads() bool { return slices.Contains(mqRawMethods[:3], r.method) }

type mqRawExample struct {
	label, about string
	path         string // empty while what it is about is not chosen
	query        string
}

// examples are requests about what the page is at.
func (r *mqRaw) examples() []mqRawExample {
	p := r.page
	part := url.PathEscape
	tenant, namespace, topic, schema := "", "", "", ""
	if p.tenant != "" {
		tenant = "/admin/v2/tenants/" + part(p.tenant)
		if p.namespace != "" {
			inside := part(p.tenant) + "/" + part(p.namespace)
			namespace = "/admin/v2/namespaces/" + inside
			if p.topic != nil {
				domain := "persistent"
				if !p.topic.Persistent {
					domain = "non-persistent"
				}
				topic = "/admin/v2/" + domain + "/" + inside + "/" + part(p.topic.Short)
				schema = "/admin/v2/schemas/" + inside + "/" + part(p.topic.Short) + "/schema"
			}
		}
	}
	below := func(path, more string) string {
		if path == "" {
			return ""
		}
		return path + more
	}
	return []mqRawExample{
		{tr("Broker version"), tr("Broker version string"), "/admin/v2/brokers/version", ""},
		{tr("Cluster list"), tr("List configured Pulsar clusters"), "/admin/v2/clusters", ""},
		{tr("Tenant details"), tr("View adminRoles / allowedClusters"), tenant, ""},
		{tr("Namespace policies"), tr("Raw namespace policies structure"), namespace, ""},
		{tr("Bundle list"), tr("Namespace bundle distribution"), below(namespace, "/bundles"), ""},
		{tr("Topic internal stats"), tr("Ledger / cursor / backlog details"), below(topic, "/internalStats"), ""},
		{tr("Partition metrics"), tr("Per-partition rates, producers, and consumers"), below(topic, "/partitioned-stats"), "perPartition=true"},
		{tr("Latest schema"), tr("Current topic schema definition"), schema, ""},
	}
}

// mqRawQuery reads the parameters, one on a line.
func mqRawQuery(text string) map[string]string {
	query := map[string]string{}
	for line := range strings.Lines(text) {
		if line = strings.TrimSpace(line); line != "" {
			name, value, _ := strings.Cut(line, "=")
			query[strings.TrimSpace(name)] = strings.TrimSpace(value)
		}
	}
	return query
}

func (r *mqRaw) send() {
	p := r.page
	path, body := strings.TrimSpace(r.path), strings.TrimSpace(r.body)
	r.problem, r.answer, r.request.failure = "", nil, ""
	if path == "" {
		r.problem = tr("Request path is required")
		return
	}
	request := map[string]any{"method": r.method, "path": path}
	if query := mqRawQuery(r.query); len(query) > 0 {
		request["query"] = query
	}
	ask := func() {
		mqRead(p, &r.request, "mq.raw", map[string]any{"req": request}, func(answer mqRawAnswer) { r.answer = &answer })
	}
	if r.reads() {
		ask()
		return
	}
	if body != "" {
		if !json.Valid([]byte(body)) {
			r.problem = trf("Invalid JSON body: %s", jsonProblem(body))
			return
		}
		request["body"] = json.RawMessage(body)
	}
	p.workspace.guardMq(p.at, mqOperation(r.method+" "+path, "query", strings.Join(strings.Fields(r.query), " "), "body", body), ask)
}

func jsonProblem(text string) string {
	var any any
	if err := json.Unmarshal([]byte(text), &any); err != nil {
		return err.Error()
	}
	return ""
}

func (r *mqRaw) declare() {
	mqBar("Raw API", func() {
		ui.Spacer()
		label := "Send request"
		if r.request.busy {
			label = "Sending..."
		}
		if enabled(pageButton(label, nil, primaryButton), !r.request.busy).Clicked() {
			ui.After(r.send)
		}
	})
	if failure := firstText(r.problem, r.request.failure); failure != "" {
		mqFailure(failure)
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Pad(16).Gap(16).Children(func() {
			if mqFold(&r.common, "Common endpoints", false) {
				mqHint(tr("Fill request from current selection"))
				r.declareExamples()
			}
			ui.Key("request")
			ui.Row().FillWidth().Gap(12).Children(func() {
				ui.Key("method")
				ui.Column().Width(130).Shrink(0).Children(func() {
					mqField(tr("Method"), func() {
						ui.Select(&r.method, mqRawMethods, func(method string) string { return method }).Label(tr("Method")).FillWidth()
					})
				})
				ui.Key("path")
				ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
					mqField(tr("Path"), func() {
						if ui.TextField(&r.path, tr("Path"), "/admin/v2/...").FillWidth().Submitted() {
							ui.After(r.send)
						}
					})
				})
			})
			mqField(tr("Query parameters"), func() {
				ui.TextArea(&r.query, tr("Query parameters"), tr("key=value, one per line")).FillWidth().Height(64).Mono().FontSize(13)
			})
			ui.Key("body")
			ui.Column().FillWidth().Gap(6).Children(func() {
				ui.Row().FillWidth().Items(ui.Center).Children(func() {
					ui.Text(tr("JSON Body")).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
					ui.Spacer()
					if enabled(mqAction("Format", outlineButton), !r.reads() && strings.TrimSpace(r.body) != "").Clicked() {
						if text, ok := indented(r.body); ok {
							r.body, r.problem = text, ""
						} else {
							r.problem = trf("Invalid JSON body: %s", jsonProblem(r.body))
						}
						ui.Canvas().RequestFrame()
					}
				})
				ui.TextArea(&r.body, tr("JSON Body"), tr("e.g. {\"key\":\"value\"}")).FillWidth().Height(140).Mono().FontSize(13).Disabled(r.reads())
			})
			r.declareAnswer()
		})
	})
}

func (r *mqRaw) declareAnswer() {
	ui.Key("answer")
	ui.Column().FillWidth().Gap(10).Children(func() {
		ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
			ui.Text(tr("Response")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
			if r.answer != nil {
				tint := green500
				if r.answer.Status >= 400 {
					tint = danger
				}
				mqBadge("HTTP "+strconv.Itoa(r.answer.Status), tint)
				if r.answer.Text != "" {
					ui.Text(tr("Text response")).FontSize(12).Color(mutedInk)
				}
			}
			if r.request.busy {
				ui.Spinner().Size(14, 14)
			}
		})
		if r.answer == nil {
			mqHint(tr("No request sent yet"))
			return
		}
		ui.Column().FillWidth().Height(360).Radius(6).Border(1, hairline).Clip().Children(func() {
			r.text.declare("Response", r.answer.shown(), dialectFor("")).Fill()
		})
	})
}

func (r *mqRaw) declareExamples() {
	examples := r.examples()
	ui.Column().FillWidth().Gap(8).Children(func() {
		for i := 0; i < len(examples); i += 2 {
			ui.Key(examples[i].label)
			ui.Row().FillWidth().Gap(8).Children(func() {
				for _, example := range examples[i:min(i+2, len(examples))] {
					ui.Key(example.label)
					button := ui.ButtonBase(example.label).Basis(0).Grow(1).MinWidth(0).Height(50).PadX(12).Gap(12).Items(ui.Center).Radius(6).Border(1, hairline).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
					button.Children(func() {
						ui.Text("GET").FontSize(12).Weight(gfx.WeightSemibold).Color(blue500)
						ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
							ui.Text(example.label).FontSize(13).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
							ui.Text(example.about).FontSize(12).Color(mutedInk).Ellipsis()
						})
					})
					if enabled(button, example.path != "").Clicked() {
						r.method, r.path, r.query, r.body = "GET", example.path, example.query, ""
						r.answer, r.problem, r.request.failure = nil, "", ""
						ui.Canvas().RequestFrame()
					}
				}
			})
		}
	})
}
