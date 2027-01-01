package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// dataCompare is the dialog that compares the rows of tables and changes the target so
// that it has those of the source. It follows DataCompareDialog.vue.
type dataCompare struct {
	open     bool
	from, to compareSide
	at       [2]target // the places everything below is for

	picked map[string]bool // tables of the source
	pick   pickBox
	target string // what the only ticked table is compared with; several go by their names
	only   string // the only ticked table

	columns map[string]*pickableColumns // of the source, by table
	reads   int                         // tells the columns of this source from those of another

	keys      map[string][]string // columns that tell rows apart, where they are not the primary key
	ignored   []string            // columns in which a difference does not count
	ignoredIn map[string][]string // more of them for one table
	lists     map[string]*columnsPick
	unfolded  string // the table whose columns are shown, of several

	pair         [2]string // the connections transactions is for
	transactions bool      // the target can keep the changes for a commit
	hold         bool      // it does

	run     *dataRun
	failure ui.TextSelectionState
	hidden  [3]bool // kinds of differences
	beside  bool    // both rows beside each other
	limit   int     // rows of a kind that are shown at first
	leaving resultDialog
}

// pickableColumns are the columns of a table to choose from.
type pickableColumns struct {
	list    []comparableColumn
	loading bool
	failure string
}

func (c *pickableColumns) known() bool { return c != nil && !c.loading && c.failure == "" }

// compareDataFrom opens the dialog on a place, or on one of its tables.
func (w *workspace) compareDataFrom(at target, table string) {
	w.comparable.ask(w)
	d := &w.dataCompare
	if d.run != nil && !d.run.settled() {
		d.open = true // what it does now has to end first
		return
	}
	*d = dataCompare{
		open: true, from: compareSide{placeFields: placeFields{at: at, loads: d.from.loads}, lists: d.from.lists},
		to: compareSide{placeFields: placeFields{loads: d.to.loads}, lists: d.to.lists}, at: [2]target{at, {}}, limit: 100, reads: d.reads,
	}
	d.forgetTables()
	if table != "" {
		d.picked[table] = true
	}
	if at.ConnectionID != "" {
		d.from.load(w, func() {})
	}
}

// showRun opens the dialog on a comparison that went on, or ended, while it was closed.
func (d *dataCompare) showRun(w *workspace, run *dataRun) {
	if d.run != run && d.run != nil && !d.run.settled() {
		return
	}
	if d.run != run {
		w.compareDataFrom(run.from.at, "")
		d.from, d.to, d.at, d.run = run.from, run.to, [2]target{run.from.at, run.to.at}, run
		d.ignored, d.target = run.ignored, run.pairs[0].Target
		for _, pair := range run.pairs {
			d.picked[pair.Source] = true
			if pair.Keys != nil {
				d.keys[pair.Source] = pair.Keys
			}
			if len(pair.Ignored) > 0 {
				d.ignoredIn[pair.Source] = pair.Ignored
			}
		}
		if len(run.pairs) == 1 {
			d.only = run.pairs[0].Source
		}
	}
	d.open = true
}

// forgetTables starts over with the tables of another source.
func (d *dataCompare) forgetTables() {
	d.picked, d.only, d.unfolded = map[string]bool{}, "", ""
	d.columns, d.keys, d.ignoredIn = map[string]*pickableColumns{}, map[string][]string{}, map[string][]string{}
	d.lists = map[string]*columnsPick{}
	d.reads++
}

// clear drops what came out, which is not what is asked for now.
func (d *dataCompare) clear(w *workspace) {
	if d.run != nil {
		d.run.forget(w)
		d.run = nil
	}
}

func (d *dataCompare) busy() bool { return d.run != nil && !d.run.settled() }

