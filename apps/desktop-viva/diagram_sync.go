package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// diagramSync is the dialog that makes the changes of the diagram in the database. It
// follows DiagramSyncDialog.vue.
type diagramSync struct {
	open     bool
	building bool
	running  bool
	builds   int       // tells the reply of the last build from one it replaced
	tab      *queryTab // not one of the window's: the questions about the statements are its
	steps    []syncStep
	failure  string
	sql      ddlView
}

// syncStep is a change with the statements that make it now.
type syncStep struct {
	change waitingChange
	object objectRequest
	plan   changePlan
	// problem is why it cannot be made.
	problem string
}

func (d *schemaDiagram) openSync(w *workspace) {
	at := d.place.at
	at.Schema = d.Waiting[0].Schema
	object := d.objectOf(at, d.Waiting[0])
	tab := w.newTab(tr("Sync to database"), object.target, "")
	tab.showTable(object)
	d.sync = diagramSync{open: true, tab: tab, builds: d.sync.builds}
	d.buildSync(w)
}

func (d *schemaDiagram) objectOf(at target, change waitingChange) objectRequest {
	if at.Schema = change.Schema; len(d.place.schemas) == 0 {
		at.Schema = ""
	}
	return objectRequest{target: at, Name: change.Name, Kind: tableKind}
}

// buildSync has the statements made for the tables as they are now.
func (d *schemaDiagram) buildSync(w *workspace) {
	s := &d.sync
	s.builds++
	s.building, s.steps = true, nil
	build, core, dialect := s.builds, w.core, dialectFor(w.databaseType(d.place.at))
	var steps []syncStep
	for _, change := range d.syncOrder() {
		step := syncStep{change: change, object: d.objectOf(d.place.at, change)}
		if change.New && slices.ContainsFunc(d.facts.tables, func(t diagramTable) bool { return t.Schema == change.Schema && t.Name == change.Name }) {
			step.problem = change.Name + ": " + tr("A table with this name already exists")
		}
		steps = append(steps, step)
	}
	w.background.run(func() func() {
		for i := range steps {
			if steps[i].problem == "" {
				steps[i].build(core)
			}
		}
		return func() {
			if d.sync.builds != build {
				return
			}
			var all []string
			for _, step := range steps {
				all = append(all, step.plan.Statements...)
			}
			s.building, s.steps = false, steps
			s.sql.show(dialect, strings.Join(all, "\n\n"))
			s.sql.view.Snapshot.Style, s.sql.view.Snapshot.Wrap = &planStyle, true
		}
	})
}

// build makes the statements of a step. The draft was made for a table that may have been
// changed since, which the statements would be wrong for.
func (step *syncStep) build(core *coreSession) {
	err := func() error {
		if step.change.Drop {
			var sql string
			err := core.call("tree.alter", alterRequest{objectRequest: step.object, Action: dropAction}, &sql)
			step.plan = changePlan{Statements: []string{strings.TrimSpace(sql)}}
			return err
		}
		if !step.change.New {
			var now tableDrafts
			if err := core.call("table.structure", step.object, &now); err != nil {
				return err
			}
			if originals(now) != originals(readDrafts(step.change.Draft)) {
				step.problem = trf(changedSinceDraft, step.change.Name)
				return nil
			}
		}
		return core.call("table.planChange", step.change.Draft, &step.plan)
	}()
	if err != nil {
		step.problem = step.change.Name + ": " + err.Error()
	}
}

// run makes the change. SQLite rebuilds a table only while the database is as it was when
// that was planned, and a step before this one may have changed it.
func (step *syncStep) run(core *coreSession) error {
	request := struct {
		objectRequest
		Statements []string        `json:"statements"`
		Rebuilds   string          `json:"rebuilds,omitempty"`
		Draft      json.RawMessage `json:"draft,omitempty"`
	}{objectRequest: step.object, Statements: step.plan.Statements}
	if step.plan.Rebuilds != "" {
		var now changePlan
		if err := core.call("table.planChange", step.change.Draft, &now); err != nil {
			return err
		}
		if !slices.Equal(now.Statements, step.plan.Statements) {
			return errors.New(trf(changedSinceDraft, step.change.Name))
		}
		request.Rebuilds, request.Draft = now.Rebuilds, step.change.Draft
	}
	var nothing any
	return core.call("table.alter", request, &nothing)
}

