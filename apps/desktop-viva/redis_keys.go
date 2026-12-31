package main

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

type keySearch string

const (
	searchNames  keySearch = "key"
	searchValues keySearch = "value"
	searchBoth   keySearch = "all"
)

// How much one step of a scan may cost, from RedisKeyBrowser.vue and redisFuzzyScan.ts.
// SCAN visits keys and not matches, so a rare pattern would otherwise read all of them.
const (
	scanKeysPerPage   = 50_000 // visited for a page of keys, at most
	scanKeysMost      = 1_000_000
	scanCallsAtOnce   = 8
	fuzzyCount        = 10_000
	fuzzyPageMatches  = 500
	sweepCount        = 50_000 // for each call that reads all keys
	folderNewKeys     = 500
	folderScans       = 50
	metadataBatch     = 500
	keyMutationBatch  = 1000
	treeKeysMost      = 200_000 // of a search; more are a list
	buildAside        = 50_000  // keys that are arranged off the UI thread
	metadataDelay     = 120 * time.Millisecond
	valueSearchPause  = 400 * time.Millisecond
	rememberedQueries = 20
)

// keyList is the keys of a database that were read so far, and the search for them. It
// reads them with SCAN, a page at a time, and never with KEYS.
type keyList struct {
	page *redisPage

	field      ui.Field // the search text
	mode       keySearch
	fuzzy      bool
	persistent bool     // only keys without an expiry
	kind       string   // only keys of this type
	narrow     ui.Field // finds some of what a search found
	scope      string   // the pattern of the connection that limits what the tab shows
	inScope    keyPattern
	grouping   string // the groups that the tree was made with
	submitted  string // the pattern that was searched for last
	narrowed   string
	edited     bool // the search text is not what the list shows
	typed      string
	searchAt   time.Duration // when the search of values starts by itself

	all     []*redisKey
	known   map[string]*redisKey
	cursor  uint64
	more    bool
	total   uint64
	entire  bool // all has every key there is, so a search needs no server
	paused  bool // the user stopped a search of values
	loaded  bool // a first page was asked for
	failure string

	job     *scanJob
	epoch   int // tells replies for the keys that are listed from older ones
	folders map[string]*folderScan
	order   []string // the folders that are not read to their end

	tree     *keyTree
	shown    []*redisKey // that pass the filters
	rows     []keyRow
	stale    bool // rows have to be made again
	builds   int
	expanded map[string]bool
	compact  bool

	chosen   map[string]bool
	anchor   *keyNode
	selected string
	drag     *keyDrag
	under    *keyNode // the pointer

	missing   []string // rows on screen whose type is not known
	asking    bool
	filling   bool // the types of all keys
	filled    int
	unfilled  int
	gone      map[string]bool // the server said they are not there
	resolved  map[string]bool
	changing  bool // keys are being deleted or changed
	list      ui.ListState
	area      gfx.Rect
	firstRow  int // on screen, and where it is
	firstTop  float32
	templates bool // the suggestions are open
	history   bool
	focused   bool // the search has the keyboard
	place     int  // the suggestion the keys are on
}

type jobKind uint8

const (
	loadJob   jobKind = iota // the first page
	moreJob                  // the next one
	sweepJob                 // all of them
	folderJob                // a folder again
)

// scanJob is a read of keys that is under way. One runs at a time.
type scanJob struct {
	kind    jobKind
	calls   int // that are left
	found   int
	stopped bool
	afresh  bool // a sweep from the start
	inline  int  // keys a sweep has read the types of
	kept    []*redisKey
	seen    map[string]bool
	search  string // the ID of a search of values
	checked int
	matched int
	done    func(complete bool)

	folder *keyNode
	cursor uint64
	total  uint64
}

// folderScan is how far a folder was read that the pages of the list do not have in full.
type folderScan struct {
	cursor  uint64
	running bool
	done    bool
}

func newKeyList(page *redisPage) *keyList {
	return &keyList{
		page: page, mode: searchNames, submitted: everyKey, scope: everyKey, inScope: compileKeyPattern(everyKey), known: map[string]*redisKey{},
		tree: newKeyTree(defaultKeySeparator), expanded: map[string]bool{}, chosen: map[string]bool{}, folders: map[string]*folderScan{},
		gone: map[string]bool{}, resolved: map[string]bool{},
	}
}

