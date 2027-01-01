package main

import (
	"strconv"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The heights of a result with its gap, in which the next one begins.
const searchRowHeight = 62 + 8

func (tab *searchTab) declare() {
	ui.Column().Basis(0).Grow(1).FillWidth().Background(paper).Children(func() {
		tab.declareTitle()
		ui.Column().Basis(0).Grow(1).FillWidth().MinHeight(0).Pad(20).Gap(16).Children(func() {
			tab.declareForm()
			tab.declareChoice()
			if tab.choice.open {
				tab.declareTables()
				return
			}
			hint := "Scans regular tables in the current database or schema. Binary columns are skipped and each table is capped to avoid loading too much data at once."
			if tab.searches.Scope == searchStructure {
				hint = "Matches column names and comments (or field names where comments are unavailable) using catalog metadata in one query when supported."
			}
			ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
				ui.Wrap(tr(hint)).FontSize(12).LineHeight(16).Color(mutedInk).Basis(0).Grow(1)
			})
			tab.declareProgress()
			if tab.failure != "" {
				ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(8).Radius(6).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.05)).Children(func() {
					ui.Icon(lucide.CircleAlert).Size(16, 16).Shrink(0).MarginTop(2).Color(danger)
					ui.Wrap(tab.failure).FontSize(14).LineHeight(20).Color(danger).Basis(0).Grow(1)
				})
			}
			tab.declareResults()
			tab.declareFailures()
		})
	})
}

func (tab *searchTab) declareTitle() {
	ui.Row().FillWidth().Height(44).Shrink(0).PadX(20).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.1)).Children(func() {
		ui.Icon(lucide.Search).Size(20, 20).Color(mutedInk)
		ui.Text(tr("Search Database")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		ui.Text(tab.workspace.connectionName(tab.at.ConnectionID) + " / " + tab.at.Database).FontSize(12).Color(mutedInk).MarginLeft(12)
		if tab.at.Schema != "" {
			searchBadge(tab.at.Schema, true)
		}
		ui.Spacer()
		if len(tab.hits) > 0 {
			searchBadge(matches(len(tab.hits)), false)
		}
	})
	rule()
}

func matches(count int) string { return trf("%d matches", count) }

func searchBadge(text string, filled bool) {
	badge := ui.Row().Height(20).PadX(8).Radius(10).Shrink(0).Items(ui.Center)
	if filled {
		badge.Background(muted)
	} else {
		badge.Border(1, hairline)
	}
	badge.Children(func() { ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(ink) })
}

func (tab *searchTab) declareForm() {
	start := false
	ui.Row().FillWidth().Shrink(0).Gap(12).Items(ui.End).Children(func() {
		labelled(trIn("databaseSearch.keyword", "Keyword"), func() {
			field := ui.TextField(&tab.searches.Keyword, trIn("databaseSearch.keyword", "Keyword"), tr("Enter a user ID, email, order number...")).
				FillWidth().Height(36).FontSize(14).Focus(focusLook()).Disabled(tab.running)
			if tab.focus {
				tab.focus = false
				ui.Canvas().RequestFocus(field.N().ID)
			}
			start = field.Submitted()
		}).Basis(0).Grow(1).MinWidth(0)
		limit := "Per table"
		if tab.structure {
			labelled("Search in", func() {
				names := map[searchScope]string{searchData: "Data", searchStructure: "Structure"}
				ui.Select(&tab.searches.Scope, []searchScope{searchData, searchStructure}, func(scope searchScope) string { return tr(names[scope]) }).
					Label(tr("Search in")).FillWidth().Height(36).Disabled(tab.running)
			}).Width(144)
		}
		if tab.searches.Scope == searchStructure {
			limit = "Max results"
		}
		labelled(limit, func() {
			start = ui.TextField(&tab.searches.Limit, tr(limit), strconv.Itoa(defaultSearchLimit)).
				FillWidth().Height(36).FontSize(14).Focus(focusLook()).Disabled(tab.running).Submitted() || start
		}).Width(90)
		ready := !tab.running && tab.searches.Keyword != ""
		label, icon := trIn("databaseSearch.search", "Search"), &lucide.Search
		if tab.running {
			label, icon = "Searching", nil
		}
		button := enabled(textButton(tr(label), primaryButton, icon).Height(36), ready)
		start = button.Clicked() || start
		if tab.running && textButton(tr("Stop"), dangerButton, &lucide.Square).Height(36).Clicked() {
			tab.stop()
		}
	})
	if start {
		tab.start()
	}
}

