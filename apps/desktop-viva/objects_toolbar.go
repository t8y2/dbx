package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// objectView names how the browsers show their rows, as objectBrowserViewMode does.
const (
	listView    = "list"
	gridView    = "grid"
	compactView = "compact"
)

var browserViews = []struct {
	view, label string
	icon        gfx.Icon
}{
	{listView, "List view", lucide.List}, {gridView, "Grid view", lucide.LayoutGrid}, {compactView, "Compact grid view", lucide.Grid3x3},
}

// barRoom is how much of a tool bar has to go to its menu.
type barRoom int

const (
	wholeBar      barRoom = iota
	shortBar              // without how the rows are ordered and shown
	narrowToolbar         // also without the kinds and the database
)

// The room of what the tool bar shows besides texts: buttons, gaps and paddings, and the
// least of the search.
const (
	leastSearch   = 192
	schemaWidth   = 144
	narrowBarRest = 2*browserPad + 28 + 8 + leastSearch + 8 + 8 + 28 + 8 + 111 + 24 + 8 + 28
	orderBarRest  = 270 // of what only the whole bar has
)

func (p *objectsPage) room(width float32, kinds []objectKind) barRoom {
	text := func(value string, weight float32) float32 {
		return ui.Canvas().TextWidthStyle(value, gfx.TextStyle{Size: 12, Weight: weight})
	}
	need := narrowBarRest + min(text(p.at.name(), gfx.WeightMedium)+18, 224)
	if p.at.Schema != "" {
		need += schemaWidth + 8 + min(text(p.at.Database, 0)+18, 224) + 8
	}
	if len(kinds) > 1 {
		need += 8 + 6
		for _, kind := range kinds {
			need += text(p.kindLabel(kind), 0) + 16
		}
	}
	switch {
	case width >= need+orderBarRest:
		return wholeBar
	case width >= need:
		return shortBar
	}
	return narrowToolbar
}

// name is what a page on the target is called: its schema, or its database.
func (at target) name() string {
	if at.Schema != "" {
		return at.Schema
	}
	return at.Database
}

// browserToolbar is the bar above the rows of a browser.
func browserToolbar(body func()) ui.Box {
	return ui.Row().FillWidth().Height(40).Shrink(0).PadX(browserPad).PadBottom(1).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(body)
}

func browserChip(text string, muting bool) {
	chip := ui.Row().Height(22).MaxWidth(224).Shrink(0).PadX(8).Radius(6).Border(1, hairline).Items(ui.Center)
	label := ui.Text
	chip.Children(func() {
		name := label(text).FontSize(12).Ellipsis()
		if muting {
			chip.Background(muted.WithAlpha(muted.Alpha * 0.3))
			name.Color(mutedInk)
		} else {
			chip.Background(muted.WithAlpha(muted.Alpha * 0.5))
			name.Color(ink).Weight(gfx.WeightMedium)
		}
	})
}

// browserSearch is the search field of a browser. focus gives it the keyboard.
func browserSearch(field *ui.Field, hint string, focus *bool) {
	box := ui.Row().Basis(0).Grow(1).MinWidth(leastSearch).Height(28).Radius(6).Border(1, fieldLine).PadX(9).Gap(9).Items(ui.Center)
	box.Children(func() {
		ui.Icon(lucide.Search).Size(14, 14).Shrink(0).Color(mutedInk)
		input := ui.TextFieldBase(field, tr(hint), tr(hint), ui.SelectAllOnFocus()).Basis(0).Grow(1).FillHeight().FontSize(14).PlaceholderColor(mutedInk).
			OnKey(func(event gfx.KeyEvent) gfx.EventResult {
				if event.Release || event.Key != gfx.KeyEscape || field.Text() == "" {
					return gfx.EventResult{}
				}
				field.SetText("")
				return gfx.EventResult{Handled: true, Repaint: true}
			})
		if input.State().Focused {
			box.Border(1, ring).Ring(3, ring.WithAlpha(0.5))
		}
		if *focus {
			*focus = false
			input.RequestFocus()
		}
		if field.Text() != "" {
			clearing := ui.ButtonBase(tr("Clear")).Size(16, 16).Shrink(0).MarginRight(-5).Radius(4).Center().Hover(ui.Look{}.Background(muted))
			clearing.Children(func() { ui.Icon(lucide.X).Size(12, 12).Color(mutedInk) })
			if clearing.Clicked() {
				field.SetText("")
				input.RequestFocus()
			}
		}
	})
}

