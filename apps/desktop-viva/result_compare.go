package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// batchActions is what can be done with several results of a script at once.
type batchActions struct {
	open    bool
	copying bool // the list of what to copy is open
	search  ui.Field
	left    map[int]bool // results that are not chosen
	of      *statementResult
	// compared are copies of the chosen results to look at side by side.
	compared []*resultPane
	showing  bool
}

// tabular are the results that have rows or an error, which have a tab.
func (p *resultPane) tabular() []int {
	var places []int
	for i, result := range p.results {
		if len(result.result.Columns) > 0 || result.Error != "" {
			places = append(places, i)
		}
	}
	return places
}

// declareBatch is the button after the tabs of the results.
func (p *resultPane) declareBatch() {
	places, b := p.tabular(), &p.batch
	if len(places) < 2 {
		return
	}
	if b.of != p.results[places[0]] { // the script ran again
		*b = batchActions{of: p.results[places[0]], left: map[int]bool{}}
	}
	button := planTool("Batch actions", lucide.Copy, ink)
	if button.Clicked() {
		b.open = !b.open
		b.search.SetText("")
		clear(b.left)
	}
	query := strings.ToLower(strings.TrimSpace(b.search.Text()))
	var found, chosen []int
	for _, i := range places {
		result := p.results[i]
		if !b.left[i] {
			chosen = append(chosen, i)
		}
		if strings.Contains(strings.ToLower(strconv.Itoa(i+1)+" "+result.title(i)+" "+result.SQL), query) {
			found = append(found, i)
		}
	}
	small := func(text string, tint gfx.Color) ui.Box {
		return ui.Text(text).FontSize(12).FontFace(gridFace).Color(tint)
	}
	tick := func(on bool) {
		mark := ui.Row().Size(14, 14).Shrink(0).Radius(3).Center().Border(1, fieldLine)
		if on {
			mark.Background(primaryInk).Border(1, primaryInk).Children(func() { ui.Icon(lucide.Check).Size(10, 10).Color(onPrimary) })
		}
	}
	page := ui.CurrentPage()
	ui.Popover(button, &b.open, ui.PopoverSpec{Width: 512, Align: ui.End, Padding: 1}, func() {
		ui.Column().FillWidth().Children(func() {
			ui.Row().FillWidth().PadX(12).PadY(10).Gap(12).Items(ui.Center).Children(func() {
				ui.Text(tr("Batch actions")).FontSize(13).Weight(gfx.WeightSemibold).Shrink(0)
				ui.TextField(&b.search, tr("Search number, name or SQL"), tr("Search number, name or SQL")).Icon(lucide.Search).Basis(0).Grow(1).Height(26).FontSize(12)
				small(trf("%d/%d selected", len(chosen), len(places)), mutedInk).Shrink(0)
			})
			rule()
			ui.Row().FillWidth().Height(27).PadX(14).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.5)).Children(func() {
				all := len(found) > 0 && !slices.ContainsFunc(found, func(i int) bool { return b.left[i] })
				if ui.ButtonBase(tr("Select all")).Size(14, 14).Shrink(0).Children(func() { tick(all) }).Clicked() {
					for _, i := range found {
						b.left[i] = all
					}
				}
				small(tr("Result set"), mutedInk).FontSize(11)
				ui.Spacer()
				small(tr("Loaded rows"), mutedInk).FontSize(11)
			})
			ui.Key("under titles")
			rule()
			ui.Scroll().FillWidth().MaxHeight(224).MinHeight(56).Children(func() {
				for _, i := range found {
					ui.KeyInt(i)
					result := p.results[i]
					on := !b.left[i]
					row := ui.ButtonBase(result.title(i)).FillWidth().Height(28).PadX(14).Gap(8).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Children(func() {
						tick(on)
						small(result.title(i), ink).Basis(0).Grow(1).Ellipsis()
						small(grouped(len(result.result.Rows)), mutedInk).Shrink(0)
					})
					if row.Clicked() {
						b.left[i] = on
					}
				}
				if len(found) == 0 {
					small(tr("No matching results"), mutedInk).Pad(16)
				}
			})
			ui.Key("above buttons")
			rule()
			ui.Row().FillWidth().PadX(12).PadY(10).Gap(6).Items(ui.Center).Children(func() {
				copies := outlined(resultButton("Copy", lucide.Copy, faint(ink, len(chosen) > 0))).Disabled(len(chosen) == 0)
				if copies.Clicked() {
					b.copying = !b.copying
				}
				ui.Menu(copies, &b.copying, func(menu *ui.MenuItems) {
					smallMenu(menu)
					if menu.Item(tr("Copy queries")).Icon(lucide.FileCode).Clicked() {
						b.open = false
						p.copyQueries(page, chosen)
					}
					if menu.Item(tr("Copy as SQL")).Icon(lucide.Copy).Clicked() {
						b.open = false
						p.copyInserts(page, chosen)
					}
				})
				ui.Spacer()
				why := ""
				if len(chosen) < 2 {
					why = "Select at least 2 comparable result sets to compare"
				}
				if outlined(resultButton("Compare selected results", lucide.Columns3, faint(ink, len(chosen) > 1))).Disabled(len(chosen) < 2).Tooltip(tr(why)).Clicked() {
					b.open = false
					p.compare(chosen)
				}
				if outlined(resultButton("Export XLSX", lucide.Download, faint(ink, len(chosen) > 0))).Disabled(len(chosen) == 0).Clicked() {
					b.open = false
					ui.After(func() { p.exportSheets(chosen) })
				}
			})
		})
	})
}