// follow reads what the choices of the user lead to.
func (d *dataCompare) follow(w *workspace) {
	w.comparable.ask(w)
	nothing := func() {}
	d.from.follow(w, nothing)
	d.to.follow(w, nothing)
	if at := [2]target{d.from.at, d.to.at}; at != d.at {
		if at[0] != d.at[0] {
			d.forgetTables()
		}
		d.at, d.target = at, ""
		d.clear(w)
	}
	d.from.readTables(w, func() {
		for name := range d.picked {
			if !slices.Contains(d.from.tables, name) {
				delete(d.picked, name)
			}
		}
	})
	d.to.readTables(w, nothing)
	chosen := d.chosen()
	d.followOnly(chosen)
	d.readColumns(w, chosen)
	if pair := [2]string{d.from.at.ConnectionID, d.to.at.ConnectionID}; pair != d.pair {
		d.pair, d.transactions, d.hold = pair, false, false
		if pair[0] != "" && pair[1] != "" {
			w.background.run(func() func() {
				abilities, err := w.core.compareAbilities(pair[0], pair[1])
				return func() {
					if d.pair == pair {
						d.transactions = err == nil && abilities.Transaction
					}
				}
			})
		}
	}
}

// chosen are the ticked tables in the order of the list.
func (d *dataCompare) chosen() []string { return chosenNames(d.from.tables, d.picked) }

// followOnly chooses the table of the same name for the only ticked one.
func (d *dataCompare) followOnly(chosen []string) {
	only := ""
	if len(chosen) == 1 {
		only = chosen[0]
	}
	if only != d.only {
		if d.target == d.only { // it was not another table by the user's choice
			d.target = ""
		}
		d.only = only
	}
	if only != "" && d.target == "" && slices.Contains(d.to.tables, only) {
		d.target = only
	}
}

// targetOf is the table a ticked one is compared with.
func (d *dataCompare) targetOf(table string) string {
	if table == d.only && d.target != "" {
		return d.target
	}
	return table
}

func (d *dataCompare) matched(table string) bool {
	return slices.Contains(d.to.tables, d.targetOf(table))
}

// columnReads is how many tables have their columns read at once.
const columnReads = 4

func (d *dataCompare) readColumns(w *workspace, chosen []string) {
	loading := 0
	for _, columns := range d.columns {
		if columns.loading {
			loading++
		}
	}
	for _, table := range chosen {
		if loading == columnReads {
			return
		}
		if d.columns[table] != nil {
			continue
		}
		loading++
		columns, reads := &pickableColumns{loading: true}, d.reads
		d.columns[table] = columns
		request := struct {
			target
			Table string `json:"table"`
		}{d.from.place(), table}
		w.background.run(func() func() {
			var list []comparableColumn
			err := w.core.call("compare.columns", request, &list)
			return func() {
				if d.reads != reads {
					return
				}
				columns.list, columns.loading = list, false
				if err != nil {
					columns.failure = err.Error()
				}
			}
		})
	}
}

// columnsOf are the columns of a table as far as they are known.
func (d *dataCompare) columnsOf(table string) []comparableColumn {
	if columns := d.columns[table]; columns != nil {
		return columns.list
	}
	return nil
}

// allColumns are those of all ticked tables, each once.
func (d *dataCompare) allColumns(chosen []string) []comparableColumn {
	var all []comparableColumn
	seen := map[string]bool{}
	for _, table := range chosen {
		for _, column := range d.columnsOf(table) {
			if name := strings.ToLower(column.Name); !seen[name] {
				seen[name] = true
				all = append(all, column)
			}
		}
	}
	return all
}

func primaryKeyOf(columns []comparableColumn) []string {
	var key []string
	for _, column := range columns {
		if column.Key {
			key = append(key, column.Name)
		}
	}
	return key
}

// keysOf are the columns that tell the rows of a table apart, and whether the user chose them.
func (d *dataCompare) keysOf(table string) (keys []string, manual bool) {
	if keys, manual = d.keys[table]; manual {
		return keys, true
	}
	return primaryKeyOf(d.columnsOf(table)), false
}