// browserButton is an icon button of a browser's tool bar.
func browserButton(label string, icon gfx.Icon, tint gfx.Color) ui.Box {
	return ui.ButtonBase(tr(label)).Size(28, 28).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(label)).
		Children(func() { ui.Icon(icon).Size(16, 16).Color(tint) })
}

// strip frames buttons of which one is chosen.
func strip(body func()) {
	ui.Row().Height(28).Shrink(0).Pad(2).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Items(ui.Center).Children(body)
}

// stripButton is one of a strip.
func stripButton(label string, chosen bool, body func(tint gfx.Color)) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(24).Shrink(0).Radius(4).Center()
	tint := mutedInk
	if chosen {
		button.Background(paper).Shadow(ui.ShadowSM)
	}
	if chosen || button.State().Hovered {
		tint = ink
	}
	return button.Children(func() { body(tint) })
}

func declareViewStrip(w *workspace) {
	strip(func() {
		for _, choice := range browserViews {
			ui.Key(choice.view)
			button := stripButton(choice.label, prefs.ObjectView == choice.view, func(tint gfx.Color) { ui.Icon(choice.icon).Size(14, 14).Color(tint) })
			if button.Width(24).Tooltip(tr(choice.label)).Clicked() {
				w.keepPreferences(func(p *preferences) { p.ObjectView = choice.view })
			}
		}
	})
}

// declareSortStrip chooses the column the rows are ordered by, and the direction.
func declareSortStrip(headings []browserHeading, open *bool, sorted objectColumn, descending bool, use func(objectColumn)) {
	strip(func() {
		title := ""
		for _, heading := range headings {
			if heading.column == sorted {
				title = heading.title
			}
		}
		choice := stripButton("Sort by", false, func(tint gfx.Color) { ui.Text(tr(title)).FontSize(12).Color(tint).Width(54) }).PadX(6)
		if choice.Clicked() {
			*open = !*open
		}
		ui.Menu(choice, open, func(menu *ui.MenuItems) {
			smallMenu(menu)
			for _, heading := range headings {
				if menu.Item(tr(heading.title)).Chosen(heading.column == sorted).Clicked() {
					ui.After(func() { use(heading.column) })
				}
			}
		})
		label, icon := "Ascending", lucide.ArrowUp
		if descending {
			label, icon = "Descending", lucide.ArrowDown
		}
		if stripButton(label, false, func(tint gfx.Color) { ui.Icon(icon).Size(12, 12).Color(tint) }).Width(24).Tooltip(tr(label)).Clicked() {
			ui.After(func() { use(sorted) })
		}
	})
}

// copyButtons are Copy names with the menu of the other ways beside it.
func copyButtons(label string, open *bool, on bool, copyNames func(), body func(*ui.MenuItems)) {
	ui.Row().Height(28).Shrink(0).Children(func() {
		button := ui.ButtonBase(tr(label)).Height(28).PadX(9).Gap(9).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
		button.Children(func() {
			ui.Icon(lucide.Copy).Size(14, 14).Color(ink)
			ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		})
		if enabled(button, on).Clicked() {
			copyNames()
		}
		more := ui.ButtonBase(tr("Copy options")).Size(24, 28).Center().Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr("Copy options")).Draw(func(d *ui.DrawContext) {
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 1, Height: d.Rect.Height}, hairline.WithAlpha(hairline.Alpha*0.6))
		})
		more.Children(func() { ui.Icon(lucide.ChevronDown).Size(16, 16).Color(ink) })
		if more.Clicked() {
			*open = !*open
		}
		ui.Menu(more, open, func(menu *ui.MenuItems) {
			menu.Align(ui.End)
			menu.RowHeight(28)
			body(menu)
		})
	})
}

