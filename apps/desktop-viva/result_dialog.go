package main

import (
	"strings"

	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// resultDialog is a question about the results that has to be answered first.
type resultDialog struct {
	open    bool
	title   string
	message string
	details string // what it is about, in full
	action  string
	danger  bool
	proceed func()
	refuse  func() // when the user does not agree; may be nil
	text    ui.TextSelectionState
}

func (d *resultDialog) confirmDiscard(proceed func()) {
	*d = resultDialog{
		open: true, title: "Unsaved result changes", action: "Discard and execute", proceed: proceed,
		message: tr("Running this query will discard unsaved changes in the current result. Cancel to submit them first, or discard them and run the query."),
	}
}

// confirmClose asks before results with unsaved changes are taken away.
func (d *resultDialog) confirmClose(proceed func()) {
	*d = resultDialog{
		open: true, title: "Unsaved result changes", action: "Discard", proceed: proceed,
		message: tr("Closing this result will discard its unsaved changes."),
	}
}

func (d *resultDialog) confirmProduction(statements []string, proceed, refuse func()) {
	*d = resultDialog{
		open: true, danger: true, title: "Confirm production write", action: "Execute in production", proceed: proceed, refuse: refuse,
		message: tr("This operation changes a production database and requires explicit confirmation."),
		details: strings.Join(statements, "\n"),
	}
}

// confirmOneByOne asks before what cannot be taken back: points of InfluxDB are deleted one by
// one, and records of Salesforce are written so.
func (d *resultDialog) confirmOneByOne(view *resultGrid, proceed, refuse func()) {
	set := &view.set
	if !set.fixed {
		changes := set.changes()
		*d = resultDialog{
			open: true, danger: true, title: "Apply Changes to Salesforce", action: "Apply to Salesforce", proceed: proceed, refuse: refuse,
			message: trf("%d pending change(s) are sent to Salesforce as one REST call per record. There is no transaction: if a call fails partway, the records already written stay changed.", set.pending()),
			details: strings.Join([]string{
				trf("Object: %s", set.source.Name), trf("%d update(s)", len(changes.Dirty)), trf("%d new record(s)", len(changes.New)), trf("%d delete(s)", len(changes.Deleted)),
			}, "\n"),
		}
		return
	}
	*d = resultDialog{
		open: true, danger: true, title: "Delete InfluxDB Points", action: "Delete Points", proceed: proceed, refuse: refuse,
		message: trf("Permanently delete %d selected point(s) from InfluxDB 1.x? Each predicate uses the exact time and every available tag. Deletes cannot be undone, and an error may occur after earlier points were deleted.", set.pending()),
		details: trf("Measurement: %s", set.source.Name),
	}
}

// confirmDelete asks before rows of the database are marked to be deleted.
func (d *resultDialog) confirmDelete(view *resultGrid, rows []int) {
	message := "This row will be marked for deletion and removed from the database after saving. Continue?"
	if len(rows) > 1 {
		message = trf("These %d rows will be marked for deletion and removed from the database after saving. Continue?", len(rows))
	}
	*d = resultDialog{
		open: true, danger: true, title: "Dangerous Operation", message: tr(message), action: deleteLabel(len(rows)),
		details: view.describeRows(rows),
		proceed: func() { view.set.deleteRows(rows); view.focus = true },
		refuse:  func() { view.focus = true },
	}
}

func (d *resultDialog) confirmLoadAll(rows int, proceed func()) {
	*d = resultDialog{
		open: true, title: "Confirm loading all rows", action: "Load all rows", proceed: proceed,
		message: trf("Loading everything fetches up to %d more rows in one request. Very large results consume significant memory and can take a long time. Continue?", rows),
	}
}

// describeRows writes rows out for a question about them, the first of many.
func (view *resultGrid) describeRows(rows []int) string {
	const most = 20
	lines := []string{trf("Table: %s", view.set.source.Name)}
	for i, row := range rows {
		if i == most {
			lines = append(lines, trf("… %d more", len(rows)-most))
			break
		}
		var fields []string
		for column, name := range view.set.result.Columns {
			v := view.set.valueAt(datagrid.Cell{Row: view.set.place(row), Column: column})
			text := "null"
			if v.kind != nullValue {
				text = quoteJSON(v.text)
			}
			fields = append(fields, quoteJSON(name)+":"+text)
		}
		lines = append(lines, "{"+strings.Join(fields, ",")+"}")
	}
	return strings.Join(lines, "\n")
}

func (d *resultDialog) declare() {
	if !d.open {
		return
	}
	question := dialog{title: tr(d.title), width: 420}
	if d.details != "" {
		question.width = 480
	}
	if d.danger {
		question.icon, question.danger = &lucide.TriangleAlert, true
	}
	cancelID, agreeID := dialogPart(d.title, "cancel"), dialogPart(d.title, "agree")
	// As in the web client, Enter confirms the questions about danger but keeps drafts.
	question.focus = cancelID
	if d.danger {
		question.focus = agreeID
	}
	agreed, cancelled := false, false
	dismissed, closed := question.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Wrap(d.message).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			if d.details != "" {
				ui.Scroll().FillWidth().MaxHeight(160).Radius(4).Background(muted).Children(func() {
					ui.TextSelectionArea(&d.text).FillWidth().Pad(12).Children(func() {
						ui.Wrap(d.details).FontSize(12).Mono().Color(ink).OverflowWrap(ui.OverflowWrapAnywhere)
					})
				})
			}
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		agreed = textButton(tr(d.action), dangerButton, nil).Hit(agreeID, tr(d.action)).Clicked()
	})
	if agreed || cancelled || dismissed || closed {
		d.open = false
	}
	if agreed {
		d.proceed()
	} else if !d.open && d.refuse != nil {
		d.refuse()
	}
}