// setKeys keeps the choice of the user, unless it is the primary key.
func (d *dataCompare) setKeys(table string, keys []string) {
	if slices.Equal(keys, primaryKeyOf(d.columnsOf(table))) {
		delete(d.keys, table)
	} else {
		d.keys[table] = append([]string{}, keys...)
	}
}

func hasName(names []string, name string) bool {
	return slices.ContainsFunc(names, func(other string) bool { return strings.EqualFold(other, name) })
}

// ignoredOf are the columns of a table in which a difference does not count. Those that
// tell its rows apart always count.
func (d *dataCompare) ignoredOf(table string) []string {
	keys, _ := d.keysOf(table)
	var ignored []string
	for _, column := range d.columnsOf(table) {
		if (hasName(d.ignored, column.Name) || hasName(d.ignoredIn[table], column.Name)) && !hasName(keys, column.Name) {
			ignored = append(ignored, column.Name)
		}
	}
	return ignored
}

// ignoreAudit adds the columns that tell when a row was made or changed.
func (d *dataCompare) ignoreAudit(w *workspace, chosen []string) {
	added := false
	for _, column := range d.allColumns(chosen) {
		if column.Audit && !hasName(d.ignored, column.Name) {
			d.ignored, added = append(d.ignored, column.Name), true
		}
	}
	if !added {
		w.toast(tr("No audit columns (create/update) found in the selected tables"))
		return
	}
	d.clear(w)
}

func (d *dataCompare) ready() bool {
	if !d.from.settled() || !d.to.settled() || d.to.listing || d.busy() {
		return false
	}
	chosen := d.chosen()
	if len(chosen) == 1 && d.matched(chosen[0]) && d.columns[chosen[0]].known() {
		keys, _ := d.keysOf(chosen[0])
		return len(keys) > 0
	}
	return len(chosen) > 0
}

// swap exchanges the sides. A single table goes along, and so do several with a table of
// their name on the other side.
func (d *dataCompare) swap(w *workspace) {
	picked := map[string]bool{}
	for _, table := range d.chosen() {
		if d.matched(table) {
			picked[d.targetOf(table)] = true
		}
	}
	other := ""
	if d.target != d.only {
		other = d.only
	}
	swapSides(&d.from, &d.to)
	d.forgetTables()
	d.picked, d.target, d.at = picked, other, [2]target{d.from.at, d.to.at}
	if chosen := d.chosen(); len(chosen) == 1 {
		d.only = chosen[0]
	}
	d.clear(w)
}

func (d *dataCompare) compare(w *workspace) {
	d.clear(w)
	run := &dataRun{workspace: w, id: newComparisonID(), from: d.from, to: d.to, ignored: append([]string{}, d.ignored...)}
	for _, table := range d.chosen() {
		run.pairs = append(run.pairs, comparedPair{table, d.targetOf(table), d.keys[table], append([]string{}, d.ignoredIn[table]...)})
	}
	d.run = run
	run.start()
}

// leave closes the dialog, after a question while changes wait to be committed.
func (d *dataCompare) leave() {
	run := d.run
	if run == nil || run.transaction == "" {
		d.open = false
		return
	}
	d.leaving = resultDialog{
		open: true, title: tr("Uncommitted changes"), action: tr("Rollback"), message: tr("There are uncommitted changes. Roll back and close?"),
		proceed: func() { run.commit(false, func() { d.open = false }) },
	}
}

func (w *workspace) declareDataCompare() {
	d := &w.dataCompare
	if !d.open {
		return
	}
	d.follow(w)
	run := d.run
	// While it changes the target in a transaction there is something to decide at its end. Its
	// close button stays, which would take the keyboard as it comes back.
	held := run != nil && (run.resolving || run.syncing() && run.holds)
	frame := workDialog{title: tr("Compare Data"), icon: lucide.GitCompareArrows, width: 1024, compact: true}
	_, closed := frame.declare(func() {
		d.declareForm(w)
		if run != nil {
			run.declare(d)
		}
	}, func() { d.declareButtons(w, held) })
	d.leaving.declare()
	if closed && !held {
		d.leave()
	}
}
