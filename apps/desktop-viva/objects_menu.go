package main

import (
	"fmt"
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// openRow is what a double click on a row does: a table opens its rows, and a routine its
// source in a tab of its own.
func (p *objectsPage) openRow(row *objectRow) {
	switch {
	case row.Kind.opensData():
		p.openData(row)
	case row.Kind == procedureKind || row.Kind == functionKind:
		p.workspace.openSource(p.request(row), row.label)
	case row.Kind == eventKind:
		p.event.show(row.Name, false)
	default:
		p.panel.show(row)
	}
}

func (p *objectsPage) openData(row *objectRow) {
	p.workspace.sidebar.openObject(p.at, row.treeObject)
}

func (p *objectsPage) newQuery(row *objectRow) {
	w, request := p.workspace, p.request(row)
	w.background.run(func() func() {
		var sql string
		err := w.core.call("tree.select", request, &sql)
		return func() {
			if err != nil {
				w.reportOperation(err)
				return
			}
			w.openQuery("", p.at, sql)
		}
	})
}

// declareMenu is the context menu of a row. Its entries are those of the web client that
// this client can do.
func (p *objectsPage) declareMenu(element ui.Box, row *objectRow) {
	open := false
	ui.ContextMenu(element, func(menu *ui.MenuItems) {
		open = true
		menu.RowHeight(24)
		menu.FontSize(13)
		item := func(menu *ui.MenuItems, name string, icon gfx.Icon, act func()) {
			if menu.Item(tr(name)).Icon(icon).Clicked() {
				ui.After(act)
			}
		}
		copyName := func(menu *ui.MenuItems) {
			item(menu, "Copy Name", lucide.Copy, func() { p.workspace.copyText(row.label) })
		}
		if row.Kind == collectionKind {
			item(menu, "View Data", lucide.TableProperties, func() { p.openData(row) })
			menu.Separator()
			copyName(menu)
			return
		}
		show := func() { p.selected = row.id; p.panel.show(row) }
		if !row.Kind.opensData() {
			if row.Kind == procedureKind && callsRoutines(p.workspace.databaseType(p.at)) {
				item(menu, "Execute Procedure", lucide.Play, func() { p.workspace.executeRoutine(p.request(row)) })
			}
			if row.Kind == eventKind {
				item(menu, "Edit Object", lucide.Pencil, func() { p.event.show(row.Name, false) })
			}
			if row.Kind.hasSource() {
				item(menu, "View Source", lucide.CodeXml, show)
			}
			if row.Kind == sequenceKind && p.workspace.databaseType(p.at) == "postgres" {
				item(menu, "Sequence properties", lucide.Settings2, func() { p.workspace.openSequence(p.request(row)) })
			}
			if row.Kind == typeObjectKind {
				item(menu, "View details", lucide.Info, show)
			}
			if droppableRows([]*objectRow{row}) {
				menu.Separator()
				if menu.Item(tr("Drop " + dropNames[row.Kind])).Icon(lucide.Trash2).Destructive().Clicked() {
					ui.After(func() { p.alterRows([]*objectRow{row}, dropAction) })
				}
			}
			menu.Separator()
			copyName(menu)
			return
		}
		item(menu, "View Data", lucide.TableProperties, func() { p.openData(row) })
		item(menu, "New Query", lucide.FilePlus2, func() { p.newQuery(row) })
		menu.Separator()
		if hasDefinitions(p.workspace.databaseType(p.at)) {
			menu.Sub(tr("Structure tools"), func(tools *ui.MenuItems) {
				tools.RowHeight(24)
				tools.FontSize(13)
				label := "View DDL"
				if row.Kind != tableKind {
					label = "View Source"
				}
				item(tools, label, lucide.FileCode, show)
			}).Icon(lucide.ListTree)
		}
		w := p.workspace
		w.comparable.ask(w)
		if c := w.connection(p.at.ConnectionID); c != nil && row.Kind == tableKind && w.comparesData(c) {
			menu.Sub(tr("Data tools"), func(tools *ui.MenuItems) {
				tools.RowHeight(24)
				tools.FontSize(13)
				item(tools, tr("Compare Data"), lucide.ArrowRightLeft, func() { w.compareDataFrom(p.at, row.Name) })
			}).Icon(lucide.ArrowRightLeft)
		}
		menu.Sub(tr("Copy"), func(copies *ui.MenuItems) {
			copies.RowHeight(24)
			copies.FontSize(13)
			copyName(copies)
		}).Icon(lucide.Copy)
		menu.Separator()
		item(menu, "Locate in sidebar", lucide.LocateFixed, func() { p.workspace.sidebar.locateObject(p.at, row.treeObject) })
		if looksOnly(p.workspace.databaseType(p.at)) {
			return
		}
		menu.Separator()
		menu.Sub(tr("Dangerous operations"), func(dangers *ui.MenuItems) { p.declareDangers(dangers, row) }).Icon(lucide.TriangleAlert).Destructive()
	})
	if open != (p.menu == row.id) {
		p.menu = ""
		if open {
			p.menu = row.id
		}
		ui.Canvas().RequestFrame()
	}
}

// declareDangers acts on all rows that are chosen when row is one of them.
func (p *objectsPage) declareDangers(menu *ui.MenuItems, row *objectRow) {
	menu.RowHeight(24)
	menu.FontSize(13)
	rows := []*objectRow{row}
	label := func(action string) string { return tr(action + " " + dropNames[row.Kind]) }
	if chosen, _ := p.chosen(); len(chosen) > 1 && p.batch[row.id] && droppableRows(chosen) {
		rows = chosen
		label = func(action string) string { return trf(action+" selected (%d)", len(chosen)) }
	}
	item := func(name string, icon gfx.Icon, action alterAction) {
		if menu.Item(label(name)).Icon(icon).Destructive().Clicked() {
			ui.After(func() { p.alterRows(rows, action) })
		}
	}
	if onlyTables(rows) {
		item("Truncate", lucide.Scissors, truncateAction)
		item("Empty", lucide.Eraser, emptyAction)
	}
	item("Drop", lucide.Trash2, dropAction)
}

func droppableRows(rows []*objectRow) bool {
	return !slices.ContainsFunc(rows, func(row *objectRow) bool { return !row.Kind.hasSource() })
}

// alterRows asks before it drops, empties or truncates rows, and lists what is left.
func (p *objectsPage) alterRows(rows []*objectRow, action alterAction) {
	requests := make([]objectRequest, len(rows))
	for i, row := range rows {
		requests[i] = p.request(row)
	}
	p.workspace.alterObjects(fromObjectBrowser, requests, action, p.refresh)
}

// alterObjects asks before it drops, empties or truncates objects of a database, and calls
// changed when it did that to some of them.
func (w *workspace) alterObjects(source string, rows []objectRequest, action alterAction, changed func()) {
	at := rows[0].target
	question := changeQuestion{at: at, source: source, subject: rows[0].Name}
	isTable := func(row objectRequest) bool { return row.Kind == tableKind }
	single, tables := len(rows) == 1, !slices.ContainsFunc(rows, func(row objectRequest) bool { return !isTable(row) })
	what, done := "objects", map[alterAction]string{dropAction: "Dropped", truncateAction: "Truncated", emptyAction: "Emptied"}[action]
	if tables {
		what = "tables"
	}
	name := map[alterAction]string{dropAction: "Drop", truncateAction: "Truncate", emptyAction: "Empty"}[action]
	if single {
		row := rows[0]
		question.title = tr(name + " " + dropNames[row.Kind])
		question.message = map[alterAction]string{
			dropAction:     trf(`Are you sure you want to drop "%s"?`, row.Name),
			truncateAction: trf(`Are you sure you want to truncate "%s"? This will remove all rows.`, row.Name),
			emptyAction:    trf(`Are you sure you want to delete all data from "%s"?`, row.Name),
		}[action]
		switch {
		case action != dropAction:
		case row.Kind == tableKind:
			question.message = trf(`Are you sure you want to drop "%s"? This will permanently delete the table and all its data.`, row.Name)
		case row.Kind != sequenceKind:
			question.message = trf("Are you sure you want to drop "+lowerFirst(dropNames[row.Kind])+` "%s"?`, row.Name)
		}
		question.action = question.title
	} else {
		question.title = tr(name + " Selected " + map[bool]string{true: "Tables", false: "Objects"}[tables])
		question.message = map[alterAction]string{
			dropAction:     trf("Are you sure you want to drop %d selected "+what+"? This cannot be undone.", len(rows)),
			truncateAction: trf("Are you sure you want to truncate %d selected tables? This will remove all rows.", len(rows)),
			emptyAction:    trf("Are you sure you want to delete all data from %d selected tables?", len(rows)),
		}[action]
		question.action = tr(name + " selected")
	}
	cascade, keepGoing := false, false
	question.options = func() bool {
		changed := false
		if action != emptyAction && slices.ContainsFunc(rows, isTable) && w.sidebar.contents.profiles[at.ConnectionID].Cascades {
			changed = checkOption(&cascade, cascadeWord(action), cascadeHint(action))
		}
		if action == dropAction && tables && !single {
			checkOption(&keepGoing, trIn("contextMenu.batchDropContinueOnError", "Continue on error"), "Keep dropping remaining tables even if one fails (e.g., due to foreign key constraints).")
			w.changes.question.keepGoing = keepGoing
		}
		return changed
	}
	order := make([]objectRequest, len(rows))
	question.write = func() ([]string, error) {
		requests := make([]alterRequest, len(rows))
		for i, row := range rows {
			requests[i] = alterRequest{objectRequest: row, Action: action, Cascade: cascade && row.Kind == tableKind}
		}
		written, err := w.core.alterBatch(requests)
		statements := make([]string, len(written))
		for i, statement := range written {
			statements[i], order[i] = statement.SQL, rows[statement.Index]
		}
		return statements, err
	}
	question.done = func(outcome []error) {
		var failure error
		succeeded := 0
		for i, err := range outcome {
			if err != nil {
				failure = err
				continue
			}
			succeeded++
			if action == dropAction {
				w.forgetObject(order[i].target, treeObject{Name: order[i].Name, Kind: order[i].Kind})
			}
		}
		failed := len(outcome) - succeeded
		switch {
		case failure != nil && keepGoing && succeeded > 0:
			w.toaster.Show(trf("Dropped %d table(s); %d failed: %s", succeeded, failed, failure), "", ui.ToastError)
		case failure != nil:
			w.reportOperation(failure)
		case single:
			w.toast(doneMessage(rows[0], action))
		default:
			w.toast(fmt.Sprintf("%s %d %s", done, succeeded, what))
		}
		if succeeded > 0 {
			changed()
			for i, row := range rows {
				if i == 0 || row.target != rows[i-1].target {
					w.sidebar.schemaChanged(row.target)
				}
				if action != dropAction {
					w.rowsImported(row.target, row.Name) // there are none left to show
				}
			}
		}
	}
	w.changes.ask(w, question)
}

func lowerFirst(name string) string { return string(name[0]+'a'-'A') + name[1:] }

func cascadeHint(action alterAction) string {
	if action == truncateAction {
		return "Also truncate tables that reference this table through foreign keys. Leave off to use PostgreSQL's default RESTRICT behavior."
	}
	return "Also drop dependent objects such as views. Leave off to use PostgreSQL's default RESTRICT behavior."
}

func doneMessage(row objectRequest, action alterAction) string {
	switch {
	case action == emptyAction:
		return trf(`All data deleted from "%s"`, row.Name)
	case action == truncateAction:
		return trf(`Table "%s" truncated`, row.Name)
	case row.Kind == sequenceKind:
		return trf(`"%s" dropped`, row.Name)
	case row.Kind == materializedViewKind:
		return trf(`View "%s" dropped`, row.Name)
	}
	return trf(dropNames[row.Kind]+` "%s" dropped`, row.Name)
}

// forgetObject closes the tabs with the rows of an object that is gone, without asking.
func (w *workspace) forgetObject(at target, object treeObject) {
	w.forgetSource(at, object)
	for _, opened := range slices.Clone(w.sidebar.opened) {
		if opened.at == at && opened.object.Name == object.Name && opened.object.Kind == object.Kind && opened.tab.kind() == dataKind {
			w.removeTab(opened.tab)
		}
	}
}

// cascadeWord is a text of its own, which languages word by what is done.
func cascadeWord(action alterAction) string {
	if action == truncateAction {
		return trIn("contextMenu.truncateTableCascade", "Use CASCADE")
	}
	return trIn("contextMenu.dropTableCascade", "Use CASCADE")
}
