package main

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// pageControls are the open lists and the fields of the status bar.
type pageControls struct {
	number   ui.Field
	numbered int // the page the field shows
	size     ui.Field
	sizes    bool
	metrics  bool
	// row is the one whose page of a loaded view is shown, with the scroll position and
	// the selected row it was taken from.
	row, selected int
	scrolled      float32
}

// declareStatus is the bar under the grid.
func (p *resultPane) declareStatus(r *statementResult) {
	rule()
	// What does not fit beside each other is below each other.
	controls := func() {
		p.declareStatistics(r)
		// The grid of the web client has a pager over vectors too, which has one page.
		if r.CountSQL != "" || p.tab.vectors() {
			p.declarePager(r)
		}
		if r.hasRows() {
			p.declareExports(r)
		}
	}
	bar := func() ui.Box {
		return ui.Row().FillWidth().Height(32).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(barFill)
	}
	facts := bar()
	if p.tight {
		facts.Height(24)
	}
	facts.Children(func() {
		quiet := func(text string) { ui.Text(tr(text)).FontSize(12).Color(mutedInk) }
		if r.hasRows() {
			ui.Row().Shrink(0).Gap(3).Items(ui.Center).Children(func() {
				word := "Total"
				if r.result.Truncated {
					word = "Loaded"
				}
				quiet(trf(word+" %d rows", len(r.result.Rows)))
				p.declareTotal(r)
			})
			quiet(trf("%d columns", len(r.result.Columns)))
		} else {
			quiet(trf("%d rows affected", r.result.AffectedRows))
		}
		if r.result.Truncated {
			ui.Text(tr("(truncated)")).FontSize(12).Color(warning)
		}
		quiet(duration(r.result.ExecutionMS))
		if pending := r.grid.set.pending(); pending > 0 {
			ui.Text(trf("%d pending", pending)).FontSize(12).Color(ink)
		}
		sql := strings.Join(strings.Fields(r.ExecutedSQL), " ")
		prefix := ""
		if r.CountSQL != "" && p.tab.table == nil && r.Cells == nil && p.tab.documents == nil {
			prefix = "Current page SQL: "
		}
		page := ui.CurrentPage()
		copied := false
		ui.Row().Basis(0).Grow(1).MinWidth(0).Gap(4).Items(ui.Center).Children(func() {
			shown := ui.ButtonBase(tr("Copy SQL")).Shrink(1).MinWidth(0).Tooltip(r.ExecutedSQL).Children(func() {
				ui.Text(tr(prefix) + sql).FontSize(12).Color(mutedInk).Ellipsis().Shrink(1).MinWidth(0)
			})
			copied = shown.Clicked()
			if p.tab.table != nil {
				button := ui.ButtonBase(tr("Copy")).Size(24, 24).Shrink(0).Radius(6).Center().
					Tooltip(tr("Copy SQL")).Hover(ui.Look{}.Background(accent)).
					Children(func() { ui.Icon(lucide.Copy).Size(12, 12).Color(mutedInk) })
				copied = button.Clicked() || copied
			}
		})
		if copied {
			_ = page.WriteClipboardText(r.ExecutedSQL)
			p.say(tr("Copied"))
		}
		if !p.tight {
			controls()
		}
	})
	if p.tight {
		bar().Height(26).PadBottom(4).Justify(ui.End).Children(controls)
	}
}

func duration(ms float64) string {
	if ms < 0 {
		return "—"
	}
	return trf("%s ms", strconv.FormatFloat(ms, 'f', -1, 64))
}

