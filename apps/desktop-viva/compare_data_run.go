package main

import (
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// dataRun is one comparison of tables: how far it is, and then what came out and what the
// user makes of it. It goes on while the dialog is closed.
type dataRun struct {
	workspace *workspace
	id        string // the core keeps the rows under it
	from, to  compareSide
	pairs     []comparedPair
	ignored   []string
	task      *backgroundTask
	next      int
	tables    []*dataTable

	plan    dataPlan
	plans   int // tells the reply of the last plan from one it replaced
	planned bool
	preview sqlPreview
	left    string // what the preview does not show

	sync        *backgroundTask // while it changes the target, and after
	applied     bool            // the target has the changes, which a second time would double
	done        int
	failed      []failedStatement
	holds       bool   // the changes wait in a transaction
	transaction string // the one they wait in
	broken      bool   // it cannot be committed any more
	resolving   bool
	exporting   bool
}

// dataTable is a compared table and what the user looks at and chose of it.
type dataTable struct {
	foundTable
	place  int
	folded bool
	kinds  [3]dataRows
}

// dataRows are the rows of a table that differ in one way. The core has them; those that
// were on the screen are here.
type dataRows struct {
	total   int
	rows    map[int]*comparedRow
	asked   map[int]bool // pages
	list    ui.ListState
	all     bool // all are shown, not only the first ones
	chosen  bool // all but the exceptions are, or only they
	unusual map[int]bool
}

func (r *dataRows) takes(row int) bool { return r.chosen != r.unusual[row] }

func (r *dataRows) count() int {
	if r.chosen {
		return r.total - len(r.unusual)
	}
	return len(r.unusual)
}

func (r *dataRows) choose(on bool) { r.chosen, r.unusual = on, map[int]bool{} }

func (r *dataRows) toggle(row int) {
	if r.unusual[row] {
		delete(r.unusual, row)
	} else {
		r.unusual[row] = true
	}
}

func (r *dataRun) comparing() bool { return r.task.running() }
func (r *dataRun) syncing() bool   { return r.sync != nil && r.sync.running() }

// settled reports whether nothing goes on and nothing waits for the user to decide.
func (r *dataRun) settled() bool {
	return !r.comparing() && !r.syncing() && r.transaction == "" && !r.resolving
}

func (r *dataRun) forget(w *workspace) {
	if r.comparing() {
		r.task.cancel()
	}
	w.forgetComparison(r.id)
}

func (r *dataRun) start() {
	w := r.workspace
	r.task = &backgroundTask{icon: lucide.GitCompareArrows, title: w.endpointName(r.from.at) + " → " + w.endpointName(r.to.at)}
	r.task.show = func() { w.dataCompare.showRun(w, r) }
	runTask(w, r.task, "compare.data", struct {
		ID      string         `json:"id"`
		Source  target         `json:"source"`
		Target  target         `json:"target"`
		Tables  []comparedPair `json:"tables"`
		Ignored []string       `json:"ignoredColumns"`
	}{r.id, r.from.place(), r.to.place(), r.pairs, r.ignored}, r.hear, func() {
		if r.task.state == taskDone {
			different := 0
			for _, table := range r.tables {
				if table.Status == "different" {
					different++
				}
			}
			r.task.counts = trf("%d of %d tables differ", different, len(r.tables))
			r.replan()
		}
	})
}

func (r *dataRun) hear(news tablesNews) {
	if news.Next != nil && *news.Next < len(r.pairs) {
		r.next = *news.Next
		r.task.object, r.task.share = r.pairs[r.next].Source, float32(r.next)/float32(len(r.pairs))
	}
	if found := news.Found; found != nil {
		table := &dataTable{foundTable: *found, place: len(r.tables)}
		for i, total := range [3]int{found.Added, found.Removed, found.Modified} {
			table.kinds[i] = dataRows{total: total, rows: map[int]*comparedRow{}, asked: map[int]bool{}, chosen: found.Eligible, unusual: map[int]bool{}}
		}
		r.tables = append(r.tables, table)
	}
}

// rowsAtOnce is how many rows are read together.
const rowsAtOnce = 100

// row is a row that differs, or nil while it is read.
func (r *dataRun) row(table *dataTable, kind differenceKind, i int) *comparedRow {
	rows := &table.kinds[kind]
	if row := rows.rows[i]; row != nil {
		return row
	}
	page := i / rowsAtOnce
	if rows.asked[page] {
		return nil
	}
	rows.asked[page] = true
	w, from := r.workspace, page*rowsAtOnce
	w.background.run(func() func() {
		var read []*comparedRow
		err := w.core.call("compare.rows", map[string]any{"id": r.id, "table": table.place, "kind": kind.id(), "from": from, "count": rowsAtOnce}, &read)
		return func() {
			for i, row := range read {
				rows.rows[from+i] = row
			}
			if w.dataCompare.run == r {
				w.report(err)
			}
		}
	})
	return nil
}

type rowChoice struct {
	All        bool  `json:"all"`
	Exceptions []int `json:"exceptions"`
}

// replan writes the script for the rows that are chosen now.
func (r *dataRun) replan() {
	r.plans++
	r.planned = false
	w, plans := r.workspace, r.plans
	choices := make([]map[string]rowChoice, len(r.tables))
	for i, table := range r.tables {
		choices[i] = map[string]rowChoice{}
		for _, kind := range differenceKinds {
			rows := &table.kinds[kind]
			choice := rowChoice{All: rows.chosen, Exceptions: []int{}}
			for row := range rows.unusual {
				choice.Exceptions = append(choice.Exceptions, row)
			}
			choices[i][kind.id()] = choice
		}
	}
	w.background.run(func() func() {
		var plan dataPlan
		err := w.core.call("compare.planData", map[string]any{"id": r.id, "choices": choices}, &plan)
		var short string
		var characters, lines int
		if err == nil {
			short, characters, lines = shortScript(plan.SQL)
		}
		return func() {
			if r.plans != plans {
				return
			}
			if w.dataCompare.run == r {
				w.report(err)
			}
			r.plan, r.planned, r.left = plan, err == nil, ""
			if characters > 0 {
				r.left = trf("Preview truncated: %s characters across %s lines omitted. Copy still includes the full text.", grouped(characters), grouped(lines))
			}
			r.preview.show(dialectFor(w.databaseType(r.to.at)), short)
		}
	})
}

// choose takes all rows of a kind into the script, or none.
func (r *dataRun) choose(kind differenceKind, on bool) {
	for _, table := range r.tables {
		if table.Eligible {
			table.kinds[kind].choose(on)
		}
	}
	r.replan()
}

// The preview of a script has its beginning and its end.
const (
	previewCharacters = 8192
	previewLines      = 200
)

// shortScript leaves the middle out of a long script, and tells how much that is.
func shortScript(sql string) (short string, characters, lines int) {
	if len(sql) <= previewCharacters && strings.Count(sql, "\n") < previewLines {
		return sql, 0, 0
	}
	head, tail := sql[:min(len(sql), previewCharacters/2)], sql[max(len(sql)-previewCharacters/2, 0):]
	head = strings.ToValidUTF8(head, "")
	if parts := strings.SplitAfterN(head, "\n", previewLines/2+1); len(parts) > previewLines/2 {
		head = strings.Join(parts[:previewLines/2], "")
	}
	if parts := strings.Split(tail, "\n"); len(parts) > previewLines/2 {
		tail = strings.Join(parts[len(parts)-previewLines/2:], "\n")
	}
	tail = strings.ToValidUTF8(tail, "")
	if len(head)+len(tail) >= len(sql) {
		return sql, 0, 0
	}
	middle := sql[len(head) : len(sql)-len(tail)]
	return head + "\n…\n" + tail, len([]rune(middle)), strings.Count(middle, "\n") + 1
}

func (r *dataRun) executable() bool {
	return r.planned && r.settled() && r.plan.Statements > 0 && !r.applied
}

// execute changes the target, after the question for a production database. With hold the
// changes wait in a transaction for the user.
func (r *dataRun) execute(hold bool) {
	w, plan := r.workspace, r.plan
	w.guardChange(r.to.place(), "Data compare", plan.SQL, func() {
		if r.plan.Number != plan.Number || !r.executable() {
			return
		}
		r.done, r.failed, r.holds, r.broken = 0, nil, hold, false
		r.sync = &backgroundTask{icon: lucide.GitCompareArrows, title: tr("Compare Data") + " · " + w.endpointName(r.to.at)}
		r.sync.show = func() { w.dataCompare.showRun(w, r) }
		runTask(w, r.sync, "compare.sync", struct {
			Connection string `json:"connectionId"`
			Comparison string `json:"comparison"`
			Number     int    `json:"number"`
			Hold       bool   `json:"transaction"`
		}{r.to.at.ConnectionID, r.id, plan.Number, hold}, r.hearSync, r.finish)
	})
}

func (r *dataRun) hearSync(news syncNews) {
	if news.Done != nil {
		r.done = *news.Done
		r.sync.share = float32(r.done) / float32(max(r.plan.Statements, 1))
		r.sync.counts = trf("%d/%d statements", r.done, r.plan.Statements)
	}
	r.failed = append(r.failed, news.Failed...)
	if news.Waiting != "" {
		r.transaction = news.Waiting
	}
}

func (r *dataRun) finish() {
	w := r.workspace
	r.applied = r.transaction == "" && r.done > 0
	w.metadata.forget(r.to.at.ConnectionID)
	switch {
	case r.sync.state != taskDone:
		if r.sync.failure != "" {
			w.toaster.Show(errorMarker.ReplaceAllString(r.sync.failure, ""), "", ui.ToastError)
		}
	case len(r.failed) > 0:
		w.toaster.Show(r.syncSummary(), "", ui.ToastError)
	case r.transaction == "":
		w.toast(tr("Data sync executed successfully"))
		w.tablesChanged(r.to.at)
	}
}

func (r *dataRun) syncSummary() string {
	return trf("Succeeded %d, failed %d", r.plan.Statements-len(r.failed), len(r.failed))
}

// commit ends the transaction with the changes, or takes them back. then runs after it.
func (r *dataRun) commit(keep bool, then func()) {
	if r.transaction == "" || r.resolving {
		return
	}
	r.resolving = true
	w, transaction := r.workspace, r.transaction
	w.background.run(func() func() {
		err := w.core.call("compare.finish", map[string]any{"transaction": transaction, "commit": keep}, new(any))
		return func() {
			r.resolving = false
			gone := err != nil && (strings.Contains(err.Error(), "Transaction session not found") || strings.Contains(err.Error(), "expired"))
			if err != nil && !gone {
				// Nobody knows whether a commit that failed was done, so there is no second one.
				r.broken = r.broken || keep
				w.report(err)
				return
			}
			unsure := gone && r.broken
			r.transaction = ""
			switch {
			case unsure:
				w.toaster.Show(tr("Commit result is unknown and the session no longer exists. Verify the data before running this SQL again."), "", ui.ToastError)
			case gone && keep:
				w.toaster.Show(tr("The transaction has ended or was rolled back. Compare again before retrying."), "", ui.ToastError)
			case keep:
				r.applied = true
				w.toast(tr("Data sync executed successfully"))
				w.tablesChanged(r.to.at)
			}
			if unsure || keep && !gone {
				// The rows are not different any more.
				if w.dataCompare.run == r {
					w.dataCompare.clear(w)
				}
			}
			then()
		}
	})
}

func (r *dataRun) export() {
	w := r.workspace
	path, ok := w.askForFile(app.SaveFileOptions{
		SuggestedName: "data-compare-diffs-" + time.Now().Format("2006-01-02") + ".xlsx", DefaultExtension: "xlsx",
		Filters: []app.FileFilter{{Name: "Excel", Pattern: "*.xlsx"}},
	})
	if !ok {
		return
	}
	r.exporting = true
	w.background.run(func() func() {
		err := w.core.call("compare.export", map[string]string{"id": r.id, "path": path}, new(any))
		return func() {
			r.exporting = false
			if err != nil {
				w.report(err)
				return
			}
			w.toast(trf("Diffs exported: %s", path))
		}
	})
}
