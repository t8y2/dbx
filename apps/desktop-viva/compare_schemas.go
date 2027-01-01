package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// schemaCompare is the dialog that compares two schemas and changes the target so that it
// is like the source. It follows SchemaDiffDialog.vue.
type schemaCompare struct {
	open     bool
	from, to compareSide
	options  compareOptions
	draft    compareOptions // while the options are open
	choosing bool           // the options are open

	restrict bool            // only the ticked tables are compared
	picked   map[string]bool // tables of the source
	mapped   map[string]string
	pick     pickBox

	routinesFor      [2]string // the connections the next one is for
	routinesCompared bool      // procedures and functions can be compared
	restrictRoutines bool
	routines         []string // of the source
	routinesOf       target
	pickedRoutines   map[string]bool
	pickRoutine      pickBox

	extra     map[string]bool // more schemas to compare, each with that of its name
	pickExtra pickBox

	group    []*schemaRun // the comparisons started together
	run      *schemaRun   // the one that is shown
	form     bool         // the choices are shown, not the run
	discard  resultDialog
	attempts int
}

// unrestrictedRoutines is how many routines are compared without a choice at most: all
// their definitions are read.
const unrestrictedRoutines = 200

// compareSchemasFrom opens the dialog on a place.
func (w *workspace) compareSchemasFrom(at target, routines ...string) {
	w.comparable.ask(w)
	d := &w.schemaCompare
	*d = schemaCompare{
		open: true, form: true, options: usualCompareOptions(), from: compareSide{placeFields: placeFields{at: at, loads: d.from.loads}, lists: d.from.lists},
		to: compareSide{placeFields: placeFields{loads: d.to.loads}, lists: d.to.lists}, picked: map[string]bool{}, mapped: map[string]string{},
		pickedRoutines: map[string]bool{}, extra: map[string]bool{},
	}
	if len(routines) > 0 {
		d.restrictRoutines = true
		for _, routine := range routines {
			d.pickedRoutines[routine] = true
		}
	}
	if at.ConnectionID != "" {
		d.from.load(w, func() {})
	}
}

// showRun opens the dialog on a comparison that went on, or ended, while it was closed.
func (d *schemaCompare) showRun(w *workspace, run *schemaRun) {
	if d.run != run {
		w.compareSchemasFrom(run.source)
		d.group, d.run = run.group, run
		d.from.at, d.to.at, d.options = run.source, run.target, run.options
		d.to.load(w, func() {})
	}
	d.open, d.form = true, run.failed()
}

// follow reads what the choices of the user lead to.
func (d *schemaCompare) follow(w *workspace) {
	w.comparable.ask(w)
	nothing := func() {}
	d.from.follow(w, nothing)
	d.to.follow(w, nothing)
	d.from.readVersion(w)
	d.to.readVersion(w)
	d.from.readTables(w, func() {
		for name := range d.picked {
			if !slices.Contains(d.from.tables, name) {
				delete(d.picked, name)
			}
		}
	})
	d.to.readTables(w, nothing)
	pair := [2]string{d.from.at.ConnectionID, d.to.at.ConnectionID}
	if pair != d.routinesFor {
		d.routinesFor, d.routinesCompared = pair, false
		if pair[0] != "" && pair[1] != "" {
			w.background.run(func() func() {
				abilities, err := w.core.compareAbilities(pair[0], pair[1])
				return func() {
					if d.routinesFor == pair {
						d.routinesCompared = err == nil && abilities.Routines
					}
				}
			})
		}
	}
	if at := d.from.at; d.from.settled() && d.routinesCompared && d.options.Functions && at != d.routinesOf {
		d.routinesOf, d.routines = at, nil
		w.background.run(func() func() {
			names, err := w.core.comparableNames(at, true)
			return func() {
				if d.routinesOf == at && err == nil {
					d.routines = names
				}
			}
		})
	}
}