func (l *keyList) setScope(filter string) {
	l.scope = firstText(strings.TrimSpace(filter), everyKey)
	l.inScope = compileKeyPattern(l.scope)
}

func (l *keyList) query() string { return strings.TrimSpace(l.field.Text()) }

// pattern is what the search asks for now, and searches whether that is not everything.
func (l *keyList) pattern() string {
	if l.mode != searchNames {
		return everyKey
	}
	return searchPattern(l.field.Text(), l.fuzzy)
}

func (l *keyList) searches() bool {
	if l.mode == searchNames {
		return l.pattern() != everyKey
	}
	return l.query() != ""
}

func (l *keyList) scanPattern() string {
	if pattern := l.pattern(); pattern != everyKey {
		return pattern
	}
	return l.scope
}

func (l *keyList) searchesValues() bool { return l.mode != searchNames && l.query() != "" }

// limited reports whether the list has only some of the keys on purpose.
func (l *keyList) limited() bool { return l.scope != everyKey || l.searches() }

func (l *keyList) local() bool { return l.entire && l.mode == searchNames && l.pattern() != everyKey }

// filters reports whether keys that were read are left out.
func (l *keyList) filters() bool {
	return l.persistent || l.kind != "" || l.local() || l.narrows()
}

func (l *keyList) narrows() bool {
	return l.mode == searchNames && l.submitted != everyKey && strings.TrimSpace(l.narrow.Text()) != ""
}

// passes makes the test that the filters are for keys that were read.
func (l *keyList) passes() func(key *redisKey) bool {
	var patterns []keyPattern
	if l.local() {
		patterns = append(patterns, compileKeyPattern(l.pattern()))
	}
	if l.narrows() {
		patterns = append(patterns, compileKeyPattern(searchPattern(l.narrow.Text(), true)))
	}
	persistent, kind := l.persistent, l.kind
	return func(key *redisKey) bool {
		// A key whose expiry is not known yet stays until it is.
		if persistent && key.TTL != noExpiry && key.TTL != unknownTTL || !matchesType(key.Type, kind) {
			return false
		}
		return !slices.ContainsFunc(patterns, func(p keyPattern) bool { return !p.matches(key.name()) })
	}
}

// separator is what the tree is made with, or "" for a list: a search with a pattern of
// the user's own shows its matches as they are.
func (l *keyList) separator(count int) string {
	look := l.page.look()
	if grouping := look.grouping(); grouping.Enabled {
		if grouping.Inside == groupTree {
			return look.Separator
		}
		return ""
	}
	if l.mode == searchNames && l.searches() && !l.fuzzy {
		return ""
	}
	if l.hierarchySearch() && count > treeKeysMost {
		return ""
	}
	return look.Separator
}

// hierarchySearch reports whether what was searched for shows as a tree, which has to stay
// of a size that can be used.
func (l *keyList) hierarchySearch() bool {
	if l.mode == searchNames && l.searches() {
		return l.fuzzy
	}
	return l.scope != everyKey
}

func (l *keyList) flat() bool { return l.tree.separator == "" || l.tree.groups != nil }

// partialFolders reports whether folders can be missing keys that a scan of them finds.
func (l *keyList) partialFolders() bool {
	return l.more && !l.flat() && !l.limited() && (l.job == nil || l.job.kind == moreJob)
}

func (l *keyList) busy() bool { return l.job != nil || l.changing }

func (l *keyList) sweeping() bool { return l.job != nil && l.job.kind == sweepJob }

// abandon drops what is under way. Replies to it change nothing any more.
func (l *keyList) abandon() {
	if l.job != nil && l.job.search != "" {
		l.page.stopSearch(l.job.search)
	}
	l.job = nil
	l.epoch++
	for _, folder := range l.folders {
		folder.running = false
	}
}