// syncOrder is the changes in the order they can be made: tables are made before those
// that refer to them, then changed, and dropped after those that refer to them.
func (d *schemaDiagram) syncOrder() []waitingChange {
	var ordered []waitingChange
	seen := map[string]bool{} // also ends a circle of references
	var add func(change waitingChange)
	add = func(change waitingChange) {
		id := d.idOf(change.Schema, change.Name)
		if seen[id] {
			return
		}
		seen[id] = true
		for _, key := range d.keys {
			before, after := key.To, key.From
			if change.Drop {
				before, after = after, before
			}
			for _, other := range d.Waiting {
				if after == id && other.New == change.New && other.Drop == change.Drop && d.idOf(other.Schema, other.Name) == before {
					add(other)
				}
			}
		}
		ordered = append(ordered, change)
	}
	for _, kind := range []func(waitingChange) bool{
		func(c waitingChange) bool { return c.New },
		func(c waitingChange) bool { return !c.New && !c.Drop },
		func(c waitingChange) bool { return c.Drop },
	} {
		for _, change := range d.Waiting {
			if kind(change) {
				add(change)
			}
		}
	}
	return ordered
}

func (s *diagramSync) ready() bool {
	blocked := func(step syncStep) bool { return step.problem != "" || len(step.plan.Warnings) > 0 }
	return !s.building && !s.running && s.sql.sql != "" && !slices.ContainsFunc(s.steps, blocked) && !s.tab.editor.safety.asking
}

// run makes the changes one after the other once the user has agreed to them. What was made
// before one that fails is no longer waiting.
func (s *diagramSync) run(w *workspace, d *schemaDiagram) {
	steps, build, key := s.steps, s.builds, d.key()
	s.failure = ""
	s.tab.editor.safety.ask(s.tab, steps[0].object.target, s.sql.sql, func() {
		s.running = true
		w.background.run(func() func() {
			done := 0
			var err error
			for ; done < len(steps); done++ {
				if err = steps[done].run(w.core); err != nil {
					err = fmt.Errorf("%s: %w", steps[done].change.Name, err)
					break
				}
			}
			return func() {
				w.historyChanged()
				w.diagrams.synced(w, key, steps[:done])
				if err != nil {
					w.tableChanged(steps[done].object) // by the statements before the one that failed
				}
				for _, step := range steps[:done] {
					w.tableChanged(step.object)
				}
				w.tablesChanged(steps[0].object.target)
				if d.key() == key && d.open {
					d.read(w)
				}
				if s.builds != build || !s.open {
					w.report(err)
					return
				}
				if s.running = false; err != nil {
					s.failure = err.Error()
					d.buildSync(w)
					return
				}
				s.open = false
				w.toaster.Show(tr("Table structure updated"), "", ui.ToastSuccess)
			}
		})
	})
}

// synced takes changes that were made off a diagram, which may not be the one that is open
// any more.
func (f *arrangementFile) synced(w *workspace, key string, steps []syncStep) {
	a := f.all[key].clone()
	a.Waiting = slices.DeleteFunc(a.Waiting, func(c waitingChange) bool {
		return slices.ContainsFunc(steps, func(step syncStep) bool { return step.change.Schema == c.Schema && step.change.Name == c.Name })
	})
	f.put(w, key, a)
}

// label is a line of the list of changes, as the web client writes it in all languages.
func (c *waitingChange) label() string {
	if c.Drop {
		return fmt.Sprintf("%s (DROP TABLE)", c.Name)
	}
	columns, added, dropped := readDrafts(c.Draft).Columns, 0, 0
	if c.New {
		return fmt.Sprintf("%s (%d cols, CREATE)", c.Name, len(columns))
	}
	for _, column := range columns {
		if column.Dropped {
			dropped++
		} else if column.Original == nil {
			added++
		}
	}
	var parts []string
	if added > 0 {
		parts = append(parts, fmt.Sprintf("+%d", added))
	}
	if dropped > 0 {
		parts = append(parts, fmt.Sprintf("-%d", dropped))
	}
	if len(parts) == 0 {
		return fmt.Sprintf("%s (ALTER)", c.Name)
	}
	return fmt.Sprintf("%s (%s cols, ALTER)", c.Name, strings.Join(parts, "/"))
}