// declareTotal is the size of the whole result, which a press counts.
func (p *resultPane) declareTotal(r *statementResult) {
	// The web client does not count what a command of the MongoDB shell found, it tells
	// what came with the rows.
	if r.Documents != nil {
		switch {
		case r.counted:
			ui.Text(trf("(%d total)", r.total)).FontSize(12).Color(mutedInk)
		case r.estimate > 0:
			ui.Text(trf("(at least %d total)", r.estimate)).FontSize(12).Color(mutedInk)
		}
		return
	}
	if r.CountSQL == "" && r.estimate > 0 && !r.counted { // a lower bound that nothing counts
		ui.Text(trf("(at least %d total)", r.estimate)).FontSize(12).Color(mutedInk)
	}
	if r.CountSQL == "" || !r.countable() && !r.counted {
		return
	}
	if r.estimate > 0 && !r.counted {
		about := fmt.Sprintf("(~%d)", r.estimate)
		if documents := p.tab.documents; documents != nil && documents.store() == dynamoStore {
			about = trf("(at least %d total)", r.estimate)
		}
		ui.Text(about).FontSize(12).Color(mutedInk)
	}
	text := "(count total rows)"
	switch {
	case r.counts:
		text = "(counting...)"
	case r.counted:
		text = trf("(%d total)", r.total)
	}
	faded := mutedInk
	faded.Alpha = 0.7
	total := ui.ButtonBase(tr("Count total rows")).Disabled(r.counts).Tooltip(tr("Count total rows")).Children(func() {
		ui.Text(tr(text)).FontSize(12).Color(faded).DrawOver(func(d *ui.DrawContext) {
			line := d.Rect
			line.Y += line.Height - 1
			line.Height = 1
			d.Canvas.Fill(line, faded)
		})
	})
	if total.Clicked() {
		p.count(nil)
	}
}

// declareStatistics sums the numbers that are selected up.
func (p *resultPane) declareStatistics(r *statementResult) {
	values, ok := r.grid.statistics()
	if !ok {
		p.pages.metrics = false
		return
	}
	chosen := tr(metricNames[p.metric]) + ": " + values[p.metric]
	trigger := ui.ButtonBase(tr("Selection statistics")).Height(20).MaxWidth(144).Shrink(0).PadX(6).Gap(4).Radius(4).Items(ui.Center).
		Hover(ui.Look{}.Background(accent)).Children(func() {
		ui.Icon(lucide.Sigma).Size(12, 12).Color(mutedInk)
		ui.Text(chosen).FontSize(12).FontFace(gridFace).Color(mutedInk).Ellipsis()
		ui.Icon(ChevronDown).Size(12, 12).Color(mutedInk)
	})
	if trigger.Clicked() {
		p.pages.metrics = !p.pages.metrics
	}
	page := ui.CurrentPage()
	ui.Popover(trigger, &p.pages.metrics, ui.PopoverSpec{Width: 256, Side: ui.PopoverTop, Align: ui.End, Padding: 8}, func() {
		ui.Row().FillWidth().PadX(8).PadBottom(8).PadTop(4).Gap(12).Items(ui.Center).Children(func() {
			ui.Text(tr("Status bar metric")).FontSize(12).Color(mutedInk)
			ui.Select(&p.metric, metricIndexes, func(i int) string { return tr(metricNames[i]) }).Small().Basis(0).Grow(1)
		})
		rule()
		for i, name := range metricNames {
			ui.KeyInt(i)
			row := ui.ButtonBase(trf("Copy Value: %s", tr(name))).FillWidth().PadX(8).PadY(6).Radius(4).Items(ui.Center).
				Hover(ui.Look{}.Background(accent)).Children(func() {
				ui.Text(tr(name)).FontSize(12).Color(mutedInk)
				ui.Spacer()
				ui.Text(values[i]).FontSize(12).FontFace(gridFace).Weight(gfx.WeightMedium)
			})
			if row.Clicked() {
				_ = page.WriteClipboardText(values[i])
				p.say(tr("Copied"))
			}
		}
	})
}

