package main

import (
	"os"
	"strings"

	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
)

// asker is a page that writes its requests itself and shows what comes back as a tab does.
type asker interface{ refresh() }

// changingAsker is one whose rows can be changed.
type changingAsker interface {
	asker
	again(then func()) // reads the rows again
	changes(result *statementResult) mongoSave
	method(name string) string // that does something with the changes
}

// queryTab is an editor over the result of what it last ran.
type queryTab struct {
	// documents is the page the results are of when they are the documents of a collection.
	documents *documentsPage
	asker     asker // the same for a page with requests of its own
	tabHead
	at      target
	saved   string     // the SQL that is not a change: what the tab opened with
	savedID string     // the saved query it shows, or ""
	source  *sourceTab // the object whose source it edits, or nil
	editor  sqlEditor
	results resultPane
	busy    bool
	runs    int        // tells the reply of the last run from one it replaced
	output  bool       // there are results under the editor
	hidden  bool       // and the user has put them away
	table   *tablePage // the table the tab is on, which has no editor then
	mongo   mongoShell
	keeping bool // a change of a default query is about to be stored
	session tabSession
}

func newQueryTab(w *workspace, id int, title string, at target) *queryTab {
	tab := &queryTab{tabHead: tabHead{workspace: w, id: id, title: title}, at: at}
	tab.results.init(tab)
	return tab
}

func (tab *queryTab) databaseType() string {
	if connection := tab.workspace.connection(tab.at.ConnectionID); connection != nil {
		return connection.DatabaseType
	}
	return ""
}

func (tab *queryTab) kind() tabKind {
	switch {
	case tab.table == nil:
		return queryKind
	case tab.table.structure != nil:
		return structureKind
	}
	return dataKind
}

func (tab *queryTab) place() target { return tab.at }

func (tab *queryTab) icon() (gfx.Icon, gfx.Color) {
	if tab.source != nil {
		return tab.source.icon()
	}
	if tab.kind() == dataKind {
		if object, known := objectIcons[tab.table.object.Kind]; known {
			return *object.icon, object.color
		}
		return kindIcon(dataKind), tableIconColor
	}
	return kindIcon(tab.kind()), queryIconColor
}

func (tab *queryTab) facts() [][2]string {
	facts := [][2]string{{"Title:", tab.title}, {"Connection:", tab.workspace.connectionName(tab.at.ConnectionID)}, {"Database:", tab.at.Database}, {"Schema:", ""}}
	if tab.at.Schema != tab.at.Database {
		facts[3][1] = tab.at.Schema
	}
	if tab.table != nil {
		return append(facts[1:], [2]string{"Table:", tab.table.object.Name})
	}
	return facts
}

func (tab *queryTab) declare() {
	if tab.table != nil {
		tab.table.declare()
		return
	}
	tab.keepDefaultQuery()
	tab.editor.declare(tab)
	if tab.output && tab.hidden {
		tab.declareShowResults()
	}
}

func (tab *queryTab) takeKeyboard() bool {
	tab.editor.focus = tab.table == nil
	return tab.editor.focus
}

// load reads what a table shows. A query runs only when it is asked to.
func (tab *queryTab) load() {
	if tab.table != nil && tab.table.waiting {
		tab.table.open()
	}
}

func (tab *queryTab) changed() bool { return tab.sqlChanged() || tab.structureChanged() }

func (tab *queryTab) structureChanged() bool {
	return tab.table != nil && tab.table.structure != nil && tab.table.structure.changed()
}

func (tab *queryTab) drafted() bool { return tab.structureChanged() || tab.draftedRows() > 0 }

// closed drops the reply on its way: it is for nobody.
func (tab *queryTab) closed() {
	tab.stop()
	tab.runs++
	tab.editor.cancelScripts()
	tab.leaveSession()
}

func (tab *queryTab) snapshot() savedTab {
	saved := savedTab{
		SQL: tab.editor.text(), SavedID: tab.savedID, Path: tab.editor.path,
		Selection: [2]int{tab.editor.doc().Selection().Start, tab.editor.doc().Selection().End},
		Scroll:    [2]float32{tab.editor.view.Code.ScrollX(), tab.editor.view.Code.ScrollY()},
	}
	saved.Object = tab.workspace.sidebar.openedOn(tab)
	if tab.table != nil {
		saved.State = tab.table.state()
	}
	if tab.source != nil {
		saved.State = tab.source.state()
	}
	saved.Bookmarks = tab.editor.marks.saved()
	if tab.mongo.sql {
		saved.Language = "sql"
	}
	if original := tab.saved; original != saved.SQL {
		saved.Original = &original
	}
	return saved
}

func (w *workspace) reopenQuery(saved savedTab) *queryTab {
	tab := w.newTab(saved.Title, saved.place(), saved.SQL)
	if saved.Original != nil {
		tab.saved = *saved.Original
	}
	tab.editor.doc().SetSelection(textedit.Range{Start: saved.Selection[0], End: saved.Selection[1]})
	tab.editor.view.Code.SetScrollX(saved.Scroll[0])
	tab.editor.view.Code.SetScrollY(saved.Scroll[1])
	tab.savedID, tab.editor.path = saved.SavedID, saved.Path
	tab.editor.marks.restore(saved.Bookmarks, saved.SQL)
	tab.mongo.sql = saved.Language == "sql"
	w.sidebar.remember(tab, saved.Object)
	if saved.Kind == queryKind {
		tab.reopenSource(saved.State)
	}
	return tab
}

