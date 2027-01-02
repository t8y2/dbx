package main

import (
	"regexp"

	"github.com/vivaui/viva/ui"
)

// paneView is what the result area shows of the last query.
type paneView uint8

const (
	tableData paneView = iota
	runSummary
	runMessages
	explainPlan
	resultChart
	searchProfile // of Elasticsearch
	resultGraph   // of a graph database
)

// resultPane is everything under the editor: the bars around the grid, the grid of the
// result that is shown, and what the query did besides.
type resultPane struct {
	tab  *queryTab
	view paneView
	runOutput
	keeper  keeper
	options viewOptions
	// loading is a page being read or drafts being saved.
	loading, saving bool
	copying         bool // the list of copy formats is open
	apart           bool // the run that starts gets a tab of its own
	rows            rowMenu
	archiveMenu     bool
	size            int // rows on a page

	// problem is what went wrong with the result while it stays on screen.
	problem struct{ title, message string }
	preview savePreview
	// previewed is the version of the drafts the preview was asked for.
	previewed int
	dialog    resultDialog
	pages     pageControls
	metric    int // the statistic of the selection in the status bar
	toaster   ui.Toaster
	detail    cellDetail
	exports   exports
	columns   columnPanels
	beside    *tablePage // the drawer of the table a result reads
	changes   changeDialog
	record    recordDialog
	details   ui.TextSelectionState
	plan      planPane
	response  responsePane
	graph     graphView
	side      documentSide
	chart     chartPane
	timer     refreshTimer
	width     float32 // of the bars, as painted last
	compact   bool    // there is no room for the labels of some buttons
	tight     bool    // nor for the names of the commands
	fields    fieldDialog
	batch     batchActions
	list      resultList
	lookup    cellLookup
	archiving bool // the results go to a file
	stopped   bool // the user does not go on with a script that failed
}

// runOutput is what one run of the editor's SQL gave.
type runOutput struct {
	results []*statementResult
	shown   int
	// script is what gave the results, and ranAt where it ran.
	script string
	ranAt  target
	// err is why the query as a whole failed.
	err      string
	imported bool // it came from a file
}

// statementResult is what one statement did, with the grid of its rows.
type statementResult struct {
	statementRun
	// at is where the statement ran. The tab can be on another database since.
	at    target
	grid  resultGrid
	page  resultPage
	alone bool   // it was the only statement
	name  string // that the comment over the statement gives it
	total int    // rows of the whole result, when known
	// estimate is how many rows there are about, as long as they are not counted.
	estimate int
	counted  bool
	counts   bool // they are being counted
	loaded   bool // all rows were asked for, so there are no pages
	source   *resultSource
	cursors  []string // where the pages after the first begin, for Elasticsearch
}

func (p *resultPane) init(tab *queryTab) {
	p.tab, p.size = tab, tab.pageSize()
	p.keeper.on = prefs.KeepResults && tab.table == nil && tab.documents == nil && tab.asker == nil
}

// current is the result on screen, or nil.
func (p *resultPane) current() *statementResult {
	if p.shown < len(p.results) {
		return p.results[p.shown]
	}
	return nil
}

// pending is how many rows of the results have changes that are not in the database.
func (output *runOutput) pending() int {
	count := 0
	for _, result := range output.results {
		count += result.grid.set.pending()
	}
	return count
}

// holds asks what to do with unsaved changes before a query replaces the results that
// hold them. It reports false when there are none; otherwise it runs proceed if the
// user drops them.
func (p *resultPane) holds(proceed func()) bool {
	if current := p.current(); current != nil {
		current.grid.finish()
	}
	if p.pending() == 0 {
		return false
	}
	p.dialog.confirmDiscard(func() {
		p.discard()
		proceed()
	})
	return true
}

func (output *runOutput) discard() {
	for _, result := range output.results {
		result.grid.set.discard()
	}
}

// finish takes over what is being typed in a cell.
func (p *resultPane) finish() {
	if current := p.current(); current != nil {
		current.grid.finish()
	}
}

func (p *resultPane) running() {
	p.loading = true
	if p.beside != nil {
		p.beside.drawer.forget() // the statements may change the table it shows
	}
}

// fail shows why the query failed in place of its result.
func (p *resultPane) fail(err error) {
	p.loading, p.results, p.shown = false, nil, 0
	p.err, p.view = err.Error(), tableData
	p.settle()
}

// settle forgets what was open over the last result.
func (p *resultPane) settle() {
	p.changes.open, p.record.open = false, false
	p.problem.message = ""
	p.preview = savePreview{open: p.preview.open}
	p.dialog = resultDialog{}
}