func (p *objectsPage) declareToolbar() {
	w := p.workspace
	kinds := p.kinds()
	fits := p.room(p.width, kinds)
	filters := len(kinds) > 2
	if !filters {
		kinds = kinds[1:] // one kind has the number of all
	}
	browserToolbar(func() {
		browserChip(p.at.name(), false)
		if p.at.Schema != "" && fits != narrowToolbar {
			browserChip(p.at.Database, true)
		}
		hint := "Search tables, views, functions, sequences, or procedures..."
		if p.collections() {
			hint = "Search collections..."
		}
		browserSearch(&p.search, hint, &p.searching)
		if fits != narrowToolbar {
			switch {
			case filters:
				strip(func() {
					for _, kind := range kinds {
						ui.Key(string(kind))
						label := p.kindLabel(kind)
						if stripButton(label, p.view.kind == kind, func(tint gfx.Color) { ui.Text(tr(label)).FontSize(12).Color(tint) }).PadX(8).Clicked() {
							p.useKind(kind)
						}
					}
				})
			case len(kinds) == 1:
				ui.Text(p.kindLabel(kinds[0])).FontSize(12).Color(mutedInk).Shrink(0)
			}
		}
		if p.at.Schema != "" {
			p.declareSchemas()
		}
		if fits == wholeBar {
			declareSortStrip(p.headings(), &p.sortOpen, p.view.sort, p.view.descending, p.useSort)
			declareViewStrip(w)
			if prefs.ObjectView == listView {
				p.declareColumnsButton(browserButton("Configure columns", lucide.Settings2, mutedInk))
			}
			if !p.collections() {
				icon, tint := lucide.Square, ink
				if prefs.ObjectChecks {
					icon, tint = lucide.SquareCheckBig, primaryInk
				}
				if browserButton("Toggle multi-select", icon, tint).Clicked() {
					p.toggleChecks()
				}
				if browserButton(p.panelLabel(), lucide.PanelRight, ink).Clicked() {
					ui.After(p.togglePanel)
				}
			}
		}
		refresh := browserButton(trf("Refresh (%s)", "F5"), lucide.RefreshCw, ink)
		if p.loading {
			refresh.Opacity(0.5)
		}
		if refresh.Clicked() {
			p.refresh()
		}
		p.declareCopyButtons()
		if fits != wholeBar {
			p.declareOverflow(fits, kinds, filters)
		}
	}).Draw(func(d *ui.DrawContext) {
		if p.width != d.Rect.Width {
			p.width = d.Rect.Width
			d.Canvas.RequestFrame()
		}
	})
}

func (p *objectsPage) declareSchemas() {
	button := ui.ButtonBase(p.at.Schema).Size(schemaWidth, 28).Shrink(0).PadX(8).Gap(6).Radius(6).Border(1, fieldLine).Background(paper).Items(ui.Center).Justify(ui.Start).
		Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	button.Children(func() {
		ui.Icon(lucide.FolderClosed).Size(14, 14).Shrink(0).Color(amber500)
		ui.Text(p.at.Schema).FontSize(12).Color(ink).Ellipsis().Basis(0).Grow(1)
		ui.Icon(lucide.ChevronDown).Size(16, 16).Shrink(0).Color(mutedInk.WithAlpha(0.5))
	})
	if button.Clicked() {
		p.schemaOpen, p.schemaSearch = !p.schemaOpen, ""
	}
	ui.Popover(button, &p.schemaOpen, ui.PopoverSpec{Align: ui.Start, Width: 224, Padding: 4}, func() {
		ui.TextField(&p.schemaSearch, tr("Search schema..."), tr("Search schema...")).Icon(lucide.Search).AutoFocus()
		wanted := strings.ToLower(strings.TrimSpace(p.schemaSearch))
		found := false
		ui.Scroll().MaxHeight(280).FillWidth().MarginTop(4).Children(func() {
			for _, schema := range p.schemas {
				if !strings.Contains(strings.ToLower(schema), wanted) {
					continue
				}
				found = true
				ui.Key(schema)
				row := ui.ButtonBase(schema).FillWidth().Height(28).Shrink(0).PadX(8).Gap(8).Radius(4).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(accent)).Focus(ui.Look{}.Background(accent))
				row.Children(func() {
					ui.Icon(lucide.FolderClosed).Size(14, 14).Color(amber500)
					ui.Text(schema).FontSize(12).Color(ink).Ellipsis().Basis(0).Grow(1)
					if schema == p.at.Schema {
						ui.Icon(lucide.Check).Size(14, 14).Color(ink)
					}
				})
				if row.Clicked() {
					p.schemaOpen = false
					ui.After(func() { p.useSchema(schema) })
				}
			}
			if !found {
				ui.Text(tr("No results found")).FontSize(12).Color(mutedInk).FillWidth().TextCenter().PadY(12)
			}
		})
	})
}