// declarePager moves through the pages of the result.
func (p *resultPane) declarePager(r *statementResult) {
	idle := !p.loading && !p.saving
	if r.loaded {
		p.declareLocalPages(r)
		ui.Text(tr("all loaded")).FontSize(12).Color(mutedInk).Shrink(0)
		p.declareLoadAll(r)
		return
	}
	last, known := r.lastPage()
	roomy := p.width == 0 || p.width > 440
	if known && roomy {
		ui.Text(trf("%d pages", last)).FontSize(12).Color(mutedInk).Shrink(0)
	}
	if roomy {
		p.declarePageSize(r)
	}
	number := r.pageNumber()
	step := func(label string, icon gfx.Icon, enabled bool) bool {
		return stepButton(label, icon, enabled && idle).Clicked()
	}
	ui.Row().Shrink(0).Gap(4).Items(ui.Center).Children(func() {
		if step("First page", lucide.ChevronsLeft, number > 1) {
			p.goTo(1)
		}
		if step("Previous page", lucide.ChevronLeft, number > 1) {
			p.goTo(number - 1)
		}
		pages := &p.pages
		if pages.numbered != number {
			pages.numbered = number
			pages.number.SetText(strconv.Itoa(number))
		}
		pages.number.Alignment = gfx.AlignCenter
		field := ui.TextField(&pages.number, tr("Go to page"), "").Width(56).Height(20).Radius(6).PadX(4).FontSize(12).FontFace(gridFace)
		if field.Submitted() {
			if wanted, err := strconv.Atoi(strings.TrimSpace(pages.number.Text())); err == nil && wanted > 0 {
				p.goTo(wanted)
			}
			pages.numbered = 0 // show the page it came to
		}
		if step("Next page", lucide.ChevronRight, r.hasNext()) {
			p.goTo(number + 1)
		}
		if step("Last page", lucide.ChevronsRight, r.hasNext() && (r.counted || r.countable())) {
			p.goToLast()
		}
		p.declareLoadAll(r)
	})
}

// declareLocalPages go through a view whose rows are all here. It has no key to find the
// rest by, so it is read as a whole.
func (p *resultPane) declareLocalPages(r *statementResult) {
	grid, rows := &r.grid.grid, r.grid.set.rows()
	if table := p.tab.table; table == nil || table.object.Kind != viewKind || p.size <= 0 || rows <= p.size || r.grid.turned.open {
		return
	}
	// The page is that of the selection until the rows are scrolled away from it.
	top := int(grid.Scroll.Offset / gridStyle.RowHeight)
	if top > 0 && grid.Scroll.Offset >= grid.Scroll.Max()-1 {
		top = rows - 1
	}
	if p.pages.scrolled != grid.Scroll.Offset {
		p.pages.scrolled, p.pages.row = grid.Scroll.Offset, top
	}
	selected := -1
	if range_, ok := grid.Selection.Range(); ok {
		selected = range_.From.Row
	} else if chosen := grid.Selection.Rows(); len(chosen) > 0 {
		selected = chosen[0]
	}
	if selected != p.pages.selected {
		if p.pages.selected = selected; selected >= 0 {
			p.pages.row = selected
		}
	}
	pages, page := (rows+p.size-1)/p.size, min(p.pages.row, rows-1)/p.size
	show := func(page int) {
		p.pages.row, p.pages.selected = page*p.size, page*p.size
		grid.Selection.SelectRows(p.pages.row)
		grid.Scroll.ScrollTo(min(float32(p.pages.row)*gridStyle.RowHeight, grid.Scroll.Max()))
		p.pages.scrolled = grid.Scroll.Offset
	}
	idle := !p.loading && !p.saving
	ui.Row().Shrink(0).Gap(4).Items(ui.Center).Children(func() {
		if stepButton("First page", lucide.ChevronsLeft, idle && page > 0).Clicked() {
			show(0)
		}
		if stepButton("Previous page", lucide.ChevronLeft, idle && page > 0).Clicked() {
			show(page - 1)
		}
		ui.Text(trf("Local %d/%d", page+1, pages)).FontSize(12).FontFace(gridFace).Color(mutedInk)
		if stepButton("Next page", lucide.ChevronRight, idle && page < pages-1).Clicked() {
			show(page + 1)
		}
		if stepButton("Last page", lucide.ChevronsRight, idle && page < pages-1).Clicked() {
			show(pages - 1)
		}
	})
}

