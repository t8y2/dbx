package main

import (
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/ui"
)

// movedKind is the objects of a kind that could move.
type movedKind struct {
	kind   objectKind
	names  []string
	picked []bool
	folded bool
}

func (g *movedKind) chosen() []string {
	var chosen []string
	for i, name := range g.names {
		if g.picked[i] {
			chosen = append(chosen, name)
		}
	}
	return chosen
}

func (g *movedKind) pickAll(on bool, shown func(string) bool) {
	for i, name := range g.names {
		if shown(name) {
			g.picked[i] = on
		}
	}
}

// dataTransfer is the dialog that moves tables from one database to another
// (DataTransferDialog.vue).
type dataTransfer struct {
	open     bool
	closes   bool // once the transfer starts
	from, to placeFields

	kinds      []*movedKind
	listed     target // what the kinds were read for
	lists      int    // tells the reply of the last list from one it replaced
	listing    bool
	filter     string
	onlyPicked bool
	first      []string // the tables to tick once they are listed
	views      []string // ticked, with first, as the lists arrive

	abilities transferAbilities
	pair      [2]string // of connections the abilities are for

	newNames map[string]string // of tables that get another name
	filters  map[string]string // of tables that move in part
	edit     tableEdit

	content, strategy     string
	tableCase, columnCase string
	skipChecks, nullable  bool
	oneTransaction        bool
	batch, timeout        string // as typed
	ownTimeout            bool

	failure string
	failed  ui.TextSelectionState
	review  transferReview
	runs    []*transferRun
}

// transferFrom opens the dialog on a place, with some of its tables ticked.
func (w *workspace) transferFrom(at target, tables ...string) {
	d := &w.dataTransfer
	*d = dataTransfer{
		open: true, closes: !w.panes.layout.TransferStays, from: placeFields{at: at, loads: d.from.loads}, to: placeFields{loads: d.to.loads}, first: tables, lists: d.lists, runs: d.runs,
		newNames: map[string]string{}, filters: map[string]string{}, content: structureAndData, strategy: keepAndAdd,
		tableCase: "preserve", columnCase: "preserve", timeout: "600",
	}
	if at.ConnectionID != "" {
		d.from.load(w, func() { d.arrive(w, &d.from) })
	}
}

// goTo chooses where the tables go.
func (d *dataTransfer) goTo(w *workspace, at target) {
	d.to.at = at
	d.to.load(w, func() { d.arrive(w, &d.to) })
}

// arrive takes in the lists of a side: it chooses a schema where there are some.
func (d *dataTransfer) arrive(w *workspace, side *placeFields) {
	if len(side.schemas) > 0 {
		side.at.Schema = usualSchema(side.schemas, side.at.Schema)
		side.shown = side.at
	}
	if d.from.at != d.listed {
		d.list(w)
	}
}

func (d *dataTransfer) list(w *workspace) {
	d.lists++
	list, at := d.lists, d.from.at
	d.listed, d.kinds, d.listing, d.failure = at, nil, at.Database != "", ""
	d.newNames, d.filters = map[string]string{}, map[string]string{}
	if !d.listing {
		return
	}
	if at.Schema == "" {
		at.Schema = at.Database
	}
	w.background.run(func() func() {
		var objects []transferObjects
		err := w.core.call("transfer.objects", at, &objects)
		return func() {
			if d.lists != list {
				return
			}
			if d.listing = false; err != nil {
				d.failure = err.Error()
				return
			}
			for _, of := range objects {
				group := &movedKind{kind: of.Kind, names: of.Names, picked: make([]bool, len(of.Names))}
				switch of.Kind {
				case tableKind:
					group.pickAll(true, func(name string) bool { return slices.Contains(d.first, name) })
				case viewKind:
					group.pickAll(true, func(name string) bool { return slices.Contains(d.views, name) })
				}
				d.kinds = append(d.kinds, group)
			}
			d.first, d.views = nil, nil
		}
	})
}

// follow reads what the choices of the user lead to.
func (d *dataTransfer) follow(w *workspace) {
	d.from.follow(w, func() { d.arrive(w, &d.from) })
	d.to.follow(w, func() { d.arrive(w, &d.to) })
	pair := [2]string{d.from.at.ConnectionID, d.to.at.ConnectionID}
	if pair == d.pair || pair[0] == "" || pair[1] == "" {
		return
	}
	d.pair, d.abilities, d.skipChecks, d.oneTransaction = pair, transferAbilities{}, false, false
	w.background.run(func() func() {
		var abilities transferAbilities
		err := w.core.call("transfer.abilities", struct {
			Source string `json:"sourceConnectionId"`
			Target string `json:"targetConnectionId"`
		}{pair[0], pair[1]}, &abilities)
		return func() {
			if d.pair != pair {
				return
			}
			if err != nil {
				d.failure = err.Error()
				return
			}
			d.abilities = abilities
			if !slices.Contains(d.strategies(), d.strategy) {
				d.strategy = keepAndAdd
			}
		}
	})
}

func (d *dataTransfer) swap(w *workspace) {
	d.from, d.to = d.to, d.from
	d.list(w)
}

// of is the group of a kind, or an empty one.
func (d *dataTransfer) of(kind objectKind) *movedKind {
	for _, group := range d.kinds {
		if group.kind == kind {
			return group
		}
	}
	return &movedKind{}
}

// hindrance is why objects of a kind cannot move, or "".
func (d *dataTransfer) hindrance(kind objectKind) string {
	switch {
	case kind == tableKind:
		return ""
	case d.content == dataOnly:
		return "Non-table objects are not transferred in data-only mode"
	case d.to.at.ConnectionID != "" && len(d.abilities.Kinds) > 0 && !slices.Contains(d.abilities.Kinds, kind):
		return "Cross-database transfer supports sequences only (plain DDL; view query bodies cannot be translated)"
	}
	return ""
}

