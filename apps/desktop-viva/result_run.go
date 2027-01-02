package main

// load runs work of the pane off the UI thread. What it returns is dropped when
// another query or page was asked for meanwhile.
func (p *resultPane) load(work func() func()) {
	tab := p.tab
	tab.runs++
	run := tab.runs
	p.loading, tab.busy = true, true
	tab.workspace.background.run(func() func() {
		apply := work()
		return func() {
			if tab.runs == run {
				p.loading, tab.busy = false, false
				apply()
			}
		}
	})
}

// read reads a page of the result on screen in place of the one it shows. Changes that
// were not saved are dropped with their rows, as in the web client: only running a
// query asks first.
func (p *resultPane) read(page resultPage) { p.readThen(page, nil) }

// readThen calls then once the page is read, or has failed to be. A statement that
// writes does not run again for it.
func (p *resultPane) readThen(page resultPage, then func()) {
	if result := p.current(); result != nil && !result.Writes {
		p.runAgain(page, then)
	}
}

// runAgain runs the statement of the result on screen for a page of it.
func (p *resultPane) runAgain(page resultPage, then func()) {
	result := p.current()
	if result == nil || p.loading || p.saving {
		return
	}
	result.grid.finish()
	if table := p.tab.table; table != nil {
		table.read(table.query, page, false, then)
		return
	}
	if documents := p.tab.documents; documents != nil {
		documents.readPage(page, then)
		return
	}
	if asker, ok := p.tab.asker.(changingAsker); ok {
		asker.again(then)
		return
	}
	at, sql, core := result.at, result.SQL, p.tab.workspace.core
	asked, known := result.from(page)
	tab := p.tab
	where := tab.begin(at)
	p.load(func() func() {
		reply, err := core.readPage(at, where, sql, asked)
		tab.workspace.background.post(func() { tab.ended(where, reply.aftermath) })
		return func() {
			if then != nil {
				defer then()
			}
			if err != nil {
				p.report("Query Error", err)
				return
			}
			p.settle()
			moved := page.Offset != result.page.Offset || page.Size != result.page.Size
			result.statementRun, result.page, result.loaded = reply.statementRun, page, false
			if result.readAfter(known); asked.Steps > 0 && len(result.cursors) < page.Offset/page.Size {
				page.Offset = len(result.cursors) * page.Size // there are no more
				result.page = page
			}
			result.grid.offset, result.grid.unsaved = page.Offset, false
			result.grid.set.view.sort = page.by
			result.grid.replace(reply.result)
			if moved {
				result.grid.grid.Selection.Clear()
				result.grid.grid.Scroll.ScrollTo(0)
			}
			result.learnTotal()
			if result.Cells != nil {
				p.describe(result.describe(core)) // each page of documents has columns of its own
			}
			p.refreshPreview()
		}
	})
}

// refresh runs again what gave the result: all statements of the script when there were
// several, as in the web client, and otherwise the one, from its first page.
func (p *resultPane) refresh() {
	if table := p.tab.table; table != nil {
		table.refresh() // it reads and nothing else; see table_rows
		return
	}
	if documents := p.tab.documents; documents != nil {
		documents.refresh()
		return
	}
	if asker := p.tab.asker; asker != nil {
		asker.refresh()
		return
	}
	gate, result := &p.tab.editor.safety, p.current()
	if p.loading || p.saving || result == nil || gate.asking {
		return
	}
	// What is read again may have written: a script, or a DELETE with RETURNING.
	if len(p.results) > 1 || p.imported {
		at, script := p.ranAt, p.script
		gate.askAgain(p.tab, at, script, func() { p.tab.run(at, script, true) })
		return
	}
	gate.askAgain(p.tab, result.at, result.SQL, func() {
		if p.current() == result {
			p.runAgain(p.firstPage(result), nil)
		}
	})
}

func (p *resultPane) firstPage(result *statementResult) resultPage {
	page := result.page
	page.Offset, page.Size = 0, p.size
	return page
}

// readAgain reads a result from its first page, and then calls then. The rows of a table
// stay on the page they are on, as in the web client.
func (p *resultPane) readAgain(result *statementResult, then func()) {
	page := p.firstPage(result)
	if (p.tab.table != nil || p.tab.documents != nil) && !result.loaded && result.page.Size == p.size {
		page = result.page
	}
	p.readThen(page, then)
}

func (p *resultPane) report(title string, err error) {
	p.problem.title, p.problem.message = title, err.Error()
}

// open shows another result of the query, and finds out about its table the first time.
func (p *resultPane) open(index int) {
	if p.shown == index || p.loading {
		return
	}
	p.current().grid.finish()
	p.shown = index
	result := p.current()
	if result.source != nil || !result.hasRows() {
		return
	}
	core := p.tab.workspace.core
	p.load(func() func() {
		source, err := result.describe(core)
		return func() { p.describe(source, err) }
	})
}

// learnTotal takes the size of the whole result from a page that ends it.
func (r *statementResult) learnTotal() {
	rows := len(r.result.Rows)
	if r.Total != nil {
		r.estimate = 0
		switch {
		case r.Exact:
			r.total, r.counted = *r.Total, true
		case (rows > 0 || r.page.Offset == 0) && rows < r.page.Size:
			r.total, r.counted = r.page.Offset+rows, true
		default:
			r.estimate = *r.Total
		}
		return
	}
	switch end := r.page.Offset + rows; {
	case r.alone && rows > 0 && rows < r.page.Size && !r.goesOn():
		r.total, r.counted = end, true
	case r.counted && end > r.total:
		r.total = end // rows were added since they were counted
	}
}

