package main

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// solrForm is what a search is made of, as solrAdmin.ts takes it. Numbers are as they are
// typed.
type solrForm struct {
	Handler    string         `json:"handler"`
	Query      string         `json:"q"`
	Operator   string         `json:"qop"`
	Filters    []string       `json:"fq"`
	Sort       string         `json:"sort"`
	Start      string         `json:"start"`
	Rows       string         `json:"rows"`
	Fields     string         `json:"fl"`
	Default    string         `json:"df"`
	Paramsets  []string       `json:"useParams"`
	Writer     string         `json:"wt"`
	Indent     bool           `json:"indent"`
	Debug      bool           `json:"debugQuery"`
	Parser     string         `json:"defType"`
	Highlight  solrHighlight  `json:"hl"`
	Facet      solrFacet      `json:"facet"`
	Spatial    solrSpatial    `json:"spatial"`
	Spellcheck solrSpellcheck `json:"spellcheck"`
	Raw        []solrParam    `json:"rawParams"`
	JSON       string         `json:"jsonQuery"`
}

type solrHighlight struct {
	On       bool   `json:"enabled"`
	Fields   string `json:"fl"`
	Snippets string `json:"snippets"`
	Size     string `json:"fragsize"`
	Before   string `json:"simplePre"`
	After    string `json:"simplePost"`
	Match    bool   `json:"requireFieldMatch"`
	Merge    bool   `json:"mergeContiguous"`
}

type solrFacet struct {
	On      bool     `json:"enabled"`
	Queries []string `json:"queries"`
	Fields  []string `json:"fields"`
	Prefix  string   `json:"prefix"`
	Sort    string   `json:"sort"`
	Limit   string   `json:"limit"`
	Offset  string   `json:"offset"`
	Least   string   `json:"mincount"`
	Missing bool     `json:"missing"`
}

type solrSpatial struct {
	On       bool   `json:"enabled"`
	Point    string `json:"pt"`
	Field    string `json:"sfield"`
	Distance string `json:"d"`
	Circle   bool   `json:"geofilt"`
	Box      bool   `json:"bbox"`
}

type solrSpellcheck struct {
	On         bool   `json:"enabled"`
	Query      string `json:"q"`
	Build      bool   `json:"build"`
	Collate    bool   `json:"collate"`
	Count      string `json:"count"`
	Dictionary string `json:"dictionary"`
	Popular    bool   `json:"onlyMorePopular"`
}

type solrParam struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

func newSolrForm() solrForm {
	return solrForm{
		Handler: "/select", Query: "*:*", Filters: []string{}, Start: "0", Rows: "10", Paramsets: []string{}, Writer: "json", Indent: true,
		Facet: solrFacet{Queries: []string{}, Fields: []string{}}, Raw: []solrParam{},
	}
}

// solrQuery is the form for a search and what came back.
type solrQuery struct {
	page      *solrPage
	form      solrForm
	json      ui.Field
	paramsets []string

	asked   string // the form the text is made of, or is asked for
	request struct {
		Text    string `json:"text"`
		Problem string `json:"problem"` // why the JSON that was written is none
	}

	rows    *queryTab
	failure string
	found   *int64
	raw     bool
	tree    jsonTree
}

func (q *solrQuery) init(p *solrPage) {
	q.page, q.form = p, newSolrForm()
	q.rows = newQueryTab(p.workspace, p.id, "", p.at)
	q.rows.asker, q.rows.output = q, true
	q.rows.results.init(q.rows)
}

// refresh sends the search again.
func (q *solrQuery) refresh() { q.run() }

// forget drops what came back, which is of another core.
func (q *solrQuery) forget() {
	q.failure = ""
	q.rows.results.show(q.page.at, "", queryPageReply{})
}

// write asks for the text of what is in the form, after it has changed.
func (q *solrQuery) write() {
	q.form.JSON = q.json.Text()
	form, err := json.Marshal(q.form)
	asked := q.page.core + "\n" + string(form)
	if err != nil || asked == q.asked {
		return
	}
	q.asked = asked
	w, core := q.page.workspace, q.page.core
	w.background.run(func() func() {
		request := q.request
		request.Problem = ""
		err := w.core.call("solr.request", map[string]any{"core": core, "form": json.RawMessage(form)}, &request)
		return func() {
			if q.asked != asked {
				return
			}
			if q.request = request; err != nil {
				q.failure = err.Error()
			}
		}
	})
}