// strategies are what can become of the tables that are there.
func (d *dataTransfer) strategies() []string {
	strategies := []string{keepAndAdd}
	if d.content != structureOnly {
		strategies = append(strategies, overwriteRows)
		if d.abilities.SkipDuplicates {
			strategies = append(strategies, skipDuplicates)
		}
		if d.abilities.Upsert {
			strategies = append(strategies, upsertRows)
		}
	}
	if d.abilities.Rebuild && d.content != dataOnly {
		strategies = append(strategies, rebuildTables)
	}
	return strategies
}

func (d *dataTransfer) canSkipChecks() bool {
	return d.abilities.ForeignKeyChecks && !d.oneTransaction && d.content != structureOnly && d.strategy != rebuildTables &&
		d.strategy != skipDuplicates && len(d.of(tableKind).chosen()) > 0
}

func (d *dataTransfer) canCommitOnce() bool {
	return d.abilities.TableTransaction && d.strategy == keepAndAdd && d.content != structureOnly && len(d.of(tableKind).chosen()) > 0
}

func (d *dataTransfer) ready() bool {
	from, to := d.from.at, d.to.at
	job := d.job()
	return !d.listing && !d.from.loading && !d.to.loading && d.review.step == noReview && from.Database != "" && to.Database != "" &&
		from != to && len(d.abilities.Kinds) > 0 && job.Request.count() > 0
}

// job is what the user has chosen.
func (d *dataTransfer) job() transferJob {
	from, to := d.from.at, d.to.at
	request := transferRequest{
		SourceConnection: from.ConnectionID, SourceDatabase: from.Database, SourceSchema: from.Schema,
		TargetConnection: to.ConnectionID, TargetDatabase: to.Database, TargetSchema: to.Schema,
		Tables: d.of(tableKind).chosen(), Objects: []transferSelection{}, CreateTable: d.content != dataOnly, Content: d.content, Mode: d.strategy,
		TableNameCase: d.tableCase, ColumnNameCase: d.columnCase, Ownership: "preserve",
		StripNotNull:   d.nullable && d.abilities.StripNotNull && d.content != dataOnly,
		OneTransaction: d.oneTransaction && d.canCommitOnce(),
		BatchSize:      typedNumber(d.batch, 0, maxRowLimit, 0),
		TableNames:     map[string]string{}, Filters: map[string]string{},
	}
	if from.Schema == "" {
		request.SourceSchema = from.Database
	}
	if to.Schema == "" {
		request.TargetSchema = to.Database
	}
	if request.Tables == nil {
		request.Tables = []string{}
	}
	if d.strategy == rebuildTables {
		request.Mode, request.Rebuild = keepAndAdd, true
	}
	for _, table := range request.Tables {
		if name := d.newNames[table]; name != "" {
			request.TableNames[table] = name
		}
		if filter := d.filters[table]; filter != "" && d.content != structureOnly {
			request.Filters[table] = filter
		}
	}
	for _, group := range d.kinds {
		if chosen := group.chosen(); group.kind != tableKind && len(chosen) > 0 && d.hindrance(group.kind) == "" {
			request.Objects = append(request.Objects, transferSelection{group.kind, chosen})
		}
	}
	job := transferJob{Request: request, SkipChecks: d.skipChecks && d.canSkipChecks()}
	job.noSnapshot = d.abilities.NoSnapshot && d.content != structureOnly && len(request.Tables) > 1
	if d.ownTimeout {
		seconds := typedNumber(d.timeout, 0, int(24*time.Hour/time.Second), 600)
		job.Timeout = &seconds
	}
	return job
}

// busyTables are the target tables of a job that another transfer writes to now.
func (d *dataTransfer) busyTables(job *transferJob) []string {
	var busy []string
	for _, run := range d.runs {
		if !run.task.running() {
			continue
		}
		other := &run.job.Request
		if other.TargetConnection != job.Request.TargetConnection || other.TargetDatabase != job.Request.TargetDatabase || other.TargetSchema != job.Request.TargetSchema {
			continue
		}
		for _, table := range job.Request.Tables {
			name := job.Request.targetTable(table)
			if slices.ContainsFunc(other.Tables, func(table string) bool { return strings.EqualFold(other.targetTable(table), name) }) {
				busy = append(busy, name)
			}
		}
	}
	return busy
}

// targetTable is what a table is called where it goes, but for its case.
func (r *transferRequest) targetTable(table string) string {
	if name := r.TableNames[table]; name != "" {
		return name
	}
	return table
}

func (d *dataTransfer) timeoutHint() string {
	if !d.ownTimeout {
		if len(d.abilities.Kinds) == 0 {
			return ""
		}
		limit := func(seconds int) string {
			if seconds == 0 {
				return "Unlimited"
			}
			return trf("%d seconds", seconds)
		}
		return trf("Source connection: %s; target connection: %s. The overall transfer has no total-duration limit.", tr(limit(d.abilities.SourceTimeout)), tr(limit(d.abilities.TargetTimeout)))
	}
	if seconds := typedNumber(d.timeout, 0, int(24*time.Hour/time.Second), 600); seconds > 0 {
		return trf("Source and target operations use a %d-second timeout. Streaming reads treat it as an inactivity window; the overall transfer has no total-duration limit.", seconds)
	}
	return "Database operations in this transfer have no time limit. The task can still be cancelled manually."
}
