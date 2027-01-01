package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// savePreview is the panel under the status bar with the statements a save would run.
type savePreview struct {
	open       bool
	loading    bool
	statements []string
	problem    string
	revision   int // tells the reply for the last drafts from one for older ones
	sql        sqlView
}

// save writes the drafts of the result on screen, in one transaction, and reads its
// page again: the database may have changed more than was sent. When the save fails the
// drafts stay.
func (p *resultPane) save() {
	if result := p.current(); result != nil {
		p.write(result, false, func(saved bool) {
			if saved {
				p.reread(result, nil)
			}
		})
	}
}

// saveAll writes the drafts of every result, for a tab that is closing, and reports
// whether all of them are in the database now. A save that fails shows why in the pane.
func (p *resultPane) saveAll(done func(saved bool)) {
	for i, result := range p.results {
		result.grid.finish()
		if result.grid.set.pending() == 0 {
			continue
		}
		p.shown, p.view = i, tableData
		p.write(result, false, func(saved bool) {
			if !saved {
				done(false)
				return
			}
			p.reread(result, func() { p.saveAll(done) })
		})
		return
	}
	if run := p.drafted(); run != nil {
		p.bring(run)
		p.saveAll(done)
		return
	}
	done(true)
}

// reread shows the rows after a save, and drops the drafts even when it cannot: they are
// in the database.
func (p *resultPane) reread(result *statementResult, then func()) {
	done := func() {
		result.grid.set.discard()
		if then != nil {
			then()
		}
	}
	if table := p.tab.table; table == nil || !table.rereadSaved(result, done) {
		p.readAgain(result, done)
	}
}

// write saves the drafts of a result, once the user has agreed to change a production
// database, and calls done.
func (p *resultPane) write(result *statementResult, confirmed bool, done func(saved bool)) {
	if p.loading || p.saving {
		done(false)
		return
	}
	result.grid.finish()
	set := &result.grid.set
	if set.pending() == 0 {
		return
	}
	if w := p.tab.workspace; !confirmed && w.readOnlyNow(result.at.ConnectionID) {
		w.askToUnlock(result.at.ConnectionID, "Data editor", func(allowed bool) {
			if allowed {
				p.write(result, false, done)
			} else {
				done(false)
			}
		})
		return
	}
	if result.grid.writesOneByOne() && !set.agreed {
		p.dialog.confirmOneByOne(&result.grid, func() {
			set.agreed = true
			p.write(result, confirmed, func(saved bool) { set.agreed = false; done(saved) })
		}, func() { done(false) })
		return
	}
	save := p.saver(result, confirmed)
	p.problem.message = ""
	p.saving, set.saving = true, true
	p.load(func() func() {
		reply, err := save()
		return func() {
			p.tab.workspace.historyChanged()
			p.saving, set.saving = false, false
			switch {
			case err != nil:
				result.grid.unsaved = true
				if result.grid.writesOneByOne() { // some can be written
					p.reread(result, func() { p.report("Failed to Save Changes", err) })
				} else {
					p.report("Failed to Save Changes", err)
				}
				done(false)
			case reply.NeedsConfirmation:
				p.dialog.confirmProduction(reply.Statements, func() { p.write(result, true, done) }, func() { done(false) })
			default:
				done(true)
			}
		}
	})
}

// writesOneByOne reports whether the server has no transactions, so that the user is asked
// before changes that cannot be taken back.
func (view *resultGrid) writesOneByOne() bool {
	return view.set.fixed || view.databaseType == "salesforce"
}

// oneByOneTypes are those whose changes are not written together, as the capabilities
// of the web client have it.
var oneByOneTypes = []string{
	"argo", "clickhouse", "cnosdb", "databend", "duckdb", "hive", "impala", "influxdb", "jdbc", "kyuubi",
	"manticoresearch", "salesforce", "spark", "tdengine", "trino", "victoriametrics",
}

// saveWords are what the buttons that write and drop the drafts say, as
// dataGridSaveActionMode of the web client. It also reports whether the changes are
// written in a transaction.
func (view *resultGrid) saveWords() (save, discard string, transaction bool) {
	if slices.Contains(oneByOneTypes, view.databaseType) {
		return "Save", "Discard", false
	}
	return "Commit", "Rollback", true
}

