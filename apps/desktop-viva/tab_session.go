package main

import (
	"fmt"
	"slices"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// tabSession is what a query tab has on its server: a connection of its own, which keeps
// temporary tables and settings from one run to the next, and the transaction on it.
type tabSession struct {
	at          target // where the connection is
	connections int    // how many it has had, which names the next one
	// manual is set when the user ends transactions; otherwise each statement is one.
	manual      bool
	transaction transaction
	open        bool   // a transaction that the SQL began is open; MySQL tells
	notice      string // what happened to a transaction without the user
	execution   string // the run that can be stopped
	runs        int
	stopping    bool
	since       time.Time
}

// transaction is one that the user ends. It has no ID before its first statement.
type transaction struct {
	ID      string `json:"id,omitempty"`
	Dirty   bool   `json:"dirty"` // there is something to commit
	Process int    `json:"process,omitempty"`
}

// place is where a statement runs, besides its database.
type place struct {
	Client      string       `json:"client,omitempty"`
	Execution   string       `json:"execution,omitempty"` // names it for query.cancel
	Transaction *transaction `json:"transaction,omitempty"`
	KeepOpen    bool         `json:"keepOpen,omitempty"`
	GoOn        bool         `json:"goOn,omitempty"` // after a statement that fails
}

// aftermath is what a run tells about the transactions of its tab.
type aftermath struct {
	Transaction       *transaction `json:"transaction"`
	Expired           bool         `json:"expired"`
	Open              *bool        `json:"open"`
	RolledBack        bool         `json:"rolledBack"`
	SessionRolledBack bool         `json:"sessionRolledBack"`
}

// transactional are the databases with transactions that the user can end
// (TRANSACTION_SUPPORTED_TYPES in databaseFeatureSupport.ts).
var transactional = []string{"postgres", "gaussdb", "opengauss", "mysql", "oracle", "jdbc", "oceanbase-oracle", "dameng", "sqlserver", "kingbase", "highgo"}

const (
	idleRolledBack        = "Transaction auto-rolled back after being idle. Uncommitted changes were discarded."
	explicitRolledBack    = `An explicit transaction left open by this tab was rolled back automatically; turn on "Keep explicit auto-commit transactions" to keep it across executions`
	implicitRolledBack    = "This connection runs with auto-commit off (SET autocommit = 0), so its implicit transaction was rolled back after the execution; DBX reports that once per connection"
	keepTransactionsAbout = "After a BEGIN / START TRANSACTION in an auto-commit tab, keep the transaction open until you run COMMIT or ROLLBACK. When this is off, each execution rolls back the explicit transaction it left open, which stops a leftover transaction from pinning the tab's read view."
	ownConnection         = "Manual transactions use a separate connection. Temporary tables and SET options from auto-commit mode are not inherited."
)

// inSession reports whether what is at a target runs in the session of the tab.
func (tab *queryTab) inSession(at target) bool {
	s := tab.session.at
	return tab.table == nil && tab.documents == nil && tab.asker == nil && at.ConnectionID == s.ConnectionID && at.Database == s.Database
}

// follow leaves the session behind when the tab went to another database.
func (tab *queryTab) follow() {
	s := &tab.session
	moved := s.at.ConnectionID != tab.at.ConnectionID
	if !moved && s.at.Database == tab.at.Database && (s.at.Schema == tab.at.Schema || s.transaction.ID == "") {
		return
	}
	// A MySQL connection that commits by itself goes along to another database with its
	// variables, temporary tables and a transaction that the SQL left open, as it does after
	// USE. One that the user ends stays behind.
	if !moved && !s.manual && tab.databaseType() == "mysql" {
		s.at = tab.at
		return
	}
	tab.leaveSession()
	s.at = tab.at
	if moved {
		s.manual = prefs.TransactionMode == manualTransactions && slices.Contains(transactional, tab.databaseType())
	}
}

// leaveSession closes the connection of the tab. An open transaction is rolled back.
func (tab *queryTab) leaveSession() {
	s, core, at, client := &tab.session, tab.workspace.core, tab.session.at, tab.client()
	id, used := s.transaction.ID, s.runs > 0
	*s = tabSession{at: at, manual: s.manual, connections: s.connections + 1}
	if id == "" && !used {
		return
	}
	tab.workspace.background.run(func() func() {
		if id != "" {
			_ = core.endTransaction(id, false) // the server does it too when the connection closes
		}
		_ = core.call("query.leave", struct {
			target
			Client string `json:"client"`
		}{at, client}, new(bool))
		return func() {}
	})
}

func (tab *queryTab) client() string {
	return fmt.Sprintf("viva-tab-%d-%d", tab.id, tab.session.connections)
}

// placeAt is where a statement of the tab at a target runs.
func (tab *queryTab) placeAt(at target) place {
	s := &tab.session
	if !tab.inSession(at) {
		return place{}
	}
	s.runs++
	p := place{Client: tab.client(), KeepOpen: prefs.KeepTransactions, GoOn: prefs.ContinueOnError}
	if s.manual {
		current := s.transaction
		p.Transaction = &current
	}
	return p
}

// begin is placeAt for a run that the user can stop.
func (tab *queryTab) begin(at target) place {
	p, s := tab.placeAt(at), &tab.session
	s.stopping, s.since = false, time.Now()
	p.Execution = fmt.Sprintf("%s-%d-%d", tab.client(), tab.runs, s.runs)
	s.execution = p.Execution
	return p
}

// ended takes in what a run that began at p did, also when nobody waits for its result.
func (tab *queryTab) ended(p place, after aftermath) {
	s := &tab.session
	if p.Execution == s.execution {
		s.execution, s.stopping = "", false
	}
	if p.Client != tab.client() {
		if t := after.Transaction; t != nil && t.ID != "" && p.Transaction.ID == "" {
			tab.rollBack(t.ID) // it began after the tab went away
		}
		return
	}
	if after.Transaction != nil && s.manual {
		s.transaction = *after.Transaction
	}
	if after.Open != nil {
		s.open = *after.Open
	}
	switch {
	case after.Expired:
		s.notice = idleRolledBack
	case after.RolledBack:
		s.notice = explicitRolledBack
	case after.SessionRolledBack && s.notice != implicitRolledBack:
		s.notice = implicitRolledBack
	}
}

func (core *coreSession) endTransaction(id string, commit bool) error {
	return core.call("transaction.end", map[string]any{"id": id, "commit": commit}, new(any))
}

func (tab *queryTab) rollBack(id string) {
	w := tab.workspace
	w.background.run(func() func() {
		err := w.core.endTransaction(id, false)
		return func() { w.report(err) }
	})
}

// endTransaction commits what the tab did or takes it back.
func (tab *queryTab) endTransaction(commit bool) {
	s, w := &tab.session, tab.workspace
	id := s.transaction.ID
	switch {
	case tab.busy:
		return
	case id == "" && s.open:
		if commit {
			tab.execute("COMMIT")
		} else {
			tab.execute("ROLLBACK")
		}
		return
	case id == "":
		return
	}
	tab.runs++
	run := tab.runs
	tab.busy = true
	w.background.run(func() func() {
		err := w.core.endTransaction(id, commit)
		return func() {
			if s.transaction.ID == id {
				s.transaction = transaction{} // also when it failed: the core let go of it
			}
			if tab.runs == run {
				tab.busy = false
			}
			w.report(err)
		}
	})
}

// setManual goes over to transactions that the user ends, or back. What is not committed
// then is rolled back, as in the web client.
func (tab *queryTab) setManual(manual bool) {
	s := &tab.session
	s.manual = manual
	if id := s.transaction.ID; id != "" {
		s.transaction = transaction{}
		tab.rollBack(id)
	}
	if s.manual && tab.databaseType() == "sqlserver" {
		s.notice = ownConnection
	}
}

// stop interrupts the run. Its reply tells how it ended, but what cannot be interrupted is
// given up at once.
func (tab *queryTab) stop() {
	if page, ok := tab.asker.(*vectorPage); ok {
		page.cancel()
		return
	}
	s, w := &tab.session, tab.workspace
	if !tab.busy || s.execution == "" || s.stopping {
		return
	}
	s.stopping = true
	execution, run := s.execution, tab.runs
	w.background.run(func() func() {
		var found bool
		err := w.core.call("query.cancel", map[string]string{"execution": execution}, &found)
		return func() {
			w.report(err)
			if found || tab.runs != run || !tab.busy {
				return
			}
			tab.runs++
			tab.busy = false
			s.execution, s.stopping = "", false
			if tab.results.loading = false; tab.results.current() == nil {
				tab.results.fail(errCanceled)
			}
		}
	})
}

// vectors reports whether the tab is the result area of a page of vectors.
func (tab *queryTab) vectors() bool {
	_, ok := tab.asker.(*vectorPage)
	return ok
}

// stoppable reports whether there is a run to stop.
func (tab *queryTab) stoppable() bool { return tab.busy && tab.session.execution != "" }

// declareTransaction is how the transactions of the tab end, and the buttons that end one.
func (e *sqlEditor) declareTransaction() {
	tab, s := e.tab, &e.tab.session
	if !slices.Contains(transactional, tab.databaseType()) {
		return
	}
	ui.Row().Width(1).Height(16).MarginLeft(4).MarginRight(4).Shrink(0).Background(hairline)
	letter, label := "A", "Auto Commit"
	look := faded(transactionInk, 0.7)
	if s.manual {
		letter, label, look = "M", "Manual Transaction", transactionInk
	}
	tip := tr(label)
	if s.open && !s.manual {
		tip = tr(keepTransactionsAbout)
	}
	manual := s.manual
	button := ui.ToggleBase(&manual, tr(label)).Size(32, 24).Shrink(0).Radius(8).Center().Gap(1).Tooltip(tip).Disabled(tab.busy)
	if s.manual {
		button = button.Background(transactionTint)
	} else {
		button = button.Hover(ui.Look{}.Background(faded(transactionInk, 0.1)))
	}
	look = faint(look, !tab.busy)
	button.Children(func() {
		ui.Text("Tx:").FontSize(11).Bold().Color(look)
		ui.Row().Size(12, 12).Radius(3).Border(1, look).Center().Children(func() {
			ui.Text(letter).FontSize(8).Weight(gfx.WeightBold).Color(look)
		})
		if e.tab.uncommitted() {
			ui.Slot().Size(6, 6).MarginLeft(1).Radius(3).Background(look)
		}
	})
	if button.Changed() {
		tab.setManual(manual)
	}
	if !tab.uncommitted() {
		return
	}
	if (toolButton{icon: &lucide.Check, label: "Commit", tip: tr("Commit"), color: runInk, disabled: tab.busy}).clicked() {
		tab.endTransaction(true)
	}
	if (toolButton{icon: &lucide.RotateCcw, label: "Rollback", tip: tr("Rollback"), color: danger, disabled: tab.busy}).clicked() {
		tab.endTransaction(false)
	}
}

// uncommitted reports whether there may be something to commit.
func (tab *queryTab) uncommitted() bool {
	s := &tab.session
	return s.transaction.ID != "" && s.transaction.Dirty || s.open && !s.manual
}

// declareNotice tells under the bar what happened to a transaction without the user.
func (s *tabSession) declareNotice() {
	if s.notice == "" {
		return
	}
	closed := false
	ui.Row().FillWidth().PadX(12).PadY(4).Gap(8).Shrink(0).Items(ui.Center).Background(faded(amberTint, 0.1)).Children(func() {
		ui.Icon(lucide.TriangleAlert).Size(14, 14).Shrink(0).Color(amberStrong)
		ui.Wrap(tr(s.notice)).FontSize(12).LineHeight(16).Color(amberStrong).Basis(0).Grow(1)
		closed = toolButton{icon: &lucide.X, label: "Close", tip: tr("Close"), color: amberStrong}.sized(20, 12)
	})
	ui.Row().FillWidth().Height(1).Shrink(0).Background(faded(amberTint, 0.2))
	if closed {
		s.notice = ""
	}
}

// elapsed is how long the run has taken. It has the window painted again for the next tenth.
func (s *tabSession) elapsed() string {
	ui.Canvas().RequestFrameIn(100 * time.Millisecond)
	return fmt.Sprintf("%.1fs", time.Since(s.since).Seconds())
}

// declareStop is the button that stops the run.
func (tab *queryTab) declareStop(height float32) {
	s := &tab.session
	label := "Stop query"
	if s.stopping {
		label = "Stopping..."
	}
	button := ui.ButtonBase(tr(label)).Height(height).PadX(8).Gap(4).Radius(6).Items(ui.Center).Border(1, faded(danger, 0.22)).
		Background(faded(danger, 0.08)).Hover(ui.Look{}.Background(faded(danger, 0.14))).Disabled(s.stopping)
	button.Children(func() {
		if s.stopping {
			ui.Spinner().Size(12, 12).Color(danger)
		} else {
			ui.Icon(filledSquare).Size(12, 12).Color(danger)
		}
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(danger)
	})
	if button.Clicked() {
		tab.stop()
	}
}

// declareRunning stands in place of a result that is on its way.
func (tab *queryTab) declareRunning() {
	ui.Column().Fill().Gap(12).Items(ui.Center).Justify(ui.Center).Children(func() {
		label := tr("Loading...")
		if tab.session.stopping {
			label = tr("Stopping...")
		}
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			ui.Spinner().Size(20, 20).Color(mutedInk)
			ui.Text(label).FontSize(14).Color(mutedInk)
			if tab.stoppable() {
				ui.Text("· " + tab.session.elapsed()).FontSize(14).Color(faded(mutedInk, 0.8))
			}
		})
		if tab.stoppable() {
			tab.declareStop(28)
		}
	})
}

// declareBusy lies over a result that is read again or about to be replaced.
func (tab *queryTab) declareBusy() {
	ui.Row().Fill().Items(ui.Center).Justify(ui.Center).Background(faded(paper, 0.5)).Children(func() {
		ui.Row().PadX(12).PadY(6).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).Background(paper).Children(func() {
			ui.Spinner().Size(14, 14).Color(mutedInk)
			ui.Text(tab.session.elapsed()).FontSize(12).Color(mutedInk)
			if !tab.vectors() { // whose request the web client only stops before there are rows
				tab.declareStop(24)
			}
		})
	})
}

var filledSquare = func() gfx.Icon { icon := lucide.Square; icon.Stroke = 0; return icon }()