// show shows what each statement of a query did, and first the one that matters most.
func (p *resultPane) show(at target, script string, reply queryPageReply) {
	p.script, p.ranAt = script, at
	p.loading, p.err, p.stopped = false, "", false
	p.settle()
	p.forget(p.results)
	p.results = nil
	before := ""
	if o := &p.tab.editor.outcome; o.sql == script {
		before = o.named
	}
	names := resultNames(before, script, reply.Statements, p.tab.databaseType() == "mysql")
	for i, run := range reply.Statements {
		// Its other pages and what is saved of it belong where it ran.
		where := at
		if i < len(reply.Databases) && reply.Databases[i] != "" {
			where.Database, where.Schema = reply.Databases[i], ""
		}
		p.results = append(p.results, p.newResult(where, run, len(reply.Statements) == 1))
		p.results[i].name = names[i]
	}
	p.shown = firstShown(reply.Statements)
	p.chooseView()
}

// showAgain shows the result that was shown before the script ran again, unless one
// that failed is shown for that.
func (p *resultPane) showAgain(index int) {
	if index < len(p.results) && p.current().Error == "" {
		p.shown = index
		p.chooseView()
	}
}

// chooseView shows the rows of the result on screen, or what there is to say without.
func (p *resultPane) chooseView() {
	p.view = tableData
	current := p.current()
	if current.hasRows() || current.Error != "" {
		return
	}
	p.view = runSummary
	if len(p.results) == 1 {
		if current.speaks(prefs.EmptyOutput) {
			p.view = runMessages
		}
		return
	}
	for _, result := range p.results {
		if len(result.result.Messages) > 0 {
			p.view = runMessages
		}
	}
}

// ranBlock tells code the user ran, which writes its own messages, from a statement such as
// INSERT, which the server comments on.
var ranBlock = regexp.MustCompile(`(?is)^(?:[\s;]|--[^\n]*\n|/\*.*?\*/)*(?:begin|declare|do|call|exec|execute)\b`)

// speaks reports whether the messages of a statement without rows say more than its line
// in the summary: defaultViewForResult of the web client.
func (r *statementResult) speaks(preference string) bool {
	if len(r.result.Messages) == 0 || preference == summaryOutput {
		return false
	}
	return preference == messagesOutput || r.result.AffectedRows == 0 || ranBlock.MatchString(r.SQL)
}

func (p *resultPane) newResult(at target, run statementRun, alone bool) *statementResult {
	at = run.target(at)
	r := &statementResult{statementRun: run, at: at, alone: alone, page: resultPage{Size: p.size}}
	r.grid.pane, r.grid.at = p, at
	if connection := p.tab.workspace.connection(at.ConnectionID); connection != nil {
		r.grid.databaseType = connection.DatabaseType
	}
	r.grid.show(run.result)
	r.readAfter(nil)
	r.learnTotal()
	return r
}

// firstShown is the statement whose result a query shows first: the one that failed,
// or the first that returned rows, or the last.
func firstShown(runs []statementRun) int {
	rows := -1
	for i, run := range runs {
		// The commands of the MongoDB shell go on after one that fails.
		if run.Error != "" && run.Cells == nil || run.refused() {
			return i
		}
		if rows < 0 && len(run.result.Columns) > 0 {
			rows = i
		}
	}
	if rows < 0 {
		return len(runs) - 1
	}
	return rows
}

func (r *statementResult) hasRows() bool { return len(r.result.Columns) > 0 && r.Error == "" }

// describe attaches the table the result on screen reads, which makes it editable.
func (p *resultPane) describe(source resultSource, err error) {
	if current := p.current(); current != nil && err == nil {
		current.source = &source
		current.grid.describe(source)
		// A save reads the rows again, which would run the statement again.
		current.grid.set.editable = current.grid.set.editable && !current.Writes
		// As in the web client, what a command of the shell found is changed and not added to.
		current.grid.set.full = current.grid.set.full || current.Cells != nil
		if current.Cells != nil {
			delete(current.grid.set.indexes, "_id") // which the web client marks with no key
		}
	}
}

// say shows a short message over the window.
func (p *resultPane) say(message string) {
	p.tab.workspace.toaster.Show(message, "", ui.ToastDefault)
}

