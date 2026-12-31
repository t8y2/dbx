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

// readThen calls then once the page is read, or has failed to be.
func (p *resultPane) readThen(page resultPage, then func()) {
	result := p.current()
	if result == nil || p.loading || p.saving {
		return
	}
	result.grid.grid.Finish()
	at, sql, core := result.at, result.SQL, p.tab.workspace.core
	p.load(func() func() {
		reply, err := core.readPage(at, sql, page)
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
			result.statementRun, result.page = reply.statementRun, page
			result.grid.offset, result.grid.unsaved = page.Offset, false
			result.grid.set.view.sort = page.by
			result.grid.replace(reply.result)
			if moved {
				result.grid.grid.Selection.Clear()
				result.grid.grid.Scroll.ScrollTo(0)
			}
			result.learnTotal()
			p.refreshPreview()
		}
	})
}

// refresh reads the page again.
func (p *resultPane) refresh() {
	if result := p.current(); result != nil {
		p.read(result.page)
	}
}

func (p *resultPane) report(title string, err error) {
	p.problem.title, p.problem.message = title, err.Error()
}

// open shows another result of the query, and finds out about its table the first time.
func (p *resultPane) open(index int) {
	if p.shown == index || p.loading {
		return
	}
	p.current().grid.grid.Finish()
	p.shown = index
	result := p.current()
	if result.source != nil || !result.hasRows() {
		return
	}
	at, sql, core := result.at, result.SQL, p.tab.workspace.core
	p.load(func() func() {
		source, err := core.describe(at, sql)
		return func() { p.describe(source, err) }
	})
}

// learnTotal takes the size of the whole result from a page that ends it.
func (r *statementResult) learnTotal() {
	rows := len(r.result.Rows)
	switch end := r.page.Offset + rows; {
	case r.alone && rows > 0 && rows < r.page.Size:
		r.total, r.counted = end, true
	case r.counted && end > r.total:
		r.total = end // rows were added since they were counted
	}
}

// count counts the rows of the whole result, and then runs next.
func (p *resultPane) count(next func()) {
	result := p.current()
	if result == nil || result.counts || result.CountSQL == "" {
		return
	}
	at, core := result.at, p.tab.workspace.core
	result.counts = true
	p.tab.workspace.background.run(func() func() {
		total, err := core.count(at, result.CountSQL)
		return func() {
			if result.counts = false; err != nil {
				p.say("Count failed: " + err.Error())
				return
			}
			result.total, result.counted = total, true
			if next != nil && result == p.current() {
				next()
			}
		}
	})
}

// sort has the database or the grid order the rows by a column; nil is the query's own
// order.
func (p *resultPane) sort(by *columnSort) {
	result := p.current()
	set, page := &result.grid.set, result.page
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
	return len(r.result.Rows) >= r.page.Size
}

// goTo reads a page by its number.
func (p *resultPane) goTo(number int) {
	result := p.current()
	page := result.page
	if last, ok := result.lastPage(); ok {
		number = min(number, last)
	}
	page.Offset = (max(number, 1) - 1) * page.Size
	if page.Offset != result.page.Offset {
		p.read(page)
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

// resize changes how many rows a page has, from the first page on.
func (p *resultPane) resize(size int) {
	p.size = min(max(size, minPageSize), maxPageSize)
	if page := p.current().page; page.Size != p.size {
		page.Size, page.Offset = p.size, 0
		p.current().counted = false
		p.read(page)
	}
}

// The least and most rows on a page, as paginationPageSize.ts of the web client has them.
const (
	minPageSize = 1
	maxPageSize = 1_000_000
)
