package main

import (
	"fmt"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/diagram"
)

// planView is a way to look at the plan of a statement, by the name the settings have.
type planView string

const (
	planCanvas  planView = "canvas"
	planTree    planView = "tree"
	planSummary planView = "summary"
	planRaw     planView = "raw"
	planTable   planView = "table"
)

// planReply is the plan of a statement; see explain.rs.
type planReply struct {
	Raw        string       `json:"raw"`
	JSON       bool         `json:"json"`
	Nodes      []*planNode  `json:"nodes"`
	Error      string       `json:"error"`
	Table      *queryResult `json:"table"`
	TableError string       `json:"tableError"`
}

// planPane is the plan the user asked for last. It stays beside the results of the tab
// until another one takes its place.
type planPane struct {
	planReply
	loading bool
	id      string // of the request, to cancel it
	count   int    // of the requests of the tab
	// database is the type of the one that was asked, and measured whether the statement
	// ran for the plan.
	database string
	measured bool

	view    planView
	rows    []planRow // the nodes, one under the other
	folded  map[*planNode]bool
	open    *planNode // the one whose details are shown over the tree
	export  bool      // the list of formats is open
	diagram diagram.Diagram
	placed  planLayout
	text    jsonView
	details ui.TextSelectionState
}

// has reports whether there is anything to show.
func (p *planPane) has() bool {
	return p.loading || len(p.Nodes) > 0 || p.Raw != "" || p.Error != "" || p.Table != nil || p.TableError != ""
}

type explainRequest struct {
	target
	SQL     string `json:"sql"`
	Analyze bool   `json:"analyze"`
	ID      string `json:"id"`
}

// explainSQL is the statement that asks for a plan, or why there is none.
func (core *coreSession) explainSQL(request explainRequest) (sql, reason string, err error) {
	var reply struct {
		SQL    string `json:"sql"`
		Reason string `json:"reason"`
	}
	err = core.call("explain.sql", request, &reply)
	return reply.SQL, reply.Reason, err
}

func (core *coreSession) explain(request explainRequest) (planReply, error) {
	var reply planReply
	err := core.call("explain.run", request, &reply)
	return reply, err
}

// analyzes names what a database calls a plan with measured rows, which runs the
// statement; empty when it has none.
func analyzes(databaseType string) string {
	switch databaseType {
	case "postgres":
		return "EXPLAIN ANALYZE (executes the query)"
	case "sqlserver":
		return "Actual execution plan (SET STATISTICS XML)"
	}
	return ""
}

// explain shows the plan of the selection, or of the statement at the caret.
func (e *sqlEditor) explain() {
	tab := e.tab
	if tab.speaksMongo() || takesRequests(tab.databaseType()) || tab.speaksRedis() || tab.busy || e.parameters.asking || e.safety.asking {
		return
	}
	sql, start, _ := e.current()
	if sql == "" {
		tab.workspace.toaster.Show(tr("No SQL to explain"), "", ui.ToastDefault)
		return
	}
	e.focus = true
	at, analyze := tab.at, e.analyze && analyzes(tab.databaseType()) != ""
	e.parameters.ask(tab, at, sql, e.text()[:start+len(sql)], func(filled string) { tab.explain(at, filled, analyze) })
}

// explain asks for the plan of sql. A plan that is measured runs the statement, so it is
// asked about like one.
func (tab *queryTab) explain(at target, sql string, analyze bool) {
	w := tab.workspace
	tab.results.plan.count++
	request := explainRequest{target: at, SQL: sql, Analyze: analyze, ID: fmt.Sprintf("viva-explain-%d-%d", tab.id, tab.results.plan.count)}
	w.background.run(func() func() {
		built, reason, err := w.core.explainSQL(request)
		return func() {
			switch {
			case err != nil:
				w.report(err)
			case reason != "":
				w.toaster.Show(tr(planRefusals[reason]), "", ui.ToastDefault)
			case analyze:
				tab.editor.safety.ask(tab, at, built, func() { tab.readPlan(request) })
			default:
				tab.readPlan(request)
			}
		}
	})
}

var planRefusals = map[string]string{
	"unsupported": "Explain plan is not supported for this database yet",
	"empty":       "No SQL to explain",
	"unsafe":      "Select a single supported SQL statement. Support varies by database and plan mode.",
}

