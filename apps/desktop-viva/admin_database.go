package main

import (
	"fmt"
	"strings"

	"github.com/vivaui/viva/ui"
)

// systemDatabases are those of MySQL that the web client never empties.
var systemDatabases = []string{"mysql", "sys", "information_schema", "performance_schema", "ndbinfo"}

// changeEachTable asks before it empties or drops all tables of a database. The tables that
// refer to others come first, as MySQL wants it.
func (w *workspace) changeEachTable(at target, drop bool) {
	title, operation := "Empty all table data", "empty"
	message := `This will delete all rows from %d tables in %s on %s.`
	if drop {
		title, operation = "Drop all tables", "drop"
		message = `This will permanently drop %d tables from %s on %s.`
	}
	question := changeQuestion{
		at: at, source: fromSidebar, subject: at.Database, title: title, action: title, keepGoing: true, typed: at.Database,
		message: trf("Loading all tables in %s...", at.Database),
		write: func() ([]string, error) {
			var statements []string
			err := w.core.call("tables.write", map[string]any{"connectionId": at.ConnectionID, "action": "eachTable", "database": at.Database, "operation": operation}, &statements)
			if err == nil && len(statements) == 0 {
				err = fmt.Errorf("No tables were found in this database.")
			}
			return statements, err
		},
		done: func(outcome []error) {
			failures := []string{}
			for _, err := range outcome {
				if err != nil {
					failures = append(failures, said(err.Error()))
				}
			}
			text, kind := trf("Completed: %d; failed: %d", len(outcome)-len(failures), len(failures)), ui.ToastDefault
			if len(failures) > 0 {
				text, kind = text+"\n"+strings.Join(failures[:min(len(failures), 5)], "\n"), ui.ToastError
			}
			w.toaster.Show(text, "", kind)
			w.tablesChanged(at)
		},
	}
	question.counted = func(statements int) string {
		return trf(message, statements, at.Database, w.connection(at.ConnectionID).Name)
	}
	w.changes.ask(w, question)
}

// openDatabaseSource shows the statement that makes a database.
func (w *workspace) openDatabaseSource(at target) {
	w.background.run(func() func() {
		var sql string
		err := w.core.call("tables.write", map[string]any{"connectionId": at.ConnectionID, "action": "databaseDdl", "database": at.Database}, &sql)
		return func() {
			if err != nil {
				w.reportOperation(err)
				return
			}
			w.openQuery(trf("DDL - %s", at.Database), at, sql)
		}
	})
}

// renameMysqlDatabase makes a database with the new name, moves the tables there and drops the
// old one: MySQL has no statement for it. The web client's code does the steps.
func (w *workspace) renameMysqlDatabase(at target, value string, done func(error)) {
	rename := func(run bool) (plan struct {
		SQL      string   `json:"sql"`
		Grantees []string `json:"grantees"`
	}, err error) {
		err = w.core.call("tables.write", map[string]any{"connectionId": at.ConnectionID, "action": "renameDatabase", "database": at.Database, "newName": value, "run": run}, &plan)
		return plan, err
	}
	w.background.run(func() func() {
		plan, err := rename(false)
		return func() {
			if err != nil {
				done(err)
				return
			}
			warning := ""
			if grantees := plan.Grantees; len(grantees) > 0 {
				shown := strings.Join(grantees[:min(5, len(grantees))], ", ")
				if len(grantees) > 5 {
					shown += fmt.Sprintf(" (+%d)", len(grantees)-5)
				}
				warning = trf(`These accounts have database, table or column grants on "%s": %s. MySQL does not move grants to the new name; grant them again after renaming.`, at.Database, shown)
			}
			on := target{ConnectionID: at.ConnectionID}
			w.changes.ask(w, changeQuestion{
				at: on, source: fromSidebar, subject: at.Database, title: "Rename Database", action: "Rename", warning: warning,
				message: trf(`Rename database "%s" to "%s"?`, at.Database, value),
				write:   func() ([]string, error) { return []string{plan.SQL}, nil },
				execute: func(int) error { _, err := rename(true); return err },
				done:    func(outcome []error) { done(outcome[0]) },
			})
		}
	})
}