func (p *resultPane) declare(*queryTab) {
	table := p.tab.table
	pane := ui.Column().FillWidth().Basis(0).Grow(1).Children(func() {
		if table != nil {
			table.declareConditions()
			table.declareBeside(p.declareView)
		} else if documents := p.tab.documents; documents != nil {
			documents.declareConditions()
			ui.Column().FillWidth().Basis(0).Grow(1).Children(p.declareView)
		} else if p.tab.asker != nil {
			ui.Column().FillWidth().Basis(0).Grow(1).Children(p.declareView)
		} else {
			if current := p.current(); current != nil {
				p.response.profile.follow(p.tab.workspace, current)
			}
			p.declareTabs()
			if !p.response.open || !p.showsResponse(p.current()) {
				p.declareToolbar() // the answer of a search has a way back in its own bar
			}
			p.declareResult()
		}
		if p.tab.asker == nil { // which shows it above
			p.declareProblem()
		}
		if current := p.current(); p.showsGrid(current) {
			p.detail.declare(p, current)
			p.declareStatus(current)
			p.declarePreview()
		}
	})
	if current := p.current(); p.showsGrid(current) {
		p.declareShortcuts(pane, current)
	}
	p.dialog.declare()
	p.rows.declare()
	p.declareExportOptions()
	p.declareExportRun()
	p.changes.declare()
	p.record.declare(p)
	p.fields.declare(p)
	p.batch.declareComparison()
	p.keeper.declareName()
	p.options.comparison.declare(p)
	p.lookup.declare(p)
}

func (p *resultPane) declareView() {
	current := p.current()
	switch {
	case p.view == explainPlan:
		p.declarePlan()
	case p.view == searchProfile && current != nil && len(p.response.profile.shards) > 0:
		p.response.profile.declare()
	case p.showsResponse(current):
		p.response.declare(p, current)
	case p.view == resultChart && p.chart.follow(current):
		p.declareChart(current)
	case p.view == resultGraph && p.graph.has(current):
		p.declareGraph(current)
	case p.loading && (current == nil || !current.hasRows()):
		p.tab.declareRunning()
	case p.view == runSummary:
		p.declareSummary()
	case p.view == runMessages:
		p.declareMessages()
	case p.err != "":
		p.declareError(p.err)
	case current == nil:
	case current.Error != "":
		p.declareError(current.Error)
	case current.hasRows():
		ui.Row().FillWidth().Basis(0).Grow(1).Children(func() {
			ui.KeyInt(p.shown)
			p.side.beside(p, current, func() {
				p.declareGrid(current)
				p.declareFind(&current.grid)
			})
		})
	default:
		ui.Column().Fill().Items(ui.Center).Justify(ui.Center).Children(func() {
			ui.Text(tr("Query executed successfully")).FontSize(14).Color(mutedInk)
		})
	}
}

func (p *resultPane) declareGrid(current *statementResult) {
	ui.Stack().Basis(0).Grow(1).FillHeight().Children(func() {
		grid := current.grid.declare().Fill()
		if current.grid.focus {
			current.grid.focus = false
			current.grid.grid.RequestFocus()
		}
		current.grid.shortcuts(grid)
		if grid.Shortcut(ui.Primary, "delete") && current.grid.set.editable {
			ui.After(func() { current.grid.askToDelete(current.grid.targetRows()) })
		}
		if current.grid.set.rows() == 0 {
			declareEmpty(current.grid.set.view.filtered(), p.tab.awaitsCondition())
		}
		if c := p.tab.workspace.connection(current.at.ConnectionID); c != nil {
			c.watermark(current.at.Database).declare()
		}
		if p.tab.kind() == queryKind {
			current.grid.declareSearch(&p.tab.editor)
		} else {
			current.grid.declareSearch(nil)
		}
		if p.loading && p.tab.stoppable() {
			p.tab.declareBusy()
		}
	})
}

// shortcuts are the keys the user can choose for the grid.
func (view *resultGrid) shortcuts(grid ui.Box) {
	at, rows := view.grid.Selection.Focus(), view.set.rows()
	if pressedIn(grid, "openCellDetails") && at.Row >= 0 && at.Row < rows && at.Column >= 0 {
		view.openDetail(at)
	}
	if pressedIn(grid, "openRowDetails") && at.Row >= 0 && at.Row < rows {
		ui.After(func() { view.inFull([]int{at.Row}, func() { view.pane.record.openRow(view, at.Row) }) })
	}
	if view.pane.loading {
		return
	}
	number := view.pane.current().pageNumber()
	for id, to := range map[shortcutID]int{"goToFirstPage": 1, "goToPreviousPage": number - 1, "goToNextPage": number + 1} {
		if pressedIn(grid, id) && (to < number || view.pane.current().hasNext()) {
			ui.After(func() { view.pane.goTo(to) })
		}
	}
	if pressedIn(grid, "goToLastPage") {
		ui.After(view.pane.goToLast)
	}
}

// declareShortcuts are the keys for the result, wherever in the pane the keyboard is.
func (p *resultPane) declareShortcuts(pane ui.Box, current *statementResult) {
	refresh, add, commit := pane.Shortcut(ui.Primary, "r"), pane.Shortcut(ui.Primary, "n"), pane.Shortcut(ui.Primary, "s")
	search := pressedIn(pane, "focusSearch")
	switch {
	case search:
		current.grid.openSearch()
	case refresh:
		p.refresh()
	case add && !p.saving && current.grid.set.grows():
		ui.After(current.grid.addRow)
	case commit:
		p.save()
	}
}
