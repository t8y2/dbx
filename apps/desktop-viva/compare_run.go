package main

import (
	"os"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// schemaRun is one comparison of two schemas: how far it is, and then what came out and
// what the user makes of it. It goes on while the dialog is closed.
type schemaRun struct {
	workspace      *workspace
	id             string // the core keeps what it found under it
	source, target target
	options        compareOptions
	group          []*schemaRun
	task           *backgroundTask // nil while others are before it
	failure        ui.TextSelectionState

	phase          string
	current, total int
	object         string

	found           bool
	objects         []*comparedObject // each at the place of its ID
	tops            []*comparedObject // without the parts of tables
	dependencies    []tableDependency
	version         string
	deploysRoutines bool

	routines bool // the page of the routines is shown, not that of the tables
	pages    [2]differencePage
	split    ui.SplitterState
	panel    comparePanel
	plain    bool // the names of the schemas are left out of the definitions

	rollback bool // the script that takes the change back is shown
	plan     comparePlan
	plans    int // tells the reply of the last plan from one it replaced
	planned  bool

	review      bool
	editor      sourceEditor
	written     string // the script in the editor as it was generated
	checked     string // the script destructive is about
	skipKeys    bool   // the script turns off MySQL's checks of foreign keys
	keepGoing   bool   // after a statement that fails
	destructive []destructiveStatement
	confirming  bool
	agreedAlone bool // each statement stays where a later one fails
	deploying   bool
	outcome     *deployOutcome
	outcomeText ui.TextSelectionState
	reviewSplit ui.SplitterState
}

// differencePage is what the user looks at of the tables, or of the routines.
type differencePage struct {
	folded map[compareOperation]bool
	opened map[int]bool // tables that show their parts
	search string
	sought string // what match counts for
	match  int
	reveal bool
	list   ui.ListState

	focused     *comparedObject
	definitions comparedDefinitions
	reading     bool
	trouble     string
	reads       int
	plan        comparePlan
	diff        codeeditor.Diff
	script      sqlPreview
}

type comparePanel uint8

const (
	definitionsPanel comparePanel = iota
	scriptPanel
	allScriptsPanel
	rollbackPanel
	warningsPanel
	dependenciesPanel
)

func (r *schemaRun) over() bool   { return r.task != nil && !r.task.running() }
func (r *schemaRun) failed() bool { return r.over() && !r.found }

func (r *schemaRun) page() *differencePage {
	if r.routines {
		return &r.pages[1]
	}
	return &r.pages[0]
}

func (r *schemaRun) forget(w *workspace) {
	if r.task != nil && r.task.running() {
		r.task.cancel()
	}
	w.forgetComparison(r.id)
}

func (r *schemaRun) start() {
	w := r.workspace
	for i := range r.pages {
		r.pages[i].folded, r.pages[i].opened = map[compareOperation]bool{keepObject: true}, map[int]bool{}
	}
	r.split.Ratio = 0.6
	r.phase = "tableLists"
	r.task = &backgroundTask{icon: lucide.GitCompareArrows, title: w.endpointName(r.source) + " → " + w.endpointName(r.target)}
	r.task.show = func() { w.schemaCompare.showRun(w, r) }
	runTask(w, r.task, "compare.schemas", struct {
		ID      string         `json:"id"`
		Source  target         `json:"source"`
		Target  target         `json:"target"`
		Options compareOptions `json:"options"`
	}{r.id, r.source, r.target, r.options}, r.hear, r.finish)
}

func (r *schemaRun) hear(news schemasNews) {
	if p := news.Progress; p != nil {
		r.phase, r.current, r.total, r.object = p.Phase, p.Current, p.Total, p.Object
		r.task.object, r.task.share = p.Object, -1
		if p.Total > 0 {
			r.task.share = float32(p.Current) / float32(p.Total)
		}
	}
	if found := news.Found; found != nil {
		r.take(found.Objects)
		r.dependencies, r.version, r.deploysRoutines = found.Dependencies, found.Version, found.DeploysRoutines
	}
}

// take links the parts of each table to it.
func (r *schemaRun) take(objects []*comparedObject) {
	r.objects, r.tops = objects, nil
	for _, object := range objects {
		if object.Parent != nil {
			parent := objects[*object.Parent]
			parent.parts = append(parent.parts, object)
		} else {
			r.tops = append(r.tops, object)
		}
	}
}

func (r *schemaRun) finish() {
	w := r.workspace
	r.found = r.task.state == taskDone
	if r.found {
		r.task.counts = trf("%d differences", len(r.tops))
		r.routines = r.options.Functions && (!r.options.Tables || len(r.of(false)) == 0 && len(r.of(true)) > 0)
		r.replan()
	} else if d := &w.schemaCompare; d.run == r {
		d.form = true
	}
	if next := slices.Index(r.group, r) + 1; next > 0 && next < len(r.group) && r.group[next].task == nil {
		r.group[next].start()
	}
}

// of are the objects of a page: the routines, or all others.
func (r *schemaRun) of(routines bool) []*comparedObject {
	var objects []*comparedObject
	for _, object := range r.tops {
		if (object.Kind == comparedFunction) == routines {
			objects = append(objects, object)
		}
	}
	return objects
}

// chosen are the selected differences of the page, the parts of a table each on its own.
func (r *schemaRun) chosen() []*comparedObject {
	var chosen []*comparedObject
	for _, object := range r.of(r.routines) {
		for _, one := range object.targets() {
			if one.Selected && one.Operation != keepObject {
				chosen = append(chosen, one)
			}
		}
	}
	return chosen
}

// deploysPage reports whether the script of the page can be written. That of routines
// cannot for every database.
func (r *schemaRun) deploysPage() bool { return !r.routines || r.deploysRoutines }

func (r *schemaRun) script() scriptOptions {
	return scriptOptions{r.skipKeys, readExportSettings(r.workspace.settings.stored.Editor).DatabaseName}
}

type planRequest struct {
	ID       string        `json:"id"`
	Object   *int          `json:"object"`
	Routines bool          `json:"routines"`
	Script   scriptOptions `json:"script"`
}

// replan writes the script for what is selected now.
func (r *schemaRun) replan() {
	r.plans++
	r.planned = false
	w, plans, request := r.workspace, r.plans, planRequest{r.id, nil, r.routines, r.script()}
	w.background.run(func() func() {
		var plan comparePlan
		err := w.core.call("compare.plan", request, &plan)
		return func() {
			if r.plans != plans {
				return
			}
			w.report(err)
			r.plan, r.planned = plan, err == nil
			r.showScripts()
			r.fill()
		}
	})
}

// sql is the script for all that is selected, in the direction that is shown.
func (r *schemaRun) sql() string {
	if r.rollback {
		return r.plan.Rollback
	}
	return r.plan.SQL
}

func (r *schemaRun) blocked() bool {
	if r.rollback {
		return r.plan.RollbackIncomplete
	}
	return r.plan.Incomplete
}

// fill puts the script in the editor of the review.
func (r *schemaRun) fill() {
	e := &r.editor
	e.workspace, e.object, e.editable = r.workspace, objectRequest{target: r.target}, true
	e.setText(r.sql())
	r.written, r.checked = e.text(), e.text()
	r.findDestructive()
}

func (r *schemaRun) edited() bool { return r.planned && r.editor.text() != r.written }

// findDestructive looks for what the script in the editor drops.
func (r *schemaRun) findDestructive() {
	w, plans, sql := r.workspace, r.plans, r.editor.text()
	w.background.run(func() func() {
		var found []destructiveStatement
		err := w.core.call("compare.destructive", deployRequest{target: r.target, SQL: sql}, &found)
		return func() {
			if r.plans == plans && r.editor.text() == sql {
				w.report(err)
				r.destructive = found
			}
		}
	})
}

// toggle takes objects into the script, or out of it. The core says what goes along.
func (r *schemaRun) toggle(objects []*comparedObject, on bool) {
	w := r.workspace
	ids := make([]int, len(objects))
	for i, object := range objects {
		ids[i] = object.ID
	}
	w.schemaCompare.unlessEdited(func() {
		w.background.run(func() func() {
			var selected []int
			err := w.core.call("compare.select", struct {
				ID       string `json:"id"`
				Objects  []int  `json:"objects"`
				Selected bool   `json:"selected"`
			}{r.id, ids, on}, &selected)
			return func() {
				if err != nil {
					w.report(err)
					return
				}
				for _, object := range r.objects {
					object.Selected = false
				}
				for _, id := range selected {
					r.objects[id].Selected = true
				}
				r.replan()
			}
		})
	})
}

// focus shows the definitions and the script of an object.
func (r *schemaRun) focus(object *comparedObject) {
	page := r.page()
	page.focused, page.reading, page.trouble = object, true, ""
	page.reads++
	if object.Parent != nil {
		r.panel = definitionsPanel
	}
	w, reads, script := r.workspace, page.reads, r.script()
	w.background.run(func() func() {
		var definitions comparedDefinitions
		var plan comparePlan
		err := w.core.call("compare.definitions", map[string]any{"id": r.id, "object": object.ID}, &definitions)
		if err == nil {
			err = w.core.call("compare.plan", planRequest{r.id, &object.ID, r.routines, script}, &plan)
		}
		return func() {
			if page.reads != reads {
				return
			}
			page.reading, page.definitions, page.plan = false, definitions, plan
			if err != nil {
				page.trouble = err.Error()
			}
			r.showDefinitions(page)
			r.showScripts()
		}
	})
}

// showDefinitions puts the definitions beside each other.
func (r *schemaRun) showDefinitions(page *differencePage) {
	source, target := page.definitions.Source, page.definitions.Target
	if r.plain {
		source, target = withoutSchemaName(source, r.source.Schema), withoutSchemaName(target, r.target.Schema)
	}
	r.compareTexts(page, source, target)
	page.showLine()
}

func (r *schemaRun) compareTexts(page *differencePage, left, right string) {
	page.diff.Code = components.CodeDiff{}
	// What only the source has comes to the target, and what only the target has goes.
	page.diff.Snapshot = components.CodeDiffSnapshot{
		Result: components.DiffCodeLines(left, right), Value: right, FontSize: 12, ReadOnly: true, TabWidth: 4,
		VerticalScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown,
	}
}

// withoutSchemaName takes the name of a schema off the names of its objects.
func withoutSchemaName(sql, schema string) string {
	if schema == "" {
		return sql
	}
	sql = strings.ReplaceAll(sql, `"`+strings.ReplaceAll(schema, `"`, `""`)+`".`, "")
	sql = strings.ReplaceAll(sql, "`"+schema+"`.", "")
	var kept strings.Builder
	for {
		i := strings.Index(sql, schema+".")
		if i < 0 {
			break
		}
		kept.WriteString(sql[:i])
		if i > 0 && inName(sql[i-1]) {
			kept.WriteString(schema + ".")
		}
		sql = sql[i+len(schema)+1:]
	}
	return kept.String() + sql
}

func inName(c byte) bool {
	return c == '_' || c == '$' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= 0x80
}

// showLine scrolls to the part of the table that is focused, or to the first difference.
func (p *differencePage) showLine() {
	result := &p.diff.Snapshot.Result
	row := -1
	if object := p.focused; object.Parent != nil {
		row = slices.IndexFunc(result.Rows, func(row components.CodeDiffRow) bool {
			return row.LeftLine >= 0 && describes(result.Left[row.LeftLine], object) || row.RightLine >= 0 && describes(result.Right[row.RightLine], object)
		})
	} else if hunk, ok := result.NextHunk(-1, true); ok {
		row = hunk.Start
	}
	if row >= 0 {
		p.diff.Code.RevealRow(row)
	}
}

// describes reports whether a line of a definition is about a part of the table.
func describes(line string, part *comparedObject) bool {
	line = strings.TrimSpace(line)
	name := func(text string) bool {
		text = strings.TrimLeft(strings.TrimSpace(text), "\"`[")
		rest, ok := strings.CutPrefix(text, part.Name)
		return ok && (rest == "" || !inName(rest[0]))
	}
	upper := strings.ToUpper(line)
	switch part.Kind {
	case comparedColumn:
		return name(line)
	case comparedOption:
		return strings.HasPrefix(line, ")") || strings.HasPrefix(upper, "COMMENT ON TABLE")
	case comparedForeignKey:
		return strings.HasPrefix(upper, "CONSTRAINT") && name(line[len("CONSTRAINT"):])
	case comparedIndex:
		if at := strings.Index(upper, "INDEX "); at >= 0 {
			return name(line[at+len("INDEX "):])
		}
		if at := strings.Index(upper, "KEY "); at >= 0 {
			return strings.HasPrefix(upper, "PRIMARY KEY") && part.Name == "PRIMARY" || name(line[at+len("KEY "):])
		}
		return strings.HasPrefix(upper, "CONSTRAINT") && name(line[len("CONSTRAINT"):])
	}
	return strings.Contains(line, part.Name)
}

func (r *schemaRun) showScripts() {
	d := dialectFor(r.workspace.databaseType(r.target))
	for i := range r.pages {
		page := &r.pages[i]
		if page.focused == nil {
			continue
		}
		sql := page.plan.SQL
		if r.rollback {
			sql = page.plan.Rollback
		}
		page.script.show(d, sql)
	}
}

// turn shows the script in the other direction.
func (r *schemaRun) turn(back bool) {
	if back && r.plan.RollbackIncomplete {
		r.workspace.toaster.Show(tr("Rollback SQL is incomplete (missing objects). Execution is blocked."), "", ui.ToastError)
		return
	}
	r.workspace.schemaCompare.unlessEdited(func() {
		r.rollback = back
		r.showScripts()
		r.fill()
	})
}

type deployRequest struct {
	target
	SQL                  string `json:"sql"`
	DestructiveConfirmed bool   `json:"destructiveConfirmed"`
	ContinueOnError      bool   `json:"continueOnError"`
}

func (r *schemaRun) deployable() bool {
	return r.planned && !r.blocked() && !r.deploying && r.deploysPage() && strings.TrimSpace(r.editor.text()) != ""
}

// deploy runs the script in the editor on the target. The user has agreed to it; a
// production database and a read-only connection ask once more.
func (r *schemaRun) deploy() {
	w := r.workspace
	request := deployRequest{r.target, r.editor.text(), len(r.destructive) > 0, r.keepGoing}
	w.guardChange(r.target, "Schema diff", request.SQL, func() {
		r.deploying = true
		w.background.run(func() func() {
			outcome := &deployOutcome{}
			if err := w.core.call("compare.deploy", request, outcome); err != nil {
				outcome = &deployOutcome{Status: "failed", Error: err.Error()}
			}
			return func() {
				r.deploying, r.outcome = false, outcome
				w.metadata.forget(r.target.ConnectionID)
				w.tablesChanged(r.target)
			}
		})
	})
}

func (r *schemaRun) export() {
	path, ok := r.workspace.askForFile(app.SaveFileOptions{SuggestedName: r.target.Database + "_deploy_" + time.Now().Format("20060102_150405") + ".sql", DefaultExtension: "sql", Filters: sqlFiles})
	if !ok {
		return
	}
	if err := os.WriteFile(path, []byte(r.editor.text()), 0o644); err != nil {
		r.workspace.toaster.Show(trf("Export failed: %s", err.Error()), "", ui.ToastError)
		return
	}
	r.workspace.toast(tr("Export successful"))
}

// phaseText is what a phase does, and what comes after it.
func (r *schemaRun) phaseText() (now, next string) {
	extra := r.options.Functions || r.options.Sequences || r.options.Rules || r.options.Owners
	switch r.phase {
	case "sourceDetails":
		return tr("Reading source database table structures"), tr("Read target database table structures")
	case "targetDetails":
		if extra {
			return tr("Reading target database table structures"), tr("Read other database objects")
		}
		return tr("Reading target database table structures"), tr("Analyze schema differences")
	case "extraObjects":
		return tr("Reading other database objects..."), tr("Analyze schema differences")
	case "comparing":
		return tr("Analyzing schema differences..."), tr("Generate comparison result")
	}
	return tr("Reading source and target database objects..."), tr("Read source database table structures")
}