func (tab *queryTab) readPlan(request explainRequest) {
	if tab.busy {
		return
	}
	w, plan := tab.workspace, &tab.results.plan
	*plan = planPane{loading: true, id: request.ID, count: plan.count, database: tab.databaseType(), measured: request.Analyze}
	plan.view = plan.preferred()
	tab.runs++
	run := tab.runs
	tab.busy, tab.output, tab.hidden, tab.results.view = true, true, false, explainPlan
	w.background.run(func() func() {
		reply, err := w.core.explain(request)
		return func() {
			if tab.runs != run {
				return
			}
			tab.busy = false
			if err != nil {
				reply.Error = err.Error()
			}
			plan.take(reply)
			if reply.Error != "" {
				w.toaster.Show(reply.Error, "", ui.ToastDefault)
			}
		}
	})
}

func (p *planPane) take(reply planReply) {
	p.planReply, p.loading = reply, false
	p.view = p.preferred()
	p.rows = flattenPlan(nil, reply.Nodes, 0)
	p.placed = layPlan(reply.Nodes)
	p.diagram.Reset()
}

// stopPlan gives up on the plan that is read.
func (tab *queryTab) stopPlan() {
	w, plan := tab.workspace, &tab.results.plan
	if !plan.loading {
		return
	}
	tab.runs++
	tab.busy, plan.loading = false, false
	id := plan.id
	w.background.run(func() func() {
		err := w.core.call("explain.cancel", map[string]string{"id": id}, new(bool))
		return func() { w.report(err) }
	})
}

// preferred is the view the settings ask for, or the nearest there is.
func (p *planPane) preferred() planView {
	drawn := len(p.Nodes) > 0 || p.Raw != ""
	view := planView(prefs.PlanView)
	switch tabular := p.Table != nil || p.TableError != ""; {
	case view == planTable && !tabular && drawn:
		return planCanvas
	case view != planTable && !drawn && tabular:
		return planTable
	}
	return view
}

// planColumns are the columns of the summary, on screen and in a file.
var planColumns = []string{"Node", "Table", "Index", "Cost", "Rows", "Details"}

// planFormats are the files a plan can be written to.
var planFormats = []exportFormat{
	{id: "html", extension: "html", label: "Export HTML", kind: "HTML"},
	{id: "csv", extension: "csv", label: "Export CSV", kind: "CSV"},
	{id: "xlsx", extension: "xlsx", label: "Export XLSX", kind: "XLSX"},
}

// save writes the summary to a file the user names.
func (p *planPane) save(tab *queryTab, format exportFormat) {
	request := exportRequest{
		target: tab.at, Format: format.id, Columns: planColumns, ColumnTypes: make([]string, len(planColumns)),
		Rows: [][]value{}, Table: "Explain Plan · " + strings.ToUpper(p.database), Sheet: "Explain Plan", InsertMode: "batch",
	}
	for i := range request.ColumnTypes {
		request.ColumnTypes[i] = "TEXT" // "0.29..1830.12" is no number
	}
	for _, row := range p.rows {
		cells := row.cells()
		cells[0] = strings.Repeat("  ", row.depth) + cells[0]
		values := make([]value, len(cells))
		for i, cell := range cells {
			values[i] = value{kind: textValue, text: cell}
		}
		request.Rows = append(request.Rows, values)
	}
	path, ok := tab.workspace.askForFile(app.SaveFileOptions{
		SuggestedName: "explain-plan-" + p.database + "." + format.extension, DefaultExtension: format.extension,
		Filters: []app.FileFilter{{Name: format.kind, Pattern: "*." + format.extension}},
	})
	if !ok {
		return
	}
	request.Path = path
	w := tab.workspace
	w.background.run(func() func() {
		err := w.core.export(request)
		return func() {
			if err != nil {
				w.toaster.Show(trf("Export failed: %s", err.Error()), "", ui.ToastError)
				return
			}
			w.toaster.Show(tr("Exported"), "", ui.ToastDefault)
		}
	})
}

// declareAnalyze is the switch in the editor's bar that has plans measured.
func (e *sqlEditor) declareAnalyze(name string, busy bool) {
	tint := mutedInk.WithAlpha(mutedInk.Alpha * 0.5)
	button := ui.ButtonBase(tr(name)).Size(24, 24).Shrink(0).Radius(8).Center().Disabled(busy).Tooltip(tr(name))
	if e.analyze {
		tint = analyzeInk
		button.Background(coolHeat.fill)
	} else {
		button.Hover(ui.Look{}.Background(accent))
	}
	button.Children(func() { ui.Text(tr("A")).FontSize(9).Bold().Color(faint(tint, !busy)) })
	if button.Clicked() {
		e.analyze = !e.analyze
	}
}