// load reads the first page of the search again. The folders that are open stay open.
func (l *keyList) load() {
	l.loaded, l.edited, l.paused, l.searchAt, l.failure = true, false, false, 0, ""
	l.typed = l.field.Text()
	l.page.remember(l.query())
	if pattern := l.pattern(); pattern != l.submitted {
		l.submitted = pattern
		l.narrow.SetText("")
	}
	l.empty()
	if l.mode != searchNames && l.query() == "" && l.scope == everyKey {
		return
	}
	l.more = true
	l.begin(&scanJob{kind: loadJob, done: func(complete bool) {
		if complete {
			l.fillFolders()
		}
	}})
}

// empty forgets the keys.
func (l *keyList) empty() {
	l.abandon()
	l.all, l.shown, l.known, l.entire = nil, nil, map[string]*redisKey{}, false
	l.cursor, l.more, l.total = 0, false, 0
	l.folders, l.order = map[string]*folderScan{}, nil
	l.gone, l.resolved = map[string]bool{}, map[string]bool{}
	l.selected, l.unfilled = "", 0
	l.chosen, l.anchor = map[string]bool{}, nil
	l.tree = l.newTree(0)
	l.builds++
	l.rows, l.stale = nil, true
}

func (l *keyList) loadMore() {
	if !l.more || l.busy() {
		return
	}
	l.paused = false
	l.begin(&scanJob{kind: moreJob, done: func(complete bool) {
		if complete {
			l.resumeFolder()
		}
	}})
}

// begin starts to read a page of what the search asks for.
func (l *keyList) begin(job *scanJob) {
	l.job = job
	switch {
	case l.searchesValues():
		l.searchPage(job)
	case l.mode == searchNames && l.fuzzy && l.searches() && !l.persistent && l.kind == "":
		job.calls = scanBudget(l.total, fuzzyCount)
		l.fuzzyPage(job)
	default:
		job.calls = scanBudget(0, l.pageSize())
		l.scanPage(job)
	}
}

// scanBudget is how many calls of count keys may look for a page of matches among total.
func scanBudget(total uint64, count int) int {
	keys := min(max(int(total), scanKeysPerPage), scanKeysMost)
	return (keys + count - 1) / count
}

func (l *keyList) pageSize() int { return l.page.look().PageSize }

// scanPage reads keys until some are new, and of the type the user wants.
func (l *keyList) scanPage(job *scanJob) {
	calls := scanCallsAtOnce
	if l.kind != "" {
		calls = 1 // the core stops at a full page, whatever is in it
	}
	calls = min(calls, job.calls)
	job.calls -= calls
	l.scan(job, scanRequest{Cursor: l.cursor, Pattern: l.scanPattern(), Count: l.pageSize(), Calls: calls, Types: true}, func(page scanPage) {
		fresh := l.take(page)
		wanted := slices.ContainsFunc(fresh, func(key *redisKey) bool { return matchesType(key.Type, l.kind) })
		if l.mode == searchNames && l.fuzzy && l.searches() && page.Total > 0 && job.found == 0 {
			job.calls = scanBudget(page.Total, l.pageSize()) - calls
		}
		job.found += len(fresh)
		if wanted || !l.more || job.calls <= 0 {
			l.finish(job, true)
			return
		}
		l.scanPage(job)
	})
}

// fuzzyPage looks for names that have the text in them. Their types are read once they
// are on screen.
func (l *keyList) fuzzyPage(job *scanJob) {
	job.calls--
	first := l.cursor == 0
	l.scan(job, scanRequest{Cursor: l.cursor, Pattern: l.scanPattern(), Count: fuzzyCount, Calls: 1}, func(page scanPage) {
		if first && page.Total > 0 {
			job.calls = scanBudget(page.Total, fuzzyCount) - 1
		}
		job.found += len(l.take(page))
		if !l.more || job.found >= fuzzyPageMatches || job.calls <= 0 {
			l.finish(job, true)
			return
		}
		l.fuzzyPage(job)
	})
}