// save stores the SQL and then the drafts of the results.
func (tab *queryTab) save(done func(saved bool)) {
	saveDrafts := func(saved bool) {
		if saved {
			tab.saveDrafts(done)
		} else {
			done(false)
		}
	}
	if tab.sqlChanged() {
		tab.workspace.saveTab(tab, saveDrafts)
	} else {
		saveDrafts(true)
	}
}

// sqlChanged reports SQL that was typed and is nowhere else.
func (tab *queryTab) sqlChanged() bool {
	sql := tab.editor.text()
	return sql != tab.saved && strings.TrimSpace(sql) != ""
}

// draftedRows is how many rows of the results have changes that are not in the
// database.
func (tab *queryTab) draftedRows() int { return tab.results.allPending() }

// saveDrafts writes the changes of the results to the database and reports whether all
// of them are there. The tab has to be on screen: a production database asks first, and
// an error is shown with the result.
func (tab *queryTab) saveDrafts(done func(saved bool)) {
	if tab.table != nil && tab.table.structure != nil {
		tab.table.structure.apply(done)
		return
	}
	tab.results.saveAll(done)
}

func (tab *queryTab) discardDrafts() {
	tab.results.discardAll()
	if tab.table != nil && tab.table.structure != nil {
		tab.table.structure.plan = changePlan{}
	}
}

// unsaved reports whether closing the tab loses something.
func (tab *queryTab) unsaved() bool {
	return prefs.ConfirmClose && tab.sqlChanged() || tab.drafted()
}

// pageSize is how many rows the tab reads at first.
func (tab *queryTab) pageSize() int {
	if tab.table != nil || tab.documents != nil || tab.asker != nil {
		return prefs.TablePageSize
	}
	return prefs.PageSize
}

// clearResults takes the results away and reports whether there were any to take. It
// leaves results with drafts alone.
func (tab *queryTab) clearResults() bool {
	if !tab.output || tab.busy || tab.table != nil || tab.draftedRows() > 0 {
		return false
	}
	keeping := tab.results.keeper.on
	tab.output, tab.results = false, resultPane{}
	tab.results.init(tab)
	tab.results.keeper.on = keeping
	return true
}

// execute runs sql and shows its results. What the table says about the rows follows
// them, and makes them editable.
func (tab *queryTab) execute(sql string) { tab.run(tab.at, sql, false) }

// executeApart is execute with a result tab of its own.
func (tab *queryTab) executeApart(at target, sql string) {
	tab.results.apart = true
	tab.run(at, sql, false)
	tab.results.apart = false
}

// run is execute on a database of its own, for running a script again: the same of its
// results is shown then.
func (tab *queryTab) run(at target, sql string, again bool) {
	apart := tab.results.apart
	fresh := !again && tab.results.makeRoom()
	if !fresh && tab.results.holds(func() { tab.run(at, sql, again) }) {
		return
	}
	w := tab.workspace
	tab.runs++
	run := tab.runs
	tab.follow()
	where := tab.begin(at)
	tab.busy, tab.output, tab.hidden = true, true, false
	tab.results.running()
	finish := func(apply func()) func() {
		return func() {
			if tab.runs == run {
				apply()
			}
		}
	}
	size := tab.results.size
	record := &recording{}
	if again && tab.results.timer.on {
		record = nil // a refresh by itself is no news
	}
	w.background.run(func() func() {
		reply, err := w.core.query(at, where, sql, size, record)
		if err == nil && w.resultFile != "" {
			err = os.WriteFile(w.resultFile, reply.Query, 0o600)
		}
		shown := finish(func() {
			if fresh {
				tab.results.startRun()
			}
			if err != nil {
				tab.busy = false
				tab.results.script = sql
				tab.results.fail(err)
				tab.results.keepRun(apart)
				tab.editor.ran(sql, err)
				return
			}
			shown := tab.results.shown
			tab.results.imported = false
			if reply.Database != "" && tab.at == at {
				tab.at.Database, tab.at.Schema = reply.Database, ""
				// A connection of SQL Server is not taken along: as in the web client, it
				// is closed and what is open in it rolled back.
				if tab.inSession(at) && tab.databaseType() != "sqlserver" {
					tab.session.at.Database = reply.Database // the connection went along
				}
			}
			tab.results.show(at, sql, reply)
			if tab.speaksRedis() {
				w.redisRan(at, reply.Statements)
			}
			tab.results.keepRun(apart)
			if again {
				tab.results.showAgain(shown)
			}
			tab.editor.ran(sql, reply.anyFailure())
			tab.editor.stoppedAt(sql, reply.Statements)
			current := tab.results.current()
			if !current.hasRows() {
				tab.busy = false
				return
			}
			w.background.run(func() func() {
				source, err := current.describe(w.core)
				return finish(func() {
					tab.busy = false
					tab.results.describe(source, err)
				})
			})
		})
		return func() {
			w.historyChanged()
			tab.ended(where, reply.aftermath)
			if err == nil {
				w.noteQueried(at.ConnectionID)
			} else {
				w.noteQueryFailed(at.ConnectionID)
			}
			shown()
		}
	})
}