// compare shows copies of results under each other. They keep the rows that were read,
// and nothing in them runs a statement.
func (p *resultPane) compare(places []int) {
	b := &p.batch
	b.compared, b.showing = nil, true
	for _, i := range places {
		original := p.results[i]
		if original.Error != "" {
			continue
		}
		one := &resultPane{tab: p.tab, size: p.size}
		shown := &statementResult{statementRun: original.statementRun, at: original.at, page: original.page}
		shown.Writes, shown.CountSQL = true, ""
		shown.grid.pane, shown.grid.databaseType, shown.grid.plain = one, original.grid.databaseType, true
		shown.grid.show(original.result)
		if original.source != nil { // for the notes and types of the columns
			shown.grid.describe(*original.source)
			shown.grid.set.editable = false
		}
		one.results, one.shown = []*statementResult{shown}, 0
		one.script = trf("Result %d · %s", i+1, original.title(i))
		b.compared = append(b.compared, one)
	}
}

func (b *batchActions) declareComparison() {
	if !b.showing {
		return
	}
	ui.Key("compare results")
	height := min(720, ui.PageBounds().Height-32)
	dismissed, closed := dialog{title: tr("Compare results"), width: min(1152, ui.PageBounds().Width-32)}.declare(func() {
		ui.Text(tr("Only rows already loaded are shown.")).FontSize(12).Color(mutedInk)
		ui.Scroll().FillWidth().Height(height - 110).MarginTop(12).Children(func() {
			for i, one := range b.compared {
				ui.KeyInt(i)
				ui.Column().FillWidth().Height(252).MarginBottom(12).Shrink(0).Radius(8).Border(1, hairline).Clip().Children(func() {
					ui.Row().FillWidth().Height(37).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.35)).Children(func() {
						ui.Text(one.script).FontSize(14).Weight(gfx.WeightMedium).Basis(0).Grow(1).Ellipsis()
						ui.Text(trf("Loaded rows %s", grouped(len(one.current().result.Rows)))).FontSize(12).Color(mutedInk).Shrink(0)
					})
					rule()
					ui.Row().FillWidth().Basis(0).Grow(1).Children(func() { one.declareGrid(one.current()) })
				})
			}
		})
		ui.Row().Height(24)
	}, nil)
	if dismissed || closed {
		b.showing, b.compared = false, nil
	}
}