func (p *objectsPage) toggleChecks() {
	on := !prefs.ObjectChecks
	p.workspace.keepPreferences(func(prefs *preferences) { prefs.ObjectChecks = on })
	if !on {
		p.batch = map[string]bool{}
	}
}

func (p *objectsPage) panelLabel() string {
	if p.panel.open {
		return "Close detail panel"
	}
	return "Open detail panel"
}

// togglePanel opens the panel on the row the user is on, or on the first table.
func (p *objectsPage) togglePanel() {
	if p.panel.open {
		p.panel.close()
		return
	}
	row := p.row(p.selected)
	if row == nil && len(p.shown) > 0 {
		row = p.shown[0]
	}
	if row != nil {
		p.selected = row.id
		p.panel.show(row)
	}
}

// declareOverflow is the menu with what the bar has no room for.
func (p *objectsPage) declareOverflow(fits barRoom, kinds []objectKind, filters bool) {
	w := p.workspace
	more := browserButton("More actions", lucide.Ellipsis, mutedInk)
	if more.Clicked() {
		p.moreOpen = !p.moreOpen
	}
	p.declareColumns(more)
	ui.Menu(more, &p.moreOpen, func(menu *ui.MenuItems) {
		menu.Align(ui.End)
		menu.RowHeight(28)
		menu.WidthRange(224, 0)
		menu.Sub(tr("Sort by"), func(sorts *ui.MenuItems) {
			sorts.RowHeight(28)
			for _, heading := range p.headings() {
				if sorts.Item(tr(heading.title)).Chosen(heading.column == p.view.sort).Clicked() {
					ui.After(func() { p.useSort(heading.column) })
				}
			}
		}).Icon(lucide.ArrowDown)
		label, icon := "Descending", lucide.ArrowUp
		if p.view.descending {
			label, icon = "Ascending", lucide.ArrowDown
		}
		if menu.Item(tr(label)).Icon(icon).Clicked() {
			ui.After(func() { p.useSort(p.view.sort) })
		}
		menu.Separator()
		for _, choice := range browserViews {
			if menu.Item(tr(choice.label)).Icon(choice.icon).Clicked() {
				w.keepPreferences(func(p *preferences) { p.ObjectView = choice.view })
			}
		}
		if prefs.ObjectView == listView && menu.Item(tr("Configure columns")).Icon(lucide.Settings2).Clicked() {
			ui.After(func() { p.columnsOpen = true })
		}
		if !p.collections() {
			if menu.Item(tr("Toggle multi-select")).Icon(lucide.Square).Checked(prefs.ObjectChecks).Clicked() {
				p.toggleChecks()
			}
			if menu.Item(tr(p.panelLabel())).Icon(lucide.PanelRight).Clicked() {
				ui.After(p.togglePanel)
			}
			if menu.Item(tr("Auto-open detail panel")).Checked(prefs.ObjectDetails).Clicked() {
				w.keepPreferences(func(p *preferences) { p.ObjectDetails = !p.ObjectDetails })
			}
		}
		if fits != narrowToolbar || len(kinds) == 0 {
			return
		}
		menu.Separator()
		if !filters {
			menu.Label(p.kindLabel(kinds[0]))
			return
		}
		for _, kind := range kinds {
			if menu.Item(p.kindLabel(kind)).Chosen(p.view.kind == kind).Clicked() {
				ui.After(func() { p.useKind(kind) })
			}
		}
	})
}