// run sends the search. The handler is the user's to choose, so it can also be one that writes.
func (q *solrQuery) run() {
	pane, w := &q.rows.results, q.page.workspace
	if pane.loading || q.request.Text == "" {
		return
	}
	if q.failure = ""; q.request.Problem != "" {
		q.failure = trf("Invalid JSON: %s", q.request.Problem)
		return
	}
	at, text, core := target{ConnectionID: q.page.at.ConnectionID, Database: elasticPlace}, q.request.Text, q.page.core
	w.changes.gate.ask(q.rows, at, text, func() {
		pane.load(func() func() {
			reply, err := w.core.runQuery(at, place{}, text, resultPage{}, nil)
			var body string
			var found *int64
			if err == nil {
				body = reply.result.Body
				_ = w.core.call("solr.found", map[string]string{"body": body}, &found) // an answer can do without
			}
			return func() {
				switch {
				case q.page.core != core:
				case err != nil:
					q.forget()
					q.failure = err.Error()
				default:
					q.found, q.raw = found, len(reply.result.Columns) == 0
					q.tree.show(body, 2)
					pane.show(at, text, reply)
					pane.view = tableData
				}
			}
		})
	})
}

func (q *solrQuery) declare() {
	q.write()
	scroll := ui.Scroll().FillWidth().Basis(0).Grow(1)
	scroll.Children(func() {
		ui.Column().FillWidth().Pad(16).Gap(12).Children(func() {
			q.declareForm()
			q.declareResult()
		})
	})
}

// solrLine is a line of fields that share its width.
func solrLine(body func()) { ui.Row().FillWidth().Gap(8).Children(body) }

func solrPart(label string) ui.Box {
	ui.Key(label)
	return ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2)
}

func solrInput(label string, value *string, example string) {
	solrPart(label).Children(func() {
		fieldLabel(label)
		solrValue(label, value, example)
	})
}

func solrValue(label string, value *string, example string) ui.Box {
	return ui.TextField(value, label, example).FillWidth().Height(32).Mono().FontSize(14)
}

func solrChoice(label string, value *string, choices []string, none string) {
	solrPart(label).Children(func() {
		fieldLabel(label)
		chosen := ui.Select(value, choices, func(choice string) string { return firstText(choice, none) }).Label(label).FillWidth().Height(32).FontSize(12)
		if *value == "" {
			chosen.Color(mutedInk)
		}
	})
}

func solrFlag(label string, on *bool) ui.Box {
	return ui.Checkbox(on, label).Height(16).FontSize(12).Weight(gfx.WeightRegular).Gap(6)
}

// solrFlags stand below each other beside the fields.
func solrFlags(body func()) {
	ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(6).Justify(ui.Center).Children(body)
}

// solrSeveral is a field that can be given more than once.
func solrSeveral(label string, values *[]string) {
	fieldLabel(label)
	for i := range *values {
		ui.KeyInt(i)
		ui.Row().FillWidth().Gap(4).MarginBottom(4).Children(func() {
			solrValue(fmt.Sprintf("%s %d", label, i+1), &(*values)[i], "").Basis(0).Grow(1)
			if solrLess(label) {
				ui.After(func() { *values = append((*values)[:i], (*values)[i+1:]...) })
			}
		})
	}
	if solrMore(label) {
		ui.After(func() { *values = append(*values, "") })
	}
}

func solrLess(label string) bool {
	button := ui.ButtonBase(trf("Remove %s", label)).Size(32, 32).Shrink(0).Radius(6).Center().Background(raised).Border(1, hairline).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	return button.Children(func() { ui.Icon(lucide.Minus).Size(14, 14).Color(ink) }).Clicked()
}

func solrMore(label string) bool {
	button := ui.ButtonBase("+ " + label).Height(28).PadX(8).Radius(6).Items(ui.Center).Self(ui.Start).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	return button.Children(func() { ui.Text("+ " + label).FontSize(12).Weight(gfx.WeightMedium).Color(ink) }).Clicked()
}

// solrGroup is a part of the form that counts only when it is ticked.
func solrGroup(label string, on *bool, body func()) {
	ui.Key(label)
	ui.Column().FillWidth().Pad(8).Gap(8).Radius(4).Border(1, hairline).Children(func() {
		solrFlag(label, on).Weight(gfx.WeightMedium)
		if *on {
			body()
		}
	})
}

