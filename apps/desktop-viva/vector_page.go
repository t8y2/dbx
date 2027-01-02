package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const vectorsKind tabKind = "vector"

// vectorPage is a tab on a collection of vectors, as VectorBrowser.vue: a request to change
// and to send, over what came back. That is the result area of a tab of its own, which is
// not among those of the window.
type vectorPage struct {
	serverPage
	object objectRequest // whose signature is what requests call it
	about  vectorCollection
	rows   *queryTab

	mode    vectorMode
	request ui.Field
	given   string // the request as it was written for the user
	search  string
	top     int
	// The facts about the collection, of which the requests are made.
	learning, known bool
	waits           bool // the request, for them
	done            bool // what was sent last has changed the collection
}

const mostFound = 1000

func (w *workspace) openVectors(object objectRequest) {
	for _, tab := range w.tabs {
		if page, ok := tab.(*vectorPage); ok && page.object.target == object.target && page.object.Name == object.Name {
			w.activate(page)
			return
		}
	}
	w.insertTab(len(w.tabs), newVectorPage(w, object))
}

func newVectorPage(w *workspace, object objectRequest) *vectorPage {
	p := &vectorPage{serverPage: w.serverPage(object.target), object: object, mode: vectorBrowse, top: 10}
	p.about = vectorCollection{databaseType: w.databaseType(object.target), database: object.Database, id: firstText(object.Signature, object.Name)}
	p.rows = newQueryTab(w, p.id, object.Name, object.target)
	p.rows.asker, p.rows.output = p, true
	pane := &p.rows.results
	pane.init(p.rows)
	// As in the web client, a collection without rows on screen has the bar of an empty
	// result below it.
	pane.results = []*statementResult{pane.newResult(p.at, statementRun{ran: true, result: queryResult{ExecutionMS: -1}}, true)}
	p.reset()
	return p
}

func (*vectorPage) kind() tabKind       { return vectorsKind }
func (p *vectorPage) baseTitle() string { return cmp.Or(p.title, p.about.id) } // as the web client names it
func (*vectorPage) icon() (gfx.Icon, gfx.Color) {
	return *vectorIcon.icon, vectorIcon.color
}

func (p *vectorPage) facts() [][2]string {
	return append(p.serverPage.facts()[:2], [2]string{"Collection:", p.about.id})
}

func (p *vectorPage) closed() { p.rows.closed() }

// usual reports whether the request is still the one that was written for the user.
func (p *vectorPage) usual() bool { return p.request.Text() == p.given }

func (p *vectorPage) reset() {
	p.given = p.about.request(p.mode, p.search, p.top, false)
	p.request.SetText(p.given)
	p.request.Select(0, 0) // its start is shown, not its end
}

// follow writes the request again after what it is made of has changed.
func (p *vectorPage) follow(change func()) {
	usual := p.usual()
	if change(); usual {
		p.reset()
	}
}

func (p *vectorPage) choose(mode vectorMode) {
	if p.mode != mode {
		p.mode, p.done = mode, false
		p.rows.results.problem.message = ""
		p.reset()
	}
}

// learn asks what is in the collection, and hands why that failed to then.
func (p *vectorPage) learn(then func(err error)) {
	if p.learning {
		return
	}
	p.asked, p.learning = true, true
	w, request := p.workspace, struct {
		target
		ID string `json:"id"`
	}{p.at, p.about.id}
	w.background.run(func() func() {
		var facts struct {
			Dimension *int   `json:"dimension"`
			Tenant    string `json:"tenant"`
			Milvus    struct {
				Fields []vectorField `json:"fields"`
			} `json:"milvusSchema"`
		}
		err := w.core.call("vectors.collection", request, &facts)
		return func() {
			if p.learning = false; err == nil {
				p.known = true
				p.follow(func() {
					p.about.dimension, p.about.tenant, p.about.fields = facts.Dimension, facts.Tenant, facts.Milvus.Fields
				})
			}
			if waits := p.waits; waits {
				p.waits = false
				p.run()
			} else if then != nil {
				then(err)
			}
		}
	})
}

// needsVector reports whether nobody knows how long the vector to search for has to be.
func (p *vectorPage) needsVector() bool {
	return p.mode == vectorSearch && p.about.databaseType == "weaviate" && p.about.dimensions() == nil && typedVector(p.search) == nil
}

// run sends the request. One for Milvus is only right once its fields are known.
func (p *vectorPage) run() {
	pane := &p.rows.results
	if pane.loading {
		return
	}
	if p.about.databaseType == "milvus" && p.mode != vectorBrowse && p.usual() && !p.known {
		if p.learning {
			p.waits = true
			return
		}
		p.learn(func(err error) {
			if err != nil {
				pane.report("Query Error", err)
				return
			}
			p.run()
		})
		return
	}
	text := p.request.Text()
	if p.mode == vectorBrowse || p.mode == vectorSearch {
		p.send(text, false)
		return
	}
	p.workspace.guardMongo(p.at, "Vector", text, func() { p.send(text, true) })
}