// filtersRows reports whether the rows can be narrowed down to those with drafts. The
// web client offers that where the drafts are written in a transaction.
func (view *resultGrid) filtersRows() bool {
	_, _, transaction := view.saveWords()
	return view.set.editable && transaction
}

// saver is what writes the drafts of a result to the database. It runs in the background.
func (p *resultPane) saver(result *statementResult, confirmed bool) func() (saveReply, error) {
	core := p.tab.workspace.core
	if change, ok := p.documentChanges(result); ok {
		change.Confirmed = confirmed
		method := p.documentMethod("save")
		return func() (reply saveReply, err error) {
			err = core.call(method, change, &reply)
			return reply, err
		}
	}
	tab := p.tab
	request := saveRequest{target: result.at, place: tab.placeAt(result.at), Changes: result.grid.set.changes(), Confirmed: confirmed}
	return func() (saveReply, error) {
		reply, err := core.save(request)
		tab.workspace.background.post(func() { tab.ended(request.place, reply.aftermath) })
		return reply, err
	}
}

// previewer is what tells the statements that a save would run.
func (p *resultPane) previewer(result *statementResult) func() (saveReply, error) {
	core := p.tab.workspace.core
	if change, ok := p.documentChanges(result); ok {
		method := p.documentMethod("plan")
		return func() (reply saveReply, err error) {
			err = core.call(method, change, &reply)
			return reply, err
		}
	}
	request := saveRequest{target: result.at, Changes: result.grid.set.changes()}
	return func() (saveReply, error) { return core.previewSave(request) }
}

// rollback drops the drafts and reads the rows again.
func (p *resultPane) rollback() {
	if result := p.current(); result != nil && !p.loading {
		result.grid.finish()
		result.grid.set.discard()
		p.readAgain(result, nil)
	}
}

func (p *resultPane) togglePreview() {
	p.current().grid.finish()
	p.preview.open = !p.preview.open
	p.refreshPreview()
}

// refreshPreview asks for the statements of the drafts as they are now.
func (p *resultPane) refreshPreview() {
	preview, result := &p.preview, p.current()
	preview.revision++
	preview.statements, preview.problem, preview.loading = nil, "", false
	if !preview.open || result == nil || result.grid.set.pending() == 0 {
		return
	}
	write := p.previewer(result)
	revision := preview.revision
	preview.loading = true
	p.tab.workspace.background.run(func() func() {
		reply, err := write()
		return func() {
			if p.preview.revision != revision {
				return
			}
			if p.preview.loading = false; err != nil {
				p.preview.problem = err.Error()
			}
			p.preview.statements = reply.Statements
		}
	})
}

func (p *resultPane) declarePreview() {
	preview := &p.preview
	if !preview.open {
		return
	}
	set := &p.current().grid.set
	if version := set.version; version != p.previewed {
		p.previewed = version
		p.refreshPreview()
	}
	ui.Column().FillWidth().Height(192).Shrink(0).Background(paper).Children(func() {
		sql := strings.Join(preview.statements, "\n")
		ui.Row().FillWidth().Height(28).Shrink(0).PadX(8).Gap(4).Items(ui.Center).Background(barFill).Children(func() {
			ui.Text(tr("SQL")).FontSize(12).Color(mutedInk)
			ui.Spacer()
			page := ui.CurrentPage()
			if iconButton("Copy", lucide.Copy).Disabled(sql == "").Clicked() {
				_ = page.WriteClipboardText(sql)
				p.say(tr("Copied"))
			}
			if iconButton("Close SQL Preview", ChevronDown).Clicked() {
				preview.open = false
			}
		})
		rule()
		switch {
		case preview.problem != "":
			ui.Paragraph(preview.problem, 0).FontSize(12).Color(danger).Pad(12)
		case sql == "":
			if !preview.loading {
				ui.Column().FillWidth().Grow(1).Items(ui.Center).Justify(ui.Center).Children(func() {
					ui.Text(tr("No pending SQL changes to preview")).FontSize(12).Color(mutedInk)
				})
			}
		default:
			preview.sql.declare("SQL", sql, languageOf(sql, p.current().grid.databaseType)).FillWidth().Basis(0).Grow(1)
		}
	})
}