// scan runs a call of a job and hands its reply on, unless the job was dropped.
func (l *keyList) scan(job *scanJob, request scanRequest, then func(page scanPage)) {
	w := l.page.workspace
	request.redisPlace = redisPlaceOf(l.page.at)
	w.background.run(func() func() {
		page, err := w.core.scanRedis(request)
		return func() {
			if l.job != job {
				return
			}
			if err != nil {
				l.fail(job, err)
				return
			}
			then(page)
		}
	})
}

func (l *keyList) fail(job *scanJob, err error) {
	l.finish(job, false)
	if isCancelled(err) {
		return
	}
	if len(l.all) == 0 {
		l.failure = err.Error()
	}
	l.page.workspace.report(err)
}

func (l *keyList) finish(job *scanJob, complete bool) {
	l.job = nil
	if job.done != nil {
		job.done(complete)
	}
}

// take adds a page to the list and returns the keys that are new.
func (l *keyList) take(page scanPage) []*redisKey {
	first := l.cursor == 0
	l.cursor = page.Cursor
	l.more = page.Cursor != 0 || page.Cancelled
	if first && !page.Cancelled || page.Total > 0 { // it is only counted for the first page
		l.total = page.Total
		if !l.limited() || page.Total > 0 {
			l.page.workspace.sidebar.redisCount(redisPlaceOf(l.page.at), &page.Total, 0)
		}
	}
	return l.append(page.Keys)
}

func (l *keyList) append(keys []*redisKey) []*redisKey {
	var fresh []*redisKey
	for _, key := range keys {
		if l.known[key.Raw] == nil && l.inScope.matches(key.name()) {
			l.known[key.Raw] = key
			delete(l.gone, key.Raw)
			fresh = append(fresh, key)
			if key.incomplete() {
				l.unfilled++
			}
		}
	}
	if len(fresh) == 0 {
		return nil
	}
	l.all = append(l.all, fresh...)
	if l.separator(len(l.all)) != l.tree.separator {
		l.arrange()
		return fresh
	}
	passes := l.passes()
	for _, key := range fresh {
		if passes(key) {
			l.shown = append(l.shown, key)
			l.tree.add(key)
		}
	}
	l.stale = true
	return fresh
}

// arrange makes the tree again from the keys that pass the filters. What is chosen and
// not shown any more is not chosen.
func (l *keyList) arrange() {
	l.builds++
	number, keys, passes := l.builds, l.all, l.passes()
	filters, empty := l.filters(), l.newTree(len(l.all))
	build := func() (shown []*redisKey, tree *keyTree) {
		shown = keys
		if filters {
			shown = slices.DeleteFunc(slices.Clone(keys), func(key *redisKey) bool { return !passes(key) })
		}
		return slices.Clip(shown), empty.with(shown)
	}
	use := func(shown []*redisKey, tree *keyTree) {
		l.shown, l.tree, l.stale, l.anchor = shown, tree, true, nil
		for raw := range l.chosen {
			if tree.leaves[raw] == nil {
				delete(l.chosen, raw)
			}
			tree.choose(raw, true)
		}
	}
	if len(keys) <= buildAside {
		use(build())
		return
	}
	l.page.workspace.background.run(func() func() {
		shown, tree := build()
		return func() {
			if l.builds == number {
				use(shown, tree)
			}
		}
	})
}

// sweep reads every key that is left, or all of them again. The list changes only once it
// is complete.
func (l *keyList) sweep(afresh bool, done func(complete bool)) {
	if l.busy() || !afresh && !l.more {
		return
	}
	job := &scanJob{kind: sweepJob, afresh: afresh, seen: map[string]bool{}, cursor: l.cursor, total: l.total, done: done}
	if afresh {
		job.cursor = 0
	}
	l.job, l.paused = job, false
	if l.searchesValues() {
		l.searchPage(job)
		return
	}
	l.sweepPage(job)
}

func (l *keyList) sweepPage(job *scanJob) {
	count, types := sweepCount, job.inline < sweepCount || l.kind != ""
	if l.kind != "" {
		count = l.pageSize()
	}
	l.scan(job, scanRequest{Cursor: job.cursor, Pattern: l.scanPattern(), Count: count, Calls: scanCallsAtOnce, Types: types}, func(page scanPage) {
		if types {
			job.inline += len(page.Keys)
		}
		if l.gather(job, page); job.cursor != 0 && !job.stopped {
			l.sweepPage(job)
			return
		}
		l.endSweep(job)
	})
}