func (q *solrQuery) declareForm() {
	f := &q.form
	solrLine(func() {
		solrInput("Request-Handler (qt)", &f.Handler, "/select")
		solrChoice("defType", &f.Parser, []string{"", "lucene", "dismax", "edismax"}, tr("default parser"))
	})
	solrLine(func() { solrInput("q", &f.Query, "*:*") })
	solrLine(func() {
		solrChoice("q.op", &f.Operator, []string{"", "OR", "AND"}, "OR / AND")
		solrInput("sort", &f.Sort, "field asc/desc")
	})
	solrLine(func() { solrPart("fq").Children(func() { solrSeveral("fq", &f.Filters) }) })
	solrLine(func() {
		solrInput("start", &f.Start, "0")
		solrInput("rows", &f.Rows, "10")
		solrInput("fl", &f.Fields, "")
		solrInput("df", &f.Default, "")
	})
	solrLine(func() {
		if len(q.paramsets) > 0 {
			solrPart("useParams").Children(func() {
				fieldLabel(tr("paramset(s)"))
				ui.Flow().FillWidth().PadTop(4).Gap(4).Children(func() {
					for _, name := range q.paramsets {
						q.declareParamset(name)
					}
				})
			})
		}
		solrPart("wt").Children(func() {
			solrLine(func() {
				solrChoice("wt", &f.Writer, []string{"json", "xml", "csv", "python", "ruby", "php", "raw"}, "json")
			})
			solrFlag("indent on", &f.Indent).MarginTop(6)
			solrFlag("debugQuery", &f.Debug).MarginTop(4)
		})
		if len(q.paramsets) == 0 {
			ui.Column().Basis(0).Grow(1)
		}
	})
	solrGroup("hl", &f.Highlight.On, func() {
		h := &f.Highlight
		solrLine(func() {
			solrInput("hl.fl", &h.Fields, "")
			solrInput("hl.snippets", &h.Snippets, "")
			solrInput("hl.fragsize", &h.Size, "")
		})
		solrLine(func() {
			solrInput("hl.simple.pre", &h.Before, "<em>")
			solrInput("hl.simple.post", &h.After, "</em>")
			solrFlags(func() { solrFlag("hl.requireFieldMatch", &h.Match); solrFlag("hl.mergeContiguous", &h.Merge) })
		})
	})
	solrGroup("facet", &f.Facet.On, func() {
		c := &f.Facet
		solrLine(func() {
			solrPart("facet.field").Children(func() { solrSeveral("facet.field", &c.Fields) })
			solrPart("facet.query").Children(func() { solrSeveral("facet.query", &c.Queries) })
		})
		solrLine(func() {
			solrInput("facet.prefix", &c.Prefix, "")
			solrInput("facet.sort", &c.Sort, "count/index")
			solrInput("facet.limit", &c.Limit, "")
			solrInput("facet.offset", &c.Offset, "")
		})
		solrLine(func() {
			solrInput("facet.mincount", &c.Least, "")
			solrFlags(func() { solrFlag("facet.missing", &c.Missing) })
			ui.Column().Basis(0).Grow(2).MarginLeft(8)
		})
	})
	solrGroup("spatial", &f.Spatial.On, func() {
		s := &f.Spatial
		solrLine(func() {
			solrInput("pt", &s.Point, "lat,lng")
			solrInput("sfield", &s.Field, "")
			solrInput("d", &s.Distance, "km")
			solrFlags(func() { solrFlag("geofilt", &s.Circle); solrFlag("bbox", &s.Box) })
		})
	})
	solrGroup("spellcheck", &f.Spellcheck.On, func() {
		s := &f.Spellcheck
		solrLine(func() {
			solrInput("spellcheck.q", &s.Query, "")
			solrInput("spellcheck.count", &s.Count, "")
			solrInput("spellcheck.dictionary", &s.Dictionary, "")
			solrFlags(func() {
				solrFlag("build", &s.Build)
				solrFlag("collate", &s.Collate)
				solrFlag("onlyMorePopular", &s.Popular)
			})
		})
	})
	q.declareRaw()
	ui.Column().FillWidth().Gap(4).Children(func() {
		ui.Row().Gap(4).Children(func() {
			fieldLabel("JSON Query")
			ui.Text("(" + tr("non-empty switches to POST JSON DSL") + ")").FontSize(12).LineHeight(16).Color(mutedInk)
		})
		ui.TextArea(&q.json, "JSON Query", `{"query":"code:BLOMUS*","limit":20}`).FillWidth().Height(82).MinHeight(1).Pad(8).FontSize(12).LineHeight(16).Mono()
	})
	ui.Wrap(q.request.Text).FontSize(11).LineHeight(16.5).Mono().Color(ink).OverflowWrap(ui.OverflowWrapAnywhere).FillWidth().Pad(8).Radius(4).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4))
	ui.Row().Gap(8).Children(func() {
		busy := q.rows.results.loading
		if enabled(textButton("Execute Query", primaryButton, nil), !busy).Clicked() {
			ui.After(q.run)
		}
		if textButton("Open in console", outlineButton, nil).Clicked() {
			ui.After(func() {
				p := q.page
				p.workspace.openQuery(fmt.Sprintf("%s - query", p.core), target{ConnectionID: p.at.ConnectionID, Database: elasticPlace}, q.request.Text)
			})
		}
		if busy {
			ui.Spinner().Size(14, 14).Self(ui.Center)
		}
	})
	if q.failure != "" {
		ui.Row().FillWidth().Gap(8).Children(func() {
			ui.Icon(lucide.TriangleAlert).Size(16, 16).Color(danger).Shrink(0)
			ui.Wrap(q.failure).FontSize(12).LineHeight(16).Mono().Color(danger).Basis(0).Grow(1)
		})
	}
}