// countable reports whether the rows of the whole result can be counted. Elasticsearch tells
// their number with a page, or does not.
func (r *statementResult) countable() bool { return r.CountSQL != "" && r.Cursors == nil }

// count counts the rows of the whole result, and then runs next.
func (p *resultPane) count(next func()) {
	result := p.current()
	if result == nil || result.counts || !result.countable() {
		return
	}
	result.counts = true
	counted := func(total int, err error) {
		if result.counts = false; err != nil {
			p.say(trf("Count failed: %s", err.Error()))
			return
		}
		result.total, result.counted = total, true
		if next != nil && result == p.current() {
			next()
		}
	}
	if documents := p.tab.documents; documents != nil {
		documents.count(counted)
		return
	}
	at, where, core := result.at, p.tab.placeAt(result.at), p.tab.workspace.core
	p.tab.workspace.background.run(func() func() {
		total, err := core.count(at, where, result.CountSQL)
		return func() { counted(total, err) }
	})
}

// sort has the database or the grid order the rows by a column; nil is the query's own
// order.
func (p *resultPane) sort(by *columnSort) {
	if table := p.tab.table; table != nil && table.sorts(by) {
		return
	}
	if documents := p.tab.documents; documents != nil && documents.sorts(by) {
		return
	}
	result := p.current()
	set, page := &result.grid.set, result.page
	if p.tab.asker != nil && by != nil {
		by.local = true // a request has no order
	}
	sorted := page.Sort != nil
	page.by, page.Sort = by, nil
	if by != nil && !by.local {
		page.Sort = &databaseSort{Columns: result.result.Columns, Column: by.column, Direction: "asc", TieBreakers: set.keyColumns()}
		if by.descending {
			page.Sort.Direction = "desc"
		}
	}
	if page.Sort != nil || sorted {
		page.Offset = 0
		p.read(page)
		return
	}
	result.page, set.view.sort = page, by
	set.arrange()
}

// keyColumns are the columns of the result that hold the table's primary key.
func (set *resultSet) keyColumns() []int {
	keys := []int{}
	for i, column := range set.table {
		if column != nil && column.PrimaryKey {
			keys = append(keys, i)
		}
	}
	return keys
}

// lastPage is the number of the last page, and false while it is not known.
func (r *statementResult) lastPage() (int, bool) {
	if r.counted {
		return max(1, (r.total+r.page.Size-1)/r.page.Size), true
	}
	return r.pageNumber(), !r.hasNext()
}

func (r *statementResult) pageNumber() int { return r.page.Offset/r.page.Size + 1 }

func (r *statementResult) hasNext() bool {
	if r.CountSQL == "" {
		return false
	}
	if r.counted {
		return r.page.Offset+r.page.Size < r.total
	}
	if r.Cursors != nil {
		return r.goesOn()
	}
	return len(r.result.Rows) >= r.page.Size
}

// goTo reads a page by its number.
func (p *resultPane) goTo(number int) {
	result := p.current()
	page := result.page
	if last, ok := result.lastPage(); ok {
		number = min(number, last)
	}
	if result.Items {
		number = min(number, len(result.cursors)+1) // the way to the ones after it is not known
	}
	page.Offset = (max(number, 1) - 1) * page.Size
	if page.Offset != result.page.Offset {
		p.walks(page, func() { p.read(page) })
	}
}

func (p *resultPane) goToLast() {
	last := func() {
		number, _ := p.current().lastPage()
		p.goTo(number)
	}
	if p.current().counted {
		last()
	} else {
		p.count(last)
	}
}

// loadedAtOnce is the most rows that are read together without a question.
const loadedAtOnce = 100_000

// canLoadAll reports whether the rows that are not here can be read. It reads all of
// them again, which would drop changes and repeat what a statement writes. A whole result
// is only shown to its end.
func (r *statementResult) canLoadAll() bool {
	return (r.Cursors == nil || r.Items) && len(r.result.Rows) > 0 && (r.whole() || !r.Writes && r.grid.set.pending() == 0)
}

// loadAll reads every row of the result in place of a page, up to the limit when nobody
// knows how many there are, and shows the last.
func (p *resultPane) loadAll() {
	result := p.current()
	result.grid.finish()
	if p.loading || p.saving || !result.canLoadAll() {
		return
	}
	if result.whole() {
		result.loaded, result.grid.last = true, true
		return
	}
	page := result.page
	page.Offset, page.Size = 0, max(result.total, loadedAtOnce)
	read := func() {
		p.readThen(page, func() {
			if rows := len(result.result.Rows); result.page == page {
				if rows < page.Size || result.counted && rows == result.total {
					result.total, result.counted, result.loaded = rows, true, true
				}
				result.grid.last = true
			}
		})
	}
	if page.Size > loadedAtOnce {
		p.dialog.confirmLoadAll(page.Size, read)
		return
	}
	read()
}

// resize changes how many rows a page has, from the first page on.
func (p *resultPane) resize(size int) {
	p.size = min(max(size, minPageSize), maxPageSize)
	if result := p.current(); result.CountSQL == "" {
		result.page.Size, result.counted = p.size, false // all of its rows are here
	} else if result.page.Size != p.size {
		result.counted = false
		p.readAgain(result, nil)
	}
}

// The least and most rows on a page, as paginationPageSize.ts of the web client has them.
const (
	minPageSize = 1
	maxPageSize = 1_000_000
)
