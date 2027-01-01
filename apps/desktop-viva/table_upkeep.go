package main

import (
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// tableUpkeep is work on a table that changes none of its rows; see Upkeep in tables.rs.
type tableUpkeep string

const (
	vacuumTable     tableUpkeep = "vacuum"
	analyzeTable    tableUpkeep = "analyze"
	checkTable      tableUpkeep = "check"
	optimizeTable   tableUpkeep = "optimize"
	repairTable     tableUpkeep = "repair"
	reindexTable    tableUpkeep = "reindex"
	setNumbersTable tableUpkeep = "autoIncrement"
)

type upkeepRequest struct {
	objectRequest
	Work    tableUpkeep `json:"work"`
	Full    bool        `json:"full"`
	Analyze bool        `json:"analyze"`
	Value   string      `json:"value"`
}

func (core *coreSession) upkeepStatements(nodes []*treeNode, request upkeepRequest) ([]string, error) {
	statements := make([]string, len(nodes))
	for i, n := range nodes {
		request.objectRequest = n.request()
		if err := core.call("tables.upkeep", request, &statements[i]); err != nil {
			return nil, err
		}
	}
	return statements, nil
}

// upkeepItems are the entries for what the server of a table can do with it.
func (s *sidebar) upkeepItems(menu *ui.MenuItems, n *treeNode, item func(name string, icon gfx.Icon, act func())) {
	w := s.workspace
	has := s.contents.profiles[n.at.ConnectionID].Upkeep
	if slices.Contains(has, setNumbersTable) {
		nodes := s.sameKind(n, isTable)
		if menu.Item(ofSeveral("Set AUTO_INCREMENT", "Set AUTO_INCREMENT (%d)", len(nodes))).Icon(lucide.Gauge).Clicked() {
			ui.After(func() { w.setNextNumber(nodes) })
		}
	}
	for _, work := range []struct {
		is   tableUpkeep
		name string
	}{
		{analyzeTable, "Table maintenance · Analyze table"}, {checkTable, "Table maintenance · Check table"},
		{optimizeTable, "Table maintenance · Optimize table"}, {repairTable, "Table maintenance · Repair table"},
	} {
		if slices.Contains(has, work.is) {
			item(work.name, lucide.Wrench, func() { w.maintain(n, work.is) })
		}
	}
	if slices.Contains(has, reindexTable) {
		item("Table maintenance · Rebuild indexes", lucide.Wrench, func() { w.reindex(n) })
	}
	if slices.Contains(has, vacuumTable) && menu.Item(tr("Run VACUUM")).Icon(lucide.Activity).Destructive().Clicked() {
		ui.After(func() { w.vacuum(n) })
	}
}

// vacuum asks how to vacuum a table.
func (w *workspace) vacuum(n *treeNode) {
	full, analyze := false, false
	question := changeQuestion{
		at: n.at, source: fromSidebar, subject: n.object.Name, title: "Run VACUUM", action: "Run VACUUM",
		message: trf(`Run VACUUM on "%s"?`, n.object.Name),
		warning: tr("Routine maintenance: additional disk I/O may occur, and duration depends on table size."),
		write: func() ([]string, error) {
			return w.core.upkeepStatements([]*treeNode{n}, upkeepRequest{Work: vacuumTable, Full: full, Analyze: analyze})
		},
		done: w.changed(trf(`VACUUM completed for "%s"`, n.object.Name), func() {}),
	}
	question.options = func() bool {
		changed := checkOption(&analyze, "ANALYZE", "Refresh optimizer statistics. This may change subsequent query plans and adds CPU and disk I/O overhead.")
		changed = checkOption(&full, "FULL", "High risk: rewrites the entire table and takes an exclusive lock. Reads and writes may be blocked, and extra disk space may be required.") || changed
		asked := &w.changes.question
		switch {
		case full:
			asked.action, asked.warning = "Run VACUUM FULL", tr("High risk: rewrites the entire table and takes an exclusive lock, which may block reads and writes and require extra disk space.")
		case analyze:
			asked.action, asked.warning = "Run VACUUM", tr("Optimizer statistics will be refreshed, which may change subsequent query plans.")
		default:
			asked.action, asked.warning = question.action, question.warning
		}
		return changed
	}
	w.changes.ask(w, question)
}

// reindex asks before the indexes of a table are built again, which keeps others waiting.
func (w *workspace) reindex(n *treeNode) {
	w.changes.ask(w, changeQuestion{
		at: n.at, source: fromSidebar, subject: n.object.Name, title: "Rebuild indexes", action: "Rebuild indexes",
		message: trf(`Rebuild all indexes of "%s"? The table cannot be written to while this runs.`, n.object.Name),
		write: func() ([]string, error) {
			return w.core.upkeepStatements([]*treeNode{n}, upkeepRequest{Work: reindexTable})
		},
		done: w.changed(trf(`Indexes of "%s" rebuilt`, n.object.Name), func() {}),
	})
}

// maintain runs a statement that reads a table or tidies it up, as the web client does
// without a question, and tells what the server said.
func (w *workspace) maintain(n *treeNode, work tableUpkeep) {
	name := n.object.Name
	w.background.run(func() func() {
		statements, err := w.core.upkeepStatements([]*treeNode{n}, upkeepRequest{Work: work})
		return func() {
			if err != nil {
				w.reportOperation(err)
				return
			}
			said := ""
			w.runChange(changeQuestion{
				at: n.at, source: fromSidebar, subject: name, statements: statements,
				execute: func(i int) (err error) {
					said, err = w.core.maintenance(n.at, statements[i], name)
					return err
				},
				done: func(outcome []error) {
					if outcome[0] != nil {
						w.reportOperation(outcome[0])
						return
					}
					done := strings.ToUpper(string(work)) + ` TABLE "%s": %s`
					if said == "" { // only MySQL says something
						done, said = `"%s": %s`, tr("Done")
					}
					w.toaster.Show(fmt.Sprintf(done, name, said), "", ui.ToastSuccess)
				},
			})
		}
	})
}

// maintenance runs a statement for the upkeep of a table and returns the last thing the
// server said about it. MySQL tells a failure in a row of the result too.
func (core *coreSession) maintenance(at target, sql, subject string) (string, error) {
	var reply struct {
		Statements []struct {
			Error string `json:"error"`
			Query *struct {
				Columns []string `json:"columns"`
				Rows    [][]any  `json:"rows"`
			} `json:"query"`
		} `json:"statements"`
	}
	err := core.call("query.run", struct {
		target
		SQL     string     `json:"sql"`
		History *recording `json:"history"`
	}{at, sql, &recording{subject}}, &reply)
	if err != nil || len(reply.Statements) == 0 {
		return "", err
	}
	run := reply.Statements[0]
	if run.Error != "" {
		return "", errors.New(errorMarker.ReplaceAllString(run.Error, ""))
	}
	if run.Query == nil {
		return "", nil
	}
	return maintenanceReport(run.Query.Columns, run.Query.Rows)
}

// maintenanceReport is the result of ANALYZE TABLE and the like in a line.
func maintenanceReport(columns []string, rows [][]any) (string, error) {
	place := func(name string) int {
		return slices.IndexFunc(columns, func(column string) bool { return strings.EqualFold(column, name) })
	}
	kind, text := place("msg_type"), place("msg_text")
	if kind < 0 || text < 0 || len(rows) == 0 {
		return "", nil
	}
	var failures []string
	for _, row := range rows {
		if strings.EqualFold(fmt.Sprint(row[kind]), "error") {
			failures = append(failures, fmt.Sprint(row[text]))
		}
	}
	if len(failures) > 0 {
		return "", errors.New(strings.Join(failures, "; "))
	}
	return fmt.Sprint(rows[len(rows)-1][text]), nil
}

// setNextNumber asks for the number the next rows of tables begin with.
func (w *workspace) setNextNumber(nodes []*treeNode) {
	value := "1"
	names := objectNames(nodes)
	question := changeQuestion{
		at: nodes[0].at, source: fromSidebar, subject: names, title: "Set MySQL AUTO_INCREMENT", action: "Set AUTO_INCREMENT",
		message: trf(`Set the next AUTO_INCREMENT value requested for "%s"?`, names), keepGoing: true,
		write: func() ([]string, error) {
			return w.core.upkeepStatements(nodes, upkeepRequest{Work: setNumbersTable, Value: strings.TrimSpace(value)})
		},
		warning: tr("For a nonempty table, do not set the counter below the maximum existing auto-increment value plus 1; compatible databases may ignore or reject a lower value."),
	}
	if len(nodes) > 1 {
		question.title = trf("Set MySQL AUTO_INCREMENT (%d Tables)", len(nodes))
		question.message = trf("Set the next AUTO_INCREMENT value requested for %d selected tables?", len(nodes))
	}
	question.options = func() (changed bool) {
		ui.Column().FillWidth().Gap(6).Children(func() {
			formLabel("Requested next value")
			changed = ui.TextField(&value, tr("Requested next value"), "").FillWidth().Height(32).Changed()
		})
		return changed
	}
	question.done = func(outcome []error) {
		failed := slices.IndexFunc(outcome, func(err error) bool { return err != nil })
		switch {
		case failed < 0 && len(nodes) == 1:
			w.toast(trf(`Requested AUTO_INCREMENT %s for table "%s"`, strings.TrimSpace(value), names))
		case failed < 0:
			w.toast(trf("Requested AUTO_INCREMENT %s for %d tables", strings.TrimSpace(value), len(nodes)))
		default:
			w.reportOperation(outcome[failed])
		}
	}
	w.changes.ask(w, question)
}