// gather keeps a page of a sweep.
func (l *keyList) gather(job *scanJob, page scanPage) {
	for _, key := range page.Keys {
		if !job.seen[key.Raw] && (job.afresh || l.known[key.Raw] == nil) && l.inScope.matches(key.name()) {
			job.seen[key.Raw] = true
			job.kept = append(job.kept, key)
		}
	}
	job.cursor = page.Cursor
	if page.Total > 0 {
		job.total = page.Total
	}
}

// endSweep shows what a sweep read. One that was stopped is dropped: a part of the keys
// without a word would pass for all of them.
func (l *keyList) endSweep(job *scanJob) {
	if job.stopped {
		l.finish(job, false)
		return
	}
	names := l.mode == searchNames && !l.searches()
	if job.afresh {
		l.all, l.known, l.unfilled = nil, map[string]*redisKey{}, 0
		l.gone, l.resolved = map[string]bool{}, map[string]bool{}
		l.folders, l.order = map[string]*folderScan{}, nil
	}
	for _, key := range job.kept {
		l.known[key.Raw] = key
		if key.incomplete() {
			l.unfilled++
		}
	}
	l.all = append(slices.Clip(l.all), job.kept...)
	l.cursor, l.more, l.total, l.entire = job.cursor, job.cursor != 0, job.total, names && job.cursor == 0
	if l.known[l.selected] == nil {
		l.selected = ""
	}
	l.arrange()
	l.page.workspace.sidebar.redisCount(redisPlaceOf(l.page.at), &l.total, 0)
	l.finish(job, true)
}

// searchPage looks through the values of keys for the text. The core reports how far it is
// until it has a page of matches or the user stops it.
func (l *keyList) searchPage(job *scanJob) {
	w := l.page.workspace
	cursor := l.cursor
	if job.kind == sweepJob {
		cursor = job.cursor
	}
	request := valueSearch{
		redisPlace: redisPlaceOf(l.page.at), Cursor: cursor, Pattern: l.scope, Query: l.query(), Count: l.pageSize(), Names: l.mode == searchBoth,
	}
	w.background.run(func() func() {
		id, err := w.core.searchRedisValues(request)
		return func() {
			if l.job != job {
				if err == nil {
					l.page.stopSearch(id)
				}
				return
			}
			if err != nil {
				l.fail(job, err)
				return
			}
			job.search = id
			l.followSearch(job)
		}
	})
}

func (l *keyList) followSearch(job *scanJob) {
	w, id := l.page.workspace, job.search
	w.background.run(func() func() {
		update, err := w.core.nextOfRedisSearch(id)
		return func() {
			switch {
			case l.job != job:
			case err != nil:
				l.fail(job, err)
			case update.Status == "running":
				job.checked, job.matched = update.Checked, update.Matched
				l.followSearch(job)
			case update.Status == "failed":
				l.fail(job, fmt.Errorf("%s", update.Error))
			default:
				l.endSearch(job, update.Page)
			}
		}
	})
}

func (l *keyList) endSearch(job *scanJob, page scanPage) {
	job.search = ""
	l.paused = page.Cancelled
	if job.kind != sweepJob {
		l.take(page)
		l.finish(job, true)
		return
	}
	l.gather(job, page)
	if job.cursor != 0 && !page.Cancelled {
		l.searchPage(job)
		return
	}
	// What a search that was stopped has found is worth keeping, and it can go on.
	job.stopped = false
	l.endSweep(job)
}

// stop ends the sweep or the search of values that is under way.
func (l *keyList) stop() {
	job := l.job
	if job == nil || job.stopped {
		return
	}
	job.stopped = true
	if job.search != "" {
		l.page.stopSearch(job.search)
	}
}

// toggle opens or closes a folder. Its keys can be further on in the scan than the list
// is, so that they are looked for by themselves.
func (l *keyList) toggle(folder *keyNode) {
	l.expanded[folder.id] = !l.expanded[folder.id]
	l.stale = true
	if l.expanded[folder.id] && l.partialFolders() {
		l.fillFolder(folder.id, &folderBudget{folderScans}, nil)
	}
}