func (q *solrQuery) declareParamset(name string) {
	ui.Key(name)
	at := -1
	for i, used := range q.form.Paramsets {
		if used == name {
			at = i
		}
	}
	button, tint := ui.ButtonBase(name).Height(20).PadX(8).Radius(6).Items(ui.Center).Focus(focusLook()), ink
	if at >= 0 {
		button, tint = button.Background(primaryInk), onPrimary
	} else {
		button = button.Border(1, hairline)
	}
	if button.Children(func() { ui.Text(name).FontSize(12).Weight(gfx.WeightMedium).Color(tint) }).Clicked() {
		ui.After(func() {
			if used := q.form.Paramsets; at >= 0 {
				q.form.Paramsets = append(used[:at], used[at+1:]...)
			} else {
				q.form.Paramsets = append(used, name)
			}
		})
	}
}

func (q *solrQuery) declareRaw() {
	raw := &q.form.Raw
	ui.Column().FillWidth().Gap(4).Children(func() {
		fieldLabel("Raw Query Parameters")
		for i := range *raw {
			ui.KeyInt(i)
			ui.Row().FillWidth().Gap(4).Children(func() {
				number := strconv.Itoa(i + 1)
				solrValue("key "+number, &(*raw)[i].Key, "key").Width(192).Shrink(0)
				solrValue("value "+number, &(*raw)[i].Value, "value").Basis(0).Grow(1)
				if solrLess("param " + number) {
					ui.After(func() { *raw = append((*raw)[:i], (*raw)[i+1:]...) })
				}
			})
		}
		if solrMore("param") {
			ui.After(func() { *raw = append(*raw, solrParam{}) })
		}
	})
}

// declareResult is what came back: a grid, or the answer as it was.
func (q *solrQuery) declareResult() {
	pane := &q.rows.results
	current := pane.current()
	if current == nil {
		return
	}
	result := &current.result
	rule()
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		if q.found != nil {
			solrChip(fmt.Sprintf("numFound: %d", *q.found))
		}
		solrBadge(fmt.Sprintf("%d %s", len(result.Rows), tr("rows")), false)
		ui.Text(fmt.Sprintf("%.0f ms", result.ExecutionMS)).FontSize(12).Color(mutedInk)
		if strings.TrimSpace(result.Body) != "" && len(result.Columns) > 0 {
			other := "Raw JSON"
			if q.raw {
				other = trIn("solrAdmin.queryForm.tableView", "Table")
			}
			if compactButton(other, nil).Clicked() {
				q.raw = !q.raw
			}
		}
	})
	if q.raw {
		q.tree.size = 14
		q.tree.declare("Raw JSON").FillWidth().Height(q.tree.height(480))
		return
	}
	ui.Column().FillWidth().Height(360).Radius(4).Border(1, hairline).Pad(1).Children(pane.declareAnswer)
}