func (p *vectorPage) refresh() {
	if !p.rows.results.loading {
		p.send(p.about.request(vectorBrowse, "", 0, false), false)
	}
}

// send sends a request and shows what comes back; after a change, the collection.
func (p *vectorPage) send(text string, changes bool) {
	tab, pane, core, at := p.rows, &p.rows.results, p.workspace.core, p.at
	again := p.about.request(vectorBrowse, "", 0, true)
	p.done, pane.problem.message = false, ""
	where := tab.begin(at)
	pane.load(func() func() {
		reply, err := core.runQuery(at, where, text, resultPage{}, nil)
		if err == nil && changes {
			text = again
			reply, err = core.runQuery(at, where, text, resultPage{}, nil)
		}
		tab.workspace.background.post(func() { tab.ended(where, reply.aftermath) })
		return func() {
			if err != nil {
				pane.report("Query Error", err)
				return
			}
			pane.show(at, text, reply)
			asTheWebShows(pane.current())
			pane.view, p.done = tableData, changes
		}
	})
}

// cancel gives the request up as the web client does: nothing waits for it any more, and
// what was on screen stays.
func (p *vectorPage) cancel() {
	tab, w := p.rows, p.workspace
	execution := tab.session.execution
	if !tab.busy || execution == "" {
		return
	}
	tab.runs++
	tab.busy, tab.results.loading, tab.session.execution = false, false, ""
	w.background.run(func() func() {
		err := w.core.call("query.cancel", map[string]string{"execution": execution}, new(bool))
		return func() { w.report(err) }
	})
}

// asTheWebShows writes the numbers of a result as the web client reads them, which has no
// 3.0: the server's are floats where its fields are. It does not tell how long a request
// took either.
func asTheWebShows(shown *statementResult) {
	if shown == nil {
		return
	}
	shown.result.ExecutionMS = -1
	for _, row := range shown.result.Rows {
		for i := range row {
			if row[i].kind == numberValue {
				row[i].text = strings.TrimSuffix(row[i].text, ".0")
			}
		}
	}
}

// vectorState is what the session keeps.
type vectorState struct {
	Object  objectRequest `json:"object"`
	Mode    vectorMode    `json:"operationMode"`
	Request string        `json:"requestText"`
	Usual   bool          `json:"requestIsDefault"`
	Search  string        `json:"searchVector,omitempty"`
	Top     int           `json:"searchTopK"`
}

func (p *vectorPage) snapshot() savedTab {
	state, _ := json.Marshal(vectorState{p.object, p.mode, p.request.Text(), p.usual(), p.search, p.top})
	return savedTab{State: state, SQL: p.about.id}
}

func (w *workspace) reopenVectors(saved savedTab) tabPage {
	var state vectorState
	if json.Unmarshal(saved.State, &state) != nil || state.Object.Name == "" {
		state = vectorState{Object: objectRequest{target: saved.place(), Name: firstText(saved.Title, saved.SQL), Kind: collectionKind, Signature: saved.SQL}, Mode: vectorBrowse, Usual: true}
	}
	p := newVectorPage(w, state.Object)
	p.title, p.search = saved.Title, state.Search
	p.mode, p.top = cmp.Or(state.Mode, vectorBrowse), cmp.Or(state.Top, 10)
	if p.reset(); !state.Usual {
		p.request.SetText(state.Request)
	}
	return p
}

func (p *vectorPage) declare() {
	if !p.asked {
		p.learn(nil) // the requests can also be written by hand
	}
	pane := &p.rows.results
	busy := pane.loading
	ui.Column().FillWidth().Basis(0).Grow(1).PadBottom(3).Background(paper).Children(func() {
		p.declareHeading(busy)
		rule()
		if p.mode == vectorSearch {
			p.declareSearch(busy)
			rule()
		}
		ui.TextArea(&p.request, tr("Vector request editor"), "").FillWidth().Height(240).MinHeight(144).PadX(12).PadY(8).Radius(0).Border(0, ui.Color{}).
			Background(paper).FontSize(12).LineHeight(20).Mono().ReadOnly(busy)
		rule()
		pane.declareProblem()
		if p.done && pane.problem.message == "" {
			ui.Row().FillWidth().Height(28).Shrink(0).PadX(12).Items(ui.Center).Background(emeraldInk.WithAlpha(0.08)).DrawOver(drawLowerEdge).Children(func() {
				ui.Text(tr("Operation completed. The collection preview has been refreshed.")).FontSize(12).Color(emeraldInk).Ellipsis()
			})
		}
		p.declareResult()
	})
}