func (p *objectsPage) declareCopyButtons() {
	chosen, _ := p.chosen()
	label := "Copy names"
	names := func() { p.copyNames(p.shown) }
	if len(chosen) > 0 {
		label, names = "Copy", func() { p.copyNames(chosen) }
	}
	copyButtons(label, &p.copyOpen, len(chosen) > 0 || len(p.shown) > 0, names, func(menu *ui.MenuItems) {
		if menu.Item(tr("Copy names")).Icon(lucide.Copy).Disabled(len(p.shown) == 0).Clicked() {
			p.copyNames(p.shown)
		}
		if menu.Item(tr("Copy selected names")).Icon(lucide.Copy).Disabled(len(chosen) == 0).Clicked() {
			p.copyNames(chosen)
		}
		if menu.Item(tr("Copy selected as table")).Icon(lucide.Clipboard).Disabled(len(chosen) == 0).Clicked() {
			p.copyTable(chosen)
		}
		if menu.Item(tr("Copy current list as table")).Icon(lucide.Clipboard).Disabled(len(p.shown) == 0).Clicked() {
			p.copyTable(p.shown)
		}
		if menu.Item(tr("Copy all filtered results as table")).Icon(lucide.Clipboard).Disabled(len(p.shown) == 0).Clicked() {
			p.copyTable(p.allFound())
		}
	})
}

// allFound are the rows the search finds, also those in tables that are not expanded.
func (p *objectsPage) allFound() []*objectRow {
	matches := objectMatcher(p.view.query)
	found := slices.DeleteFunc(slices.Clone(p.rows), func(row *objectRow) bool { return !row.is(p.view.kind) || !matches(row) })
	slices.SortStableFunc(found, p.view.compare)
	return found
}

func (p *objectsPage) copyNames(rows []*objectRow) {
	names := make([]string, len(rows))
	for i, row := range rows {
		names[i] = row.label
	}
	p.workspace.copyAs(strings.Join(names, ","), trf("Copied %d names", len(names)))
}

func (p *objectsPage) copyTable(rows []*objectRow) {
	headings := p.headings()
	titles := make([]string, len(headings))
	for i, heading := range headings {
		titles[i] = heading.title
	}
	text := spreadsheetText(titles, len(rows), func(row, column int) string { return rows[row].text(headings[column].column) })
	p.workspace.copyAs(text, trf("Copied %d rows as a table", len(rows)))
}

// copyAs puts text on the clipboard and says what it was.
func (w *workspace) copyAs(text, done string) {
	if err := app.SetClipboardText(text); err != nil {
		w.toaster.Show(trf("Copy failed: %s", err.Error()), "", ui.ToastError)
		return
	}
	w.toast(done)
}

// declareBatchBar is what can be done with the rows that are chosen together.
func (p *objectsPage) declareBatchBar() {
	chosen, hidden := p.chosen()
	if len(chosen) == 0 {
		return
	}
	button := func(label string, icon gfx.Icon, tint gfx.Color) bool {
		button := ui.ButtonBase(tr(label)).Height(28).Shrink(0).PadX(9).Gap(9).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
		button.Children(func() {
			ui.Icon(icon).Size(14, 14).Color(tint)
			ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(tint)
		})
		return button.Clicked()
	}
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(browserPad).PadBottom(1).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.3)).DrawOver(drawLowerEdge).Children(func() {
		tables, what := onlyTables(chosen), "objects"
		if tables {
			what = "tables"
		}
		ui.Text(trf("%d "+what+" selected", len(chosen))).FontSize(12).Color(mutedInk)
		if hidden > 0 {
			ui.Text(trf("· %d selected outside the current list", hidden)).FontSize(12).Color(warning).MarginLeft(-2)
		}
		ui.Spacer()
		changes := !looksOnly(p.workspace.databaseType(p.at))
		if changes && tables && button("Truncate selected", lucide.Scissors, danger) {
			ui.After(func() { p.alterRows(chosen, truncateAction) })
		}
		if changes && tables && button(trf("Empty selected (%d)", len(chosen)), lucide.Eraser, danger) {
			ui.After(func() { p.alterRows(chosen, emptyAction) })
		}
		if changes && droppableRows(chosen) && button("Drop selected", lucide.Trash2, danger) {
			ui.After(func() { p.alterRows(chosen, dropAction) })
		}
		if button("Clear selection", lucide.X, ink) {
			p.batch = map[string]bool{}
		}
	})
}