// folderBudget is the scans that one action of the user may use for folders.
type folderBudget struct{ scans int }

func (l *keyList) fillFolder(id string, budget *folderBudget, then func()) {
	folder := l.folders[id]
	if folder == nil {
		folder = &folderScan{}
		l.folders[id] = folder
	}
	if folder.done || folder.running || l.tree.folders[id] == nil {
		if then != nil {
			then()
		}
		return
	}
	folder.running = true
	l.order = append(slices.DeleteFunc(l.order, func(other string) bool { return other == id }), id)
	l.fillStep(id, folder, budget, 0, then)
}

func (l *keyList) fillStep(id string, folder *folderScan, budget *folderBudget, found int, then func()) {
	node := l.tree.folders[id]
	if node == nil || !l.expanded[id] || budget.scans <= 0 || found >= folderNewKeys || l.sweeping() {
		folder.running = false
		if then != nil {
			then()
		}
		return
	}
	calls := min(scanCallsAtOnce, budget.scans)
	budget.scans -= calls
	w, epoch := l.page.workspace, l.epoch
	request := scanRequest{
		redisPlace: redisPlaceOf(l.page.at), Cursor: folder.cursor, Pattern: subtreePattern(node.path, l.tree.separator), Count: l.pageSize(), Calls: calls, Types: true,
	}
	w.background.run(func() func() {
		page, err := w.core.scanRedis(request)
		return func() {
			if l.epoch != epoch {
				return
			}
			if err != nil {
				folder.running = false
				w.report(err)
				return
			}
			found += len(l.append(page.Keys))
			if folder.cursor = page.Cursor; page.Cursor == 0 {
				folder.running, folder.done = false, true
				l.order = slices.DeleteFunc(l.order, func(other string) bool { return other == id })
				if then != nil {
					then()
				}
				return
			}
			l.fillStep(id, folder, budget, found, then)
		}
	})
}

// fillFolders reads on in the folders that stayed open while the list was read again.
func (l *keyList) fillFolders() {
	if !l.partialFolders() {
		return
	}
	var open []string
	for id := range l.tree.folders {
		if l.expanded[id] {
			open = append(open, id)
		}
	}
	slices.Sort(open)
	budget := &folderBudget{folderScans}
	var next func()
	next = func() {
		if len(open) == 0 || budget.scans <= 0 || !l.partialFolders() {
			return
		}
		id := open[0]
		open = open[1:]
		l.fillFolder(id, budget, next)
	}
	next()
}

// resumeFolder reads on in one of the open folders, a different one each time.
func (l *keyList) resumeFolder() {
	if !l.partialFolders() {
		return
	}
	for _, id := range l.order {
		if folder := l.folders[id]; l.expanded[id] && folder != nil && !folder.running && !folder.done {
			l.fillFolder(id, &folderBudget{folderScans}, nil)
			return
		}
	}
}

// refreshFolder reads the keys of a folder again. Those that are gone leave the list once
// all of the folder was read.
func (l *keyList) refreshFolder(folder *keyNode) {
	if l.busy() {
		return
	}
	job := &scanJob{kind: folderJob, folder: folder}
	l.job = job
	l.refreshStep(job)
}

func (l *keyList) refreshStep(job *scanJob) {
	pattern := subtreePattern(job.folder.path, l.tree.separator)
	l.scan(job, scanRequest{Cursor: job.cursor, Pattern: pattern, Count: l.pageSize(), Calls: scanCallsAtOnce, Types: true}, func(page scanPage) {
		if job.cursor == 0 {
			job.total = page.Total
		}
		matches := l.passes()
		for _, key := range page.Keys {
			if l.inScope.matches(key.name()) && matches(key) {
				job.kept = append(job.kept, key)
			}
		}
		if job.stopped {
			l.finish(job, false)
			return
		}
		if job.cursor = page.Cursor; job.cursor != 0 {
			l.refreshStep(job)
			return
		}
		below := compileKeyPattern(pattern)
		l.dropKeys(func(key *redisKey) bool { return below.matches(key.name()) })
		for id := range l.folders {
			if strings.HasPrefix(id, job.folder.id) {
				delete(l.folders, id)
			}
		}
		l.folders[job.folder.id] = &folderScan{done: true}
		l.all = slices.Clip(l.all)
		l.append(job.kept)
		l.arrange()
		if job.total > 0 {
			l.total = job.total
			l.page.workspace.sidebar.redisCount(redisPlaceOf(l.page.at), &l.total, 0)
		}
		l.finish(job, true)
	})
}