type compareAbilities struct {
	Routines    bool `json:"routines"`
	Transaction bool `json:"transaction"`
}

func (core *coreSession) compareAbilities(source, target string) (abilities compareAbilities, err error) {
	err = core.call("compare.abilities", map[string]string{"sourceConnectionId": source, "targetConnectionId": target}, &abilities)
	return abilities, err
}

// swap exchanges the sides, with the tables that were given another name.
func (d *schemaCompare) swap() {
	swapSides(&d.from, &d.to)
	picked, mapped := map[string]bool{}, map[string]string{}
	for name, on := range d.picked {
		if !on {
			continue
		}
		if other := d.targetOf(name, d.from.tables); other != "" {
			picked[other] = true
			if other != name {
				mapped[other] = name
			}
		}
	}
	d.picked, d.mapped, d.extra = picked, mapped, map[string]bool{}
	d.pickedRoutines, d.restrictRoutines = map[string]bool{}, false
}

// targetOf is the table a ticked one is compared with, or "" when there is none.
func (d *schemaCompare) targetOf(name string, tables []string) string {
	if other := d.mapped[name]; other != "" && slices.Contains(tables, other) {
		return other
	}
	taken := func(table string) bool {
		for source, other := range d.mapped {
			if other == table && source != name && d.picked[source] {
				return true
			}
		}
		return false
	}
	if slices.Contains(tables, name) && !taken(name) {
		return name
	}
	if !d.options.AnyTableNameCase {
		return ""
	}
	found := ""
	for _, table := range tables {
		if strings.EqualFold(table, name) && !taken(table) {
			if found != "" {
				return ""
			}
			found = table
		}
	}
	return found
}

// chosen are the ticked ones of names, in their order. It is never nil.
func chosenNames(names []string, picked map[string]bool) []string {
	chosen := []string{}
	for _, name := range names {
		if picked[name] {
			chosen = append(chosen, name)
		}
	}
	return chosen
}

// sharedSchemas are the schemas that both sides have, besides the two that are chosen.
func (d *schemaCompare) sharedSchemas() []string {
	var shared []string
	if !d.from.settled() || !d.to.settled() {
		return nil
	}
	for _, schema := range d.from.schemas {
		if schema != d.from.at.Schema && schema != d.to.at.Schema && slices.Contains(d.to.schemas, schema) {
			shared = append(shared, schema)
		}
	}
	return shared
}

func (d *schemaCompare) tooManyRoutines() bool {
	return d.comparesRoutines() && !d.restrictRoutines && len(d.routines) > unrestrictedRoutines
}

func (d *schemaCompare) comparesRoutines() bool { return d.options.Functions && d.routinesCompared }

func (d *schemaCompare) ready() bool {
	tables := d.options.Tables && (!d.restrict || len(chosenNames(d.from.tables, d.picked)) > 0)
	routines := d.comparesRoutines() && (!d.restrictRoutines || len(chosenNames(d.routines, d.pickedRoutines)) > 0)
	return d.from.settled() && d.to.settled() && d.from.at != d.to.at && !d.running() && !d.tooManyRoutines() &&
		(tables || routines) && (tables || !d.options.Tables) && (routines || !d.comparesRoutines())
}

func (d *schemaCompare) running() bool {
	return slices.ContainsFunc(d.group, func(run *schemaRun) bool { return !run.over() })
}

// request is the options for a run between the chosen places. The choice of tables is not
// for the other schemas.
func (d *schemaCompare) request(extra bool) compareOptions {
	options := d.options
	options.Functions = d.comparesRoutines()
	options.Selected, options.Routines, options.Mappings = nil, nil, []tableMapping{}
	if d.restrict && !extra {
		options.Selected = chosenNames(d.from.tables, d.picked)
		for _, name := range options.Selected {
			if other := d.targetOf(name, d.to.tables); other != "" && other != name {
				options.Mappings = append(options.Mappings, tableMapping{name, other})
			}
		}
	}
	if d.restrictRoutines && !extra {
		options.Routines = chosenNames(d.routines, d.pickedRoutines)
	}
	return options
}