// declareResult is what came back. The bar of the web client shows the request as it is
// typed, whatever was sent last, and is below a result without rows too.
func (p *vectorPage) declareResult() {
	pane := &p.rows.results
	current := pane.current()
	if current != nil {
		current.ExecutedSQL = p.request.Text()
	}
	pane.declareAnswer()
	if current != nil && current == pane.current() && !current.hasRows() && !pane.loading {
		pane.declareStatus(current)
	}
}

// declareAnswer is the grid and the bar below it, without the bars for a query.
func (p *resultPane) declareAnswer() {
	if p.current() == nil && !p.loading {
		ui.Column().FillWidth().Basis(0).Grow(1).Center().Children(func() {
			ui.Text(tr("Query executed successfully")).FontSize(14).Color(mutedInk)
		})
		return
	}
	p.declare(p.tab)
}

func (p *vectorPage) declareHeading(busy bool) {
	ui.Row().FillWidth().Height(53).Shrink(0).PadX(12).Gap(12).Items(ui.Center).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
			ui.Text(p.object.Name).FontSize(14).LineHeight(20).Weight(gfx.WeightSemibold).Ellipsis()
			ui.Row().Gap(6).Items(ui.Center).Children(func() {
				ui.Text(trf("%s collection", vectorProducts[p.about.databaseType])).FontSize(12).Color(mutedInk)
				if length := p.about.dimensions(); length != nil {
					ui.Row().Height(18).PadX(6).Radius(4).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.5)).Items(ui.Center).Children(func() {
						ui.Text(fmt.Sprintf("%dd", *length)).FontSize(11).Weight(gfx.WeightMedium).Color(ink.WithAlpha(0.8))
					})
				}
			})
		})
		ui.Row().Shrink(0).Gap(6).Items(ui.Center).Children(func() {
			ui.Row().Height(28).Pad(1).MarginRight(4).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Items(ui.Center).Children(func() {
				for _, mode := range []struct {
					mode  vectorMode
					label string
				}{{vectorBrowse, "Browse"}, {vectorSearch, "Search"}, {vectorUpsert, "Upsert"}, {vectorDelete, "Delete"}} {
					chosen := p.mode == mode.mode
					weight := gfx.WeightRegular
					if chosen {
						weight = gfx.WeightMedium
					}
					button := stripButton(mode.label, chosen, func(tint gfx.Color) { ui.Text(tr(mode.label)).FontSize(12).Weight(weight).Color(tint) })
					if button.PadX(8).Disabled(busy).Clicked() {
						p.choose(mode.mode)
					}
				}
			})
			if enabled(workButton("Reset", outlineButton, &lucide.RotateCcw), !busy).Clicked() {
				p.reset()
			}
			if enabled(workButton("Refresh", outlineButton, &lucide.RefreshCcw), !busy).Clicked() {
				p.refresh()
			}
			label, icon := "Apply", &lucide.Save
			switch p.mode {
			case vectorBrowse:
				label, icon = "Run", &lucide.Play
			case vectorSearch:
				label, icon = "Search", &lucide.Search
			case vectorDelete:
				icon = &lucide.Trash2
			}
			if enabled(workButton(label, primaryButton, icon), !busy && strings.TrimSpace(p.request.Text()) != "" && !p.needsVector()).Clicked() {
				p.run()
			}
		})
	})
}

func (p *vectorPage) declareSearch(busy bool) {
	ui.Row().FillWidth().Height(44).Shrink(0).PadX(12).Gap(12).Items(ui.Center).Children(func() {
		named := func(name string, field func()) {
			ui.Row().Gap(6).Items(ui.Center).Children(func() {
				ui.Text(tr(name)).FontSize(12).Color(mutedInk)
				field()
			})
		}
		search, top := p.search, strconv.Itoa(p.top)
		named("Vector", func() {
			ui.TextField(&search, tr("Vector"), "[0.1, 0.2, ...]").Size(320, 28).PadX(8).Radius(4).FontSize(12).Mono().Disabled(busy)
		})
		named("topK", func() { ui.TextField(&top, tr("topK"), "").Size(64, 28).PadX(8).Radius(4).FontSize(12).Disabled(busy) })
		most, err := strconv.Atoi(strings.TrimSpace(top))
		if err != nil {
			most = p.top
		}
		if most = min(max(most, 1), mostFound); search != p.search || most != p.top {
			p.follow(func() { p.search, p.top = search, most })
		}
		if p.needsVector() {
			ui.Text(tr("Collection dimensions are not available yet. Enter a vector matching the collection dimension.")).FontSize(12).Color(amberStrong).Ellipsis()
		}
	})
}
