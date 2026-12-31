package main

import (
	"strings"

	"github.com/vivaui/viva/ui"
)

// diagramEdit is the structure editor over the diagram: of one of its tables, or of a new one.
type diagramEdit struct {
	tab    *queryTab // not one of the window's; nil while it is closed
	making bool
}

// edits reports whether the structure of tables of the diagram's database can be changed.
func (d *schemaDiagram) edits(w *workspace) bool {
	return limitsOf[w.databaseType(d.place.at)] != nil
}

// editTable opens the editor on a table, or on a new one without a name.
func (d *schemaDiagram) editTable(w *workspace, schema, name string) {
	at := d.place.at
	if at.Schema = schema; len(d.place.schemas) == 0 {
		at.Schema = ""
	}
	object := objectRequest{target: at, Name: name, Kind: tableKind}
	tab := w.newTab(trf("Edit: %s", name), at, "")
	tab.showTable(object)
	page := tab.table
	page.changeStructure()
	page.structure.creating = name == ""
	page.structure.applied = func() { d.edited(w, schema, page.object.Name) }
	page.open()
	d.edit = diagramEdit{tab: tab, making: name == ""}
}

// edited shows the diagram with a table that was changed or made.
func (d *schemaDiagram) edited(w *workspace, schema, name string) {
	d.edit.tab = nil
	if len(d.focus) > 0 {
		d.focus = append(d.focus, name) // it may have no relation to the others yet
	}
	d.reveal = [2]string{schema, name}
	d.read(w)
}

func (d *schemaDiagram) declareEditor(w *workspace) {
	tab := d.edit.tab
	if tab == nil {
		return
	}
	structure, page := tab.table.structure, ui.PageBounds()
	title := "Edit Table Structure"
	if d.edit.making {
		title = "Create Table"
	}
	dismissed, closed := dialog{
		title: tr(title), compact: true, stays: true, width: min(1180, page.Width-32), height: min(760, page.Height-32),
	}.declare(func() {
		ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).MarginSides(0, -17, 0, -17).Children(structure.declare)
	}, nil)
	pane := &tab.results
	if dismissed || closed {
		lost := structure.changed()
		if d.edit.making { // which always has something to say
			lost = strings.TrimSpace(tab.table.object.Name) != ""
		}
		if !lost {
			d.edit.tab = nil
		} else {
			pane.dialog = resultDialog{
				open: true, title: "Unsaved changes", action: "Discard", proceed: func() { d.edit.tab = nil },
				message: tr("The changes of this table were not applied and will be lost."),
			}
		}
	}
	pane.dialog.declare()
}