// compare starts a comparison of the chosen places, and then one of each other schema. They
// run one after the other: some servers answer one question at a time.
func (d *schemaCompare) compare(w *workspace) {
	for _, run := range d.group {
		run.forget(w)
	}
	d.group = nil
	add := func(schema string) {
		run := &schemaRun{workspace: w, id: newComparisonID(), source: d.from.at, target: d.to.at, options: d.request(schema != "")}
		if schema != "" {
			run.source.Schema, run.target.Schema = schema, schema
		}
		d.group = append(d.group, run)
	}
	add("")
	for _, schema := range chosenNames(d.sharedSchemas(), d.extra) {
		add(schema)
	}
	for _, run := range d.group {
		run.group = d.group
	}
	d.run, d.form = d.group[0], false
	d.run.start()
}

// again compares the shown places another time. Of several schemas it is only that one.
func (d *schemaCompare) again(w *workspace) {
	d.unlessEdited(func() {
		old := d.run
		run := &schemaRun{workspace: w, id: newComparisonID(), source: old.source, target: old.target, options: old.options}
		i := slices.Index(d.group, old)
		d.group[i] = run
		for _, other := range d.group {
			other.group = d.group
		}
		old.forget(w)
		d.run = run
		run.start()
	})
}

// unlessEdited calls proceed, after a question when the user has changed the script.
func (d *schemaCompare) unlessEdited(proceed func()) {
	if d.run == nil || !d.run.edited() {
		proceed()
		return
	}
	d.discard = resultDialog{
		open: true, title: tr("Unsaved changes"), action: tr("Discard"), proceed: proceed,
		message: tr("The deploy script has unsaved changes that will be lost."),
	}
}

func (w *workspace) declareSchemaCompare() {
	d := &w.schemaCompare
	if !d.open {
		return
	}
	d.follow(w)
	run := d.run
	if d.form {
		run = nil
	}
	frame := dialog{title: tr("Compare Schemas"), icon: &lucide.GitCompareArrows, calm: true, width: 1100, height: min(820, w.height-32), stays: true}
	dismissed, closed := frame.declare(func() {
		ui.Column().Fill().Gap(12).Children(func() {
			d.declareGroup()
			if run == nil {
				d.declareForm(w)
			} else {
				run.declare()
			}
		})
	}, func() {
		if run == nil {
			d.declareFormButtons(w)
		} else {
			run.declareButtons(d)
		}
	})
	if d.choosing {
		d.declareOptions()
		return
	}
	if run != nil {
		run.declareQuestions(w)
	}
	d.discard.declare()
	if (dismissed || closed) && (run == nil || !run.deploying) {
		d.open = false
	}
}

// declareGroup switches between the schemas that were compared together.
func (d *schemaCompare) declareGroup() {
	if len(d.group) < 2 {
		return
	}
	ui.Row().FillWidth().Shrink(0).PadBottom(6).Gap(4).DrawOver(drawLowerEdge).Children(func() {
		for _, run := range d.group {
			ui.Key(run.id)
			tint := ink
			if run.failed() {
				tint = danger
			}
			button := ui.ButtonBase(run.source.Schema).Height(28).PadX(10).Gap(6).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
			if run == d.run {
				button.Background(muted)
			}
			button.Children(func() {
				if !run.over() {
					ui.Spinner().Size(12, 12)
				}
				ui.Text(run.source.Schema).FontSize(12).Weight(500).Color(tint)
				if run.found {
					ui.Textf("(%d)", len(run.tops)).FontSize(12).Color(mutedInk)
				}
			})
			if button.Clicked() && run != d.run {
				ui.After(func() { d.unlessEdited(func() { d.run, d.form = run, run.failed() }) })
			}
		}
	})
}