func labelled(label string, control func()) ui.Box {
	return ui.Column().Gap(6).Shrink(0).Children(func() {
		ui.Text(tr(label)).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink)
		control()
	})
}

func (tab *searchTab) declareProgress() {
	if !tab.running && tab.scope == "" {
		return
	}
	progress := trf("Scanned %d/%d tables", tab.done, len(tab.tables))
	switch {
	case tab.scope == searchStructure:
		progress = "Searching structure metadata..."
	case tab.running && !tab.listed:
		progress = "Reading table list..."
	}
	ui.Row().FillWidth().Height(16).Shrink(0).Gap(12).Items(ui.Center).Children(func() {
		ui.Text(tr(progress)).FontSize(12).Color(mutedInk)
		ui.Text(matches(len(tab.hits))).FontSize(12).Color(mutedInk)
	})
}

func (tab *searchTab) declareResults() {
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(112).Gap(8).Children(func() {
		ui.Row().FillWidth().Height(20).Shrink(0).Items(ui.Center).Children(func() {
			ui.Text(trIn("databaseSearch.results", "Results")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			ui.Spacer()
			searchBadge(strconv.Itoa(len(tab.hits)), false)
		})
		if len(tab.hits) > 0 {
			ui.List(&tab.list, len(tab.hits), tab.declareHit).Label(trIn("databaseSearch.results", "Results")).FillWidth().Basis(0).Grow(1)
			return
		}
		text := "No matches yet"
		if tab.running {
			text = "Waiting for matches..."
		}
		ui.Row().FillWidth().Height(102).Shrink(0).Center().Draw(func(d *ui.DrawContext) {
			d.Canvas.DashedRoundedOutline(d.Rect, 6, 1, hairline)
		}).Children(func() { ui.Text(tr(text)).FontSize(14).Color(mutedInk) })
	})
}

func (tab *searchTab) declareHit(row ui.ListRow) {
	hit := &tab.hits[row.Index]
	row.Element.FillWidth().Height(searchRowHeight).PadBottom(8)
	row.Element.Children(func() {
		card := ui.ButtonBase(hit.table.String()).Basis(0).Grow(1).FillHeight().PadX(12).PadY(8).Gap(12).Items(ui.Start).Justify(ui.Start).
			Radius(6).Border(1, hairline).Background(paper).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4).Over(paper))).Focus(focusLook())
		card.Children(func() {
			ui.Icon(lucide.Table2).Size(16, 16).Shrink(0).MarginTop(2).Color(mutedInk)
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
				ui.Row().FillWidth().Height(24).Gap(8).Items(ui.Center).Clip().Children(func() {
					ui.Text(hit.table.String()).FontSize(16).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
					for _, column := range hit.Columns {
						searchBadge(column, true)
					}
				})
				ui.Text(hit.Preview).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis().FillWidth()
			})
			ui.Text(tr("Open")).FontSize(12).Weight(gfx.WeightMedium).Color(primaryInk).Shrink(0)
		})
		if card.Clicked() {
			tab.openHit(*hit)
		}
	})
}

func (tab *searchTab) declareFailures() {
	if len(tab.failed) == 0 {
		return
	}
	ui.Text(tr("Some tables failed")).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(mutedInk).Shrink(0)
	ui.Scroll().FillWidth().MaxHeight(96).Shrink(0).MarginTop(-8).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		ui.Column().FillWidth().Pad(8).Gap(4).Children(func() {
			for i, failure := range tab.failed {
				ui.KeyInt(i)
				ui.Wrap(failure.table + ": " + failure.message).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
			}
		})
	})
}
