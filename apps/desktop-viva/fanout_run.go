package main

import (
	"crypto/rand"
	"errors"
	"math/big"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The most rows that are read of one target, and that are put together: see
// multiSourceResult.ts.
const (
	fanRows    = 10_000
	mergedRows = 50_000
)

type fanState uint8

const (
	fanPending fanState = iota
	fanRunning
	fanSuccess
	fanFailed
	fanSkipped  // the user did not agree to it
	fanNotAsked // the batch was cancelled before
)

// fanBatch is one run of the SQL on its targets.
type fanBatch struct {
	sql       string
	items     []*fanItem
	parallel  bool
	cancelled bool // what did not start is left out
	started   time.Time
	took      time.Duration // once it is over
	task      *backgroundTask
	merging   bool // the results are shown together
	merged    *mergedResult
}

type fanItem struct {
	at      target
	label   string
	state   fanState
	started time.Time
	took    time.Duration
	failure string
	reply   queryPageReply
}

func (b *fanBatch) running() bool { return b.task != nil && b.task.running() }

func (b *fanBatch) count(states ...fanState) int {
	count := 0
	for _, item := range b.items {
		if slices.Contains(states, item.state) {
			count++
		}
	}
	return count
}

func (b *fanBatch) done() int { return len(b.items) - b.count(fanPending, fanRunning) }

func (b *fanBatch) elapsed() time.Duration {
	if b.running() {
		return time.Since(b.started)
	}
	return b.took
}

// result is what the target answered: its first rows, or otherwise its last statement.
func (i *fanItem) result() *queryResult { return &i.reply.result }

func (i *fanItem) hasRows() bool { return i.state == fanSuccess && len(i.result().Columns) > 0 }

// affected is how many rows all statements wrote.
func (i *fanItem) affected() uint64 {
	rows := uint64(0)
	for _, run := range i.reply.Statements {
		rows += run.result.AffectedRows
	}
	return rows
}

// fanQuestion is asked once before dangerous SQL runs on several databases. A code has to be
// typed, so that a slip does not reach all of them.
type fanQuestion struct {
	open    bool
	asking  bool // what there is to ask is being found out
	code    string
	typed   ui.Field
	copied  bool
	preview sqlPreview
}

const codeLetters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789" // without those that look alike

func confirmCode() string {
	letters := make([]byte, 6)
	_, _ = rand.Read(letters) // it never fails
	for i, letter := range letters {
		letters[i] = codeLetters[int(letter)%len(codeLetters)]
	}
	return string(letters)
}

func (q *fanQuestion) matches() bool {
	return q.code != "" && strings.EqualFold(strings.TrimSpace(q.typed.Text()), q.code)
}

// execute asks what there is to ask and then runs the SQL.
func (f *fanOut) execute(w *workspace) {
	f.check(w, func() {
		f.question.asking = true
		chosen, sql := slices.Clone(f.chosen), f.sql
		w.background.run(func() func() {
			dangerous, blocked := false, target{}
			var failure error
			for _, at := range chosen {
				asked, err := w.core.questions(at, sql, false)
				if err != nil {
					failure = err
					break
				}
				dangerous = dangerous || asked.Dangerous
				if len(asked.Blocked) > 0 {
					blocked = at
				}
			}
			return func() {
				f.question.asking = false
				switch {
				case !f.open || !slices.Equal(f.chosen, chosen):
				case failure != nil:
					w.report(failure)
				case blocked != target{}:
					w.changes.gate.ask(f.tab, blocked, sql, func() {}) // says why it does not run
				case dangerous:
					f.question = fanQuestion{open: true, code: confirmCode()}
					f.question.preview.show(languageOf(sql, f.kind), sql)
				default:
					f.start(w)
				}
			}
		})
	})
}

// start asks about the targets that need an answer of their own, and then runs the SQL on
// those the user agreed to.
func (f *fanOut) start(w *workspace) {
	f.markUsed(w, time.Now())
	b := &fanBatch{sql: f.sql, parallel: f.parallel}
	for _, at := range f.chosen {
		b.items = append(b.items, &fanItem{at: at, label: w.targetName(at)})
	}
	f.agree(w, b, 0)
}

// agree asks about the targets from the given one on.
func (f *fanOut) agree(w *workspace, b *fanBatch, from int) {
	if from == len(b.items) {
		f.batch = b
		f.begin(w, b)
		return
	}
	item, gate := b.items[from], &w.changes.gate
	next := func() { f.agree(w, b, from+1) }
	gate.ask(f.tab, item.at, b.sql, next)
	gate.confirmed = true // to what is dangerous, and nothing is blocked
	gate.cancelled = func() {
		item.state = fanSkipped
		next()
	}
}

func (f *fanOut) begin(w *workspace, b *fanBatch) {
	b.started = time.Now()
	b.task = &backgroundTask{icon: lucide.Layers, title: tr("Multi-database execution"), state: taskRunning, started: b.started, outlives: true}
	b.task.stop = func() { b.cancel() }
	b.task.show = func() {
		if f.batch == b {
			f.open = true
		}
	}
	w.tasks.add(b.task)
	f.next(w, b)
}

// next starts what can start, and ends the batch when nothing is left.
func (f *fanOut) next(w *workspace, b *fanBatch) {
	for _, item := range b.items {
		switch {
		case item.state != fanPending:
			continue
		case b.cancelled:
			item.state = fanNotAsked
		case b.parallel || b.count(fanRunning) == 0:
			f.runItem(w, b, item)
		}
	}
	b.task.share = float32(b.done()) / float32(len(b.items))
	b.task.counts = trf("Targets %d/%d, succeeded %d, failed %d", b.done(), len(b.items), b.count(fanSuccess), b.count(fanFailed))
	if b.count(fanRunning) > 0 {
		return
	}
	b.took = time.Since(b.started)
	b.task.finished, b.task.state, b.task.object = time.Now(), taskDone, ""
	if b.cancelled {
		b.task.state = taskCancelled
	} else if b.count(fanFailed) > 0 {
		b.task.state = taskFailed
		for _, item := range b.items {
			if item.failure != "" {
				b.task.failure = item.failure
				break
			}
		}
	}
	b.merged = nil
	f.keepResults(w, b)
	if !f.open && !b.cancelled && b.count(fanSuccess) > 1 {
		w.toaster.Show(trf("%d data source(s) finished; the merged view is ready", b.count(fanSuccess)), "", ui.ToastDefault)
	}
}

func (f *fanOut) runItem(w *workspace, b *fanBatch, item *fanItem) {
	item.state, item.started, item.failure, item.reply = fanRunning, time.Now(), "", queryPageReply{}
	b.task.object = item.label
	at, sql := item.at, b.sql
	w.background.run(func() func() {
		reply, err := w.core.query(at, place{}, sql, fanRows, &recording{}) // never in a tab's transaction
		if err == nil {
			err = reply.anyFailure()
		}
		return func() {
			w.historyChanged()
			item.took, item.reply, item.state = time.Since(item.started), reply, fanSuccess
			if err != nil {
				item.state, item.failure = fanFailed, err.Error()
			} else {
				w.noteQueried(at.ConnectionID)
			}
			f.next(w, b)
		}
	})
}

// again runs the SQL on a target once more that it did not work on.
func (f *fanOut) again(w *workspace, b *fanBatch, item *fanItem) {
	if b.running() {
		return
	}
	gate := &w.changes.gate
	gate.ask(f.tab, item.at, b.sql, func() {
		item.state, b.cancelled = fanPending, false
		f.begin(w, b)
	})
	gate.confirmed = true
}

// cancel leaves out what has not started. A statement that runs comes to its end.
func (b *fanBatch) cancel() {
	b.cancelled, b.task.cancelling = true, true
	for _, item := range b.items {
		if item.state == fanPending {
			item.state = fanNotAsked
		}
	}
}

// keepResults gives what each target answered a tab among the results of the editor, unless
// that is at work or gone.
func (f *fanOut) keepResults(w *workspace, b *fanBatch) {
	tab := f.tab
	if tab.busy || tab.table != nil || !slices.Contains(w.tabs, tabPage(tab)) {
		return
	}
	pane := &tab.results
	pane.keepRun(true) // what is on screen stays
	for _, item := range b.items {
		if item.state != fanSuccess && item.failure == "" {
			continue
		}
		if pane.keeper.front != nil {
			pane.startRun()
		}
		if len(item.reply.Statements) == 0 {
			pane.script, pane.ranAt = b.sql, item.at
			pane.fail(errors.New(item.failure))
		} else {
			pane.show(item.at, b.sql, item.reply)
			for _, result := range pane.results {
				result.page.Size = fanRows // as they were read
				result.learnTotal()
			}
		}
		pane.keepRun(true)
		pane.keeper.front.name = item.label
	}
	tab.output, tab.hidden = true, false
}

// mergedResult is the rows of all targets in one table.
type mergedResult struct {
	columns []string
	types   []string // of the first target that has the column
	rows    [][]value
	sources int
	full    int      // of the sources had as many rows as are read
	cut     bool     // not all rows are here
	sums    []string // of the columns that hold numbers and nothing else, or ""
	counts  []int    // how many numbers are in them
	pane    resultPane
}

// merge puts the rows of the targets below each other, with their name before them. Columns of
// one name are one; what a target has not is empty.
func (b *fanBatch) merge() *mergedResult {
	m := &mergedResult{columns: []string{tr("Source")}, types: []string{""}}
	type column struct {
		name string
		nth  int // of that name in one result
	}
	places := map[column]int{}
	for _, item := range b.items {
		if !item.hasRows() {
			continue
		}
		result := item.result()
		m.sources++
		if len(result.Rows) >= fanRows {
			m.full++
		}
		seen, to := map[string]int{}, make([]int, len(result.Columns))
		for i, name := range result.Columns {
			if name = strings.TrimSpace(name); name == "" {
				name = "column_" + strconv.Itoa(i+1)
			}
			at := column{name, seen[name]}
			seen[name]++
			if _, known := places[at]; !known {
				places[at] = len(m.columns)
				kind := ""
				if i < len(result.ColumnTypes) {
					kind = result.ColumnTypes[i]
				}
				m.columns, m.types = append(m.columns, name), append(m.types, kind)
			}
			to[i] = places[at]
		}
		for _, row := range result.Rows {
			if len(m.rows) == mergedRows {
				m.cut = true
				break
			}
			merged := make([]value, 1, len(m.columns))
			merged[0] = value{kind: textValue, text: item.label}
			for i, cell := range row[:min(len(row), len(to))] {
				for len(merged) <= to[i] {
					merged = append(merged, value{kind: nullValue})
				}
				merged[to[i]] = cell
			}
			m.rows = append(m.rows, merged)
		}
	}
	for i, row := range m.rows {
		for len(row) < len(m.columns) {
			row = append(row, value{kind: nullValue})
		}
		m.rows[i] = row
	}
	m.sums, m.counts = make([]string, len(m.columns)), make([]int, len(m.columns))
	for column := 1; column < len(m.columns); column++ {
		m.sums[column], m.counts[column] = sumOf(m.rows, column)
	}
	return m
}

// sumOf adds up a column. It is "" for one that holds something else than numbers.
func sumOf(rows [][]value, column int) (string, int) {
	var found statistics
	filled := 0
	for _, row := range rows {
		switch cell := row[column]; {
		case cell.kind == nullValue || cell.kind == textValue && strings.TrimSpace(cell.text) == "":
			continue
		case cell.kind != numberValue && cell.kind != textValue:
			return "", 0
		default:
			filled++
			if found.add(cell.text); len(found.numbers) != filled {
				return "", 0
			}
		}
	}
	if filled == 0 {
		return "", 0
	}
	sum := new(big.Rat)
	for _, number := range found.numbers {
		sum.Add(sum, number)
	}
	return decimalText(sum, found.scale), filled
}

// export writes what the merged view shows to a workbook, with the SQL on a sheet of its own.
func (f *fanOut) export(w *workspace, b *fanBatch) {
	type sheet struct {
		Name        string    `json:"name"`
		Columns     []string  `json:"columns"`
		ColumnTypes []string  `json:"columnTypes"`
		Rows        [][]value `json:"rows"`
	}
	text := func(said string) value { return value{kind: textValue, text: said} }
	data := sheet{Name: tr("Merged result"), Columns: b.merged.columns, Rows: b.merged.rows}
	if b.merged.sources == 0 {
		data.Columns = []string{tr("Source"), tr("Status"), tr("Affected rows"), trIn("multiDbExecute.durationColumn", "Elapsed"), tr("Error")}
		for _, item := range b.items {
			affected := text("")
			if item.state == fanSuccess {
				affected = value{kind: numberValue, text: strconv.FormatUint(item.affected(), 10)}
			}
			data.Rows = append(data.Rows, []value{text(item.label), text(item.state.name()), affected, text(taskTime(item.took)), text(item.failure)})
		}
	}
	data.ColumnTypes = make([]string, len(data.Columns))
	about := sheet{Name: "SQL", Columns: []string{"Result", "SQL"}, ColumnTypes: []string{"", ""}, Rows: [][]value{
		{text(tr("Executed at")), text(b.started.Format(time.DateTime))}, {text(trIn("multiDbExecute.durationColumn", "Elapsed")), text(taskTime(b.took))}, {text("SQL"), text(b.sql)},
	}}
	path, err := app.SaveFile(app.SaveFileOptions{SuggestedName: "dbx-merged-result_all_" + time.Now().Format("2006-01-02-15-04-05") + ".xlsx", DefaultExtension: "xlsx",
		Filters: []app.FileFilter{{Name: "Excel", Pattern: "*.xlsx"}}})
	if errors.Is(err, app.ErrCanceled) {
		return
	}
	rows := len(data.Rows)
	w.background.run(func() func() {
		if err == nil {
			err = w.core.call("export.sheets", struct {
				Path   string  `json:"path"`
				Sheets []sheet `json:"sheets"`
			}{path, []sheet{data, about}}, new(any))
		}
		return func() {
			if err != nil {
				w.toaster.Show(trf("Export failed: %s", err.Error()), "", ui.ToastError)
				return
			}
			w.toaster.Show(trf("Exported %d rows", rows), "", ui.ToastSuccess)
		}
	})
}

func (s fanState) name() string {
	switch s {
	case fanRunning:
		return trIn("multiDbExecute.running", "Running")
	case fanSuccess:
		return trIn("multiDbExecute.success", "Success")
	case fanFailed:
		return trIn("multiDbExecute.failed", "Failed")
	case fanSkipped:
		return trIn("multiDbExecute.skipped", "Skipped")
	case fanNotAsked:
		return trIn("multiDbExecute.notExecuted", "Not executed")
	}
	return trIn("multiDbExecute.pending", "Pending")
}