// dropKeys takes keys out of what was read, without making the tree again.
func (l *keyList) dropKeys(gone func(key *redisKey) bool) int {
	before := len(l.all)
	l.all = slices.DeleteFunc(slices.Clone(l.all), func(key *redisKey) bool {
		if !gone(key) {
			return false
		}
		delete(l.known, key.Raw)
		if key.incomplete() && !l.resolved[key.Raw] {
			l.unfilled--
		}
		return true
	})
	return before - len(l.all)
}

// remove takes keys off the list that are not on the server any more.
func (l *keyList) remove(gone func(key *redisKey) bool) {
	removed := l.dropKeys(func(key *redisKey) bool {
		if !gone(key) {
			return false
		}
		l.page.keyGone(key.Raw)
		return true
	})
	if removed > 0 {
		l.arrange()
	}
}

// keep puts a key as it is now in the list, in place of what was known of it.
func (l *keyList) keep(key *redisKey) {
	old := l.known[key.Raw]
	if old == nil {
		return
	}
	passes := l.passes()
	before := passes(old)
	if old.incomplete() && !key.incomplete() && !l.resolved[key.Raw] {
		l.unfilled--
	}
	old.Type, old.TTL, old.seen = firstText(key.Type, old.Type), key.TTL, key.seen
	l.resolved[key.Raw] = true
	if passes(old) != before {
		l.arrange()
	}
}

// metadata asks for the types of keys that were listed by name only.
func (l *keyList) metadata(raws []string, then func(ok bool)) {
	w, epoch := l.page.workspace, l.epoch
	request := redisKeys{redisPlaceOf(l.page.at), raws}
	w.background.run(func() func() {
		found, err := w.core.redisMetadata(request)
		return func() {
			if l.epoch != epoch {
				l.asking, l.filling = false, false
				return
			}
			if err != nil {
				then(false)
				w.report(err)
				return
			}
			gone := map[string]bool{}
			filters := l.persistent || l.kind != ""
			for _, entry := range found {
				if entry.Type == "none" {
					gone[entry.Raw], l.gone[entry.Raw] = true, true
				} else if old := l.known[entry.Raw]; old != nil {
					if old.incomplete() && !l.resolved[entry.Raw] {
						l.unfilled--
					}
					l.resolved[entry.Raw] = true
					old.Type, old.TTL, old.seen = entry.Type, entry.TTL, entry.seen
				}
			}
			if len(gone) > 0 {
				l.remove(func(key *redisKey) bool { return gone[key.Raw] })
			} else if filters {
				l.arrange()
			}
			then(true)
		}
	})
}

// askMissing asks for what the rows on screen lack.
func (l *keyList) askMissing() {
	missing := l.missing
	l.missing = nil
	if len(missing) == 0 || l.asking || l.filling || l.sweeping() {
		return
	}
	l.asking = true
	l.page.workspace.background.run(func() func() {
		time.Sleep(metadataDelay) // the user may still scroll
		return func() { l.metadata(missing[:min(len(missing), metadataBatch)], func(bool) { l.asking = false }) }
	})
}

// fillAll asks for the types of every key in the list.
func (l *keyList) fillAll() {
	if l.filling {
		return
	}
	var raws []string
	for _, key := range l.all {
		if key.incomplete() && !l.resolved[key.Raw] {
			raws = append(raws, key.Raw)
		}
	}
	l.filling, l.filled = true, 0
	l.unfilled = len(raws)
	total := len(raws)
	var next func(ok bool)
	next = func(ok bool) {
		if l.filled = total - len(raws); !ok || len(raws) == 0 {
			l.filling = false
			return
		}
		batch := raws[:min(len(raws), metadataBatch)]
		raws = raws[len(batch):]
		l.metadata(batch, next)
	}
	next(true)
}