func (p *resultPane) declareLoadAll(r *statementResult) {
	if p.tab.documents != nil { // documents are only read a page at a time
		return
	}
	if stepButton("Load all", lucide.ChevronsDown, r.canLoadAll() && !p.loading && !p.saving).Tooltip(tr("Load all")).Clicked() {
		p.loadAll()
	}
}

func stepButton(label string, icon gfx.Icon, enabled bool) ui.Box {
	return ui.ButtonBase(tr(label)).Size(20, 20).Shrink(0).Radius(6).Items(ui.Center).Justify(ui.Center).
		Hover(ui.Look{}.Background(accent)).Disabled(!enabled).Children(func() {
		ui.Icon(icon).Size(12, 12).Color(faint(mutedInk, enabled))
	})
}

var pageSizes = []int{50, 100, 500, 1000}

func sizeButton(label string, tint ui.Color) ui.Box {
	return ui.ButtonBase(tr(label)).Basis(0).Grow(1).Height(28).Radius(6).Center().Focus(focusLook()).
		Children(func() { ui.Text(tr(label)).FontSize(12).Color(tint) })
}

func pageSizeName(size int) string {
	return strconv.Itoa(size) + trIn("grid.rowsPerPageShort", " rows")
}

func (p *resultPane) declarePageSize(r *statementResult) {
	pages := &p.pages
	trigger := ui.ButtonBase(tr("Rows per page")).Height(20).Shrink(0).PadX(6).Gap(4).Radius(6).Items(ui.Center).
		Hover(ui.Look{}.Background(accent)).Children(func() {
		ui.Text(pageSizeName(r.page.Size)).FontSize(12).Color(mutedInk)
		ui.Icon(ChevronDown).Size(12, 12).Color(faint(mutedInk, false))
	})
	if trigger.Clicked() {
		pages.sizes = !pages.sizes
		pages.size.SetText(strconv.Itoa(r.page.Size))
	}
	apply := func(size int) {
		pages.sizes = false
		p.resize(size)
	}
	ui.Popover(trigger, &pages.sizes, ui.PopoverSpec{Width: 208, Side: ui.PopoverTop, Align: ui.End, Padding: 4}, func() {
		for _, size := range pageSizes {
			ui.KeyInt(size)
			label := pageSizeName(size)
			if ui.ButtonBase(label).FillWidth().Height(28).PadX(8).Radius(4).Items(ui.Center).Justify(ui.Start).
				Hover(ui.Look{}.Background(accent)).Children(func() { ui.Text(label).FontSize(14) }).Clicked() {
				apply(size)
			}
		}
		rule()
		ui.Column().FillWidth().Pad(8).Gap(4).Children(func() {
			ui.Text(tr("Custom rows")).FontSize(12).Weight(gfx.WeightMedium)
			ui.Text(trf("Current: %d · Default: %d", r.page.Size, p.tab.pageSize())).FontSize(11).Color(mutedInk)
			custom := func() {
				if size, err := strconv.Atoi(strings.TrimSpace(pages.size.Text())); err == nil {
					apply(size)
				}
			}
			if ui.TextField(&pages.size, tr("Custom rows"), "").FillWidth().Height(28).FontSize(14).Submitted() {
				custom()
			}
			ui.Row().FillWidth().Gap(6).MarginTop(4).Children(func() {
				if sizeButton("For now", mutedInk).Border(1, hairline).Hover(ui.Look{}.Background(accent)).Clicked() {
					custom()
				}
				if sizeButton("Set default", onPrimary).Background(primaryInk).Clicked() {
					custom()
					p.tab.keepPageSize(p.size)
				}
			})
		})
	})
}
