package main

import "github.com/vivaui/viva/ui"

// The DDL button of a result opens the table's drawer beside the rows, as the table info of
// DataGrid.vue does. The drawer is the one of a table tab, on a page that has no rows of its
// own.

// tableBeside is the page of the drawer for the table that a result reads, or nil. The
// drawer stays open, on the same part, when another table's result comes to the front.
func (p *resultPane) tableBeside(current *statementResult) *tablePage {
	if current == nil || p.tab.kind() != queryKind || current.grid.set.source == nil {
		return nil
	}
	source, at := current.grid.set.source, current.at
	at.Database, at.Schema = firstText(source.Database, at.Database), source.Schema
	object := objectRequest{target: at, Name: source.Name, Kind: tableKind}
	if p.beside == nil || p.beside.object != object {
		page := &tablePage{tab: p.tab, object: object}
		if was := p.beside; was != nil {
			page.drawer.open, page.drawer.tab, page.drawer.choices = was.drawer.open, was.drawer.tab, was.drawer.choices
		}
		p.beside = page
	}
	if p.beside.info == nil || p.beside.info.Table != source {
		p.beside.info = &tableInfo{resultSource: resultSource{Table: source}}
	}
	return p.beside
}

// declareResult shows what a run gave, with the drawer beside it when it is open.
func (p *resultPane) declareResult() {
	if page := p.tableBeside(p.current()); page != nil && page.drawer.open && p.showsGrid(p.current()) {
		page.declareBeside(p.declareView)
		return
	}
	ui.Column().FillWidth().Basis(0).Grow(1).Children(p.declareView)
}

// toggleDDL opens the drawer on the DDL, and closes it when that is what it shows.
func (p *resultPane) toggleDDL(current *statementResult) {
	page := p.tableBeside(current)
	if page == nil {
		return
	}
	drawer := &page.drawer
	if drawer.open && drawer.tab == ddlTab {
		drawer.open = false
		return
	}
	drawer.open, drawer.tab = true, ddlTab
}