// submit starts the search that is typed. With every key at hand it only filters them.
func (l *keyList) submit() {
	if !l.entire || l.mode != searchNames {
		if l.pattern() != l.submitted || l.mode != searchNames {
			l.expanded = map[string]bool{}
		}
		l.load()
		return
	}
	l.page.remember(l.query())
	l.abandon()
	if pattern := l.pattern(); pattern != l.submitted {
		l.submitted, l.expanded = pattern, map[string]bool{}
		l.narrow.SetText("")
	}
	l.edited, l.typed, l.selected, l.chosen = false, l.field.Text(), "", map[string]bool{}
	l.arrange()
	l.list.ScrollTo(0, ui.ListStart)
}

// followText reacts to typing. A search of names waits for Enter, so that a pattern can be
// finished, and one of values starts after a pause.
func (l *keyList) followText() {
	canvas := ui.Canvas()
	if text := l.field.Text(); text != l.typed {
		l.typed, l.edited = text, true
		l.abandon()
		l.chosen, l.selected = map[string]bool{}, ""
		l.arrange()
		if l.mode == searchNames {
			l.more = false // the cursor belongs to the last pattern
		} else {
			l.searchAt = canvas.Now() + valueSearchPause
		}
	}
	if l.searchAt > 0 {
		if canvas.Now() >= l.searchAt {
			l.load()
			canvas.RequestFrame()
		} else {
			canvas.RequestFrameIn(l.searchAt - canvas.Now())
		}
	}
	if text := strings.TrimSpace(l.narrow.Text()); text != l.narrowed {
		l.narrowed, l.chosen = text, map[string]bool{}
		l.arrange()
	}
}

// choose changes which keys are chosen.
func (l *keyList) choose(node *keyNode, on bool) {
	node.each(func(key *redisKey) {
		if on {
			l.chosen[key.Raw] = true
		} else {
			delete(l.chosen, key.Raw)
		}
		l.tree.choose(key.Raw, on)
	})
}

func (l *keyList) chooseAll() {
	l.choose(&l.tree.root, true)
	l.anchor = nil
}

func (l *keyList) clearChosen() {
	l.choose(&l.tree.root, false)
	l.chosen = map[string]bool{}
}

// chooseEvery chooses all keys of the search, after it read those that are missing.
func (l *keyList) chooseEvery() {
	if l.busy() {
		return
	}
	if !l.more || l.page.grouped() {
		l.chooseAll()
		return
	}
	l.sweep(false, func(complete bool) {
		if complete {
			l.page.workspace.background.run(func() func() { return l.chooseAll }) // once the tree is there
		}
	})
}

// chosenKeys are the raw names of the chosen keys in the order of the list.
func (l *keyList) chosenKeys() []string {
	raws := make([]string, 0, len(l.chosen))
	for _, key := range l.shown {
		if l.chosen[key.Raw] {
			raws = append(raws, key.Raw)
		}
	}
	return raws
}

// countText tells how many keys there are.
func (l *keyList) countText() string {
	count := len(l.all)
	switch {
	case l.sweeping():
		count = l.swept()
	case l.filters():
		count = len(l.shown)
	case l.job != nil && count == 0:
		return l.loadingText()
	}
	if !l.limited() && l.kind == "" && l.total > 0 {
		return trf("%d / %d keys loaded", count, l.total)
	}
	if (l.limited() || l.kind != "") && l.more {
		return trf("%d+ keys", count)
	}
	return trf("%d keys", count)
}

// swept is how many keys a read of all has so far.
func (l *keyList) swept() int {
	if l.job.afresh {
		return len(l.job.kept)
	}
	return len(l.job.kept) + len(l.all)
}

func (l *keyList) loadingText() string {
	switch {
	case !l.searchesValues():
		return tr("Loading keys...")
	case l.mode == searchBoth:
		return tr("Searching keys and values...")
	}
	return tr("Searching values...")
}