func (d *schemaDiagram) declareSync(w *workspace) {
	s := &d.sync
	if !s.open {
		return
	}
	cancelled, executed := false, false
	page := ui.PageBounds()
	dismissed, closed := dialog{title: tr("Sync to database"), compact: true, stays: true, width: min(672, page.Width-32), height: min(620, page.Height*0.85)}.declare(func() {
		ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Gap(12).Children(func() { d.declareSteps() })
	}, func() {
		ui.Spacer()
		if enabled(textButton(tr("Copy SQL"), outlineButton, nil), s.sql.sql != "").Clicked() {
			_ = app.SetClipboardText(s.sql.sql)
			w.toaster.Show(tr("Copied"), "", ui.ToastSuccess)
		}
		cancelled = enabled(textButton(tr("Cancel"), quietButton, nil), !s.running).Clicked()
		label := "Execute"
		if s.running {
			label = "Syncing…"
		}
		executed = enabled(textButton(tr(label), primaryButton, nil), s.ready()).Clicked()
	})
	s.tab.editor.safety.declare() // over it
	switch {
	case executed:
		ui.After(func() { s.run(w, d) })
	case (cancelled || dismissed || closed) && !s.running:
		s.open = false
	}
}

func (d *schemaDiagram) declareSteps() {
	s := &d.sync
	ui.Text(trf("%d change(s) to sync (create / alter / drop)", len(d.Waiting))).FontSize(12).Color(mutedInk)
	ui.Scroll().FillWidth().MaxHeight(120).Shrink(0).Children(func() {
		ui.Column().FillWidth().Gap(2).Children(func() {
			for i := range d.Waiting {
				ui.KeyInt(i)
				ui.Text("•  " + d.Waiting[i].label()).FontSize(12).Mono().FillWidth().Ellipsis()
			}
		})
	})
	var problems, warnings []string
	if s.failure != "" {
		problems = append(problems, s.failure)
	}
	for _, step := range s.steps {
		if step.problem != "" {
			problems = append(problems, step.problem)
		}
		for _, warning := range step.plan.Warnings {
			warnings = append(warnings, step.change.Name+": "+warning)
		}
	}
	said := func(name string, lines []string, caution bool) {
		if len(lines) == 0 {
			return
		}
		tint, fill, line := danger, danger.WithAlpha(0.1), danger.WithAlpha(0.3)
		if caution {
			tint, fill, line = cautionInk, cautionFill, cautionLine
		}
		ui.Key(name)
		ui.Scroll().FillWidth().MaxHeight(96).Shrink(0).Radius(6).Border(1, line).Background(fill).Children(func() {
			ui.Column().FillWidth().Pad(8).Gap(4).Children(func() {
				for i, text := range lines {
					ui.KeyInt(i)
					ui.Wrap(text).FontSize(12).Color(tint).FillWidth()
				}
			})
		})
	}
	said("problems", problems, false)
	said("warnings", warnings, true)
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(60).Radius(6).Border(1, hairline).Clip().PadY(10).Background(planStyle.Background).Children(func() {
		switch {
		case s.building:
			ui.Text(tr("Building SQL…")).FontSize(12).Color(mutedInk).PadX(12)
		case s.sql.sql == "":
			ui.Text(tr("No SQL yet")).FontSize(12).Color(mutedInk).PadX(12)
		default:
			codeeditor.View("SQL Preview", &s.sql.view).FillWidth().Basis(0).Grow(1)
		}
	})
}

// declareSyncButton opens the dialog, and says how many changes wait.
func (d *schemaDiagram) declareSyncButton(w *workspace, idle bool) {
	some := len(d.Waiting) > 0
	tint := ink
	if some {
		tint = onPrimary
	}
	enabled := some && idle
	button := ui.ButtonBase(tr("Sync to database")).Height(28).Shrink(0).PadX(8).Gap(4).Radius(6).Items(ui.Center).Border(1, hairline).Background(raised).Disabled(!enabled)
	if some {
		button.Background(primaryInk).Border(1, primaryInk)
	}
	button.Children(func() {
		ui.Icon(lucide.Upload).Size(12, 12).Color(faint(tint, enabled))
		ui.Text(tr("Sync to database")).FontSize(12).Weight(gfx.WeightMedium).Color(faint(tint, enabled))
		if some {
			ui.Row().Height(16).MinWidth(16).PadX(5).Radius(8).Center().Background(paper).Children(func() {
				ui.Textf("%d", len(d.Waiting)).FontSize(10).Weight(gfx.WeightMedium).Color(ink)
			})
		}
	})
	if button.Clicked() {
		ui.After(func() { d.openSync(w) })
	}
}
