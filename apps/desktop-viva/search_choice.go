package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// tableChoice is the list to choose the tables and views to search from.
type tableChoice struct {
	open, loading bool
	failure       string
	tables        []searchTable
	search        string
	list          ui.ListState
}

// toggle opens the list with the tables as they are now, or closes it.
func (c *tableChoice) toggle(tab *searchTab) {
	if c.open = !c.open; !c.open || c.loading {
		return
	}
	c.loading = true
	w := tab.workspace
	w.background.run(func() func() {
		tables, err := w.core.searchTables(tab.at, true)
		return func() {
			c.loading, c.failure = false, ""
			if err != nil {
				c.failure = err.Error()
				return
			}
			c.tables = tables
		}
	})
}

// matching are the tables with what is typed in their names.
func (c *tableChoice) matching() []searchTable {
	typed := strings.ToLower(strings.TrimSpace(c.search))
	return slices.DeleteFunc(slices.Clone(c.tables), func(t searchTable) bool { return !strings.Contains(strings.ToLower(t.String()), typed) })
}

// chooseAll adds tables to the ones to search, or takes them out when all of them are.
func (s *searchState) chooseAll(tables []searchTable) {
	missing := slices.DeleteFunc(slices.Clone(tables), func(t searchTable) bool { return slices.Contains(s.Objects, t.tableName) })
	if len(missing) == 0 {
		s.Objects = slices.DeleteFunc(s.Objects, func(name tableName) bool {
			return slices.ContainsFunc(tables, func(t searchTable) bool { return t.tableName == name })
		})
		return
	}
	for _, table := range missing {
		s.Objects = append(s.Objects, table.tableName)
	}
}

// chosen are the tables that are to be searched: the ones that were chosen, or all of them
// but the views, which show rows of tables again.
func (s *searchState) chosen(tables []searchTable) []searchTable {
	return slices.DeleteFunc(tables, func(t searchTable) bool {
		return len(s.Objects) > 0 && !slices.Contains(s.Objects, t.tableName)
	})
}

func (tab *searchTab) declareChoice() {
	c, chosen := &tab.choice, len(tab.searches.Objects)
	ui.Row().Height(28).Shrink(0).Gap(8).Children(func() {
		label, icon := "Choose tables or views", lucide.ChevronDown
		if chosen > 0 {
			label = trf("%d objects selected", chosen)
		}
		if c.open {
			icon = lucide.ChevronUp
		}
		button := ui.ButtonBase(tr(label)).FillHeight().PadX(10).Gap(4).Items(ui.Center).Radius(6).Border(1, hairline).Background(raised).
			Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Disabled(tab.running)
		button.Children(func() {
			ui.Icon(lucide.Table2).Size(14, 14).Color(faint(ink, !tab.running))
			ui.Text(tr(label)).FontSize(13).Weight(gfx.WeightMedium).Color(faint(ink, !tab.running))
			ui.Icon(icon).Size(14, 14).Color(mutedInk)
		})
		if button.Clicked() {
			c.toggle(tab)
		}
		if chosen > 0 {
			reset := ui.ButtonBase(tr("Reset object selection")).FillHeight().PadX(10).Items(ui.Center).Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Disabled(tab.running)
			reset.Children(func() {
				ui.Text(tr("Reset object selection")).FontSize(13).Weight(gfx.WeightMedium).Color(faint(ink, !tab.running))
			})
			if reset.Clicked() {
				tab.searches.Objects = nil
			}
		}
	})
}

// declareTables is the open list, which has the room of the results.
func (tab *searchTab) declareTables() {
	c := &tab.choice
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(160).MarginTop(-8).Pad(8).Gap(8).Radius(8).Border(1, hairline).Children(func() {
		ui.Row().FillWidth().Height(16).Shrink(0).Items(ui.Center).Children(func() {
			ui.Text(tr("Choose tables or views")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
			ui.Spacer()
			if len(c.tables) > 0 {
				ui.Text(trf("%d/%d selected", len(tab.searches.Objects), len(c.tables))).FontSize(11).Color(mutedInk)
			}
		})
		switch {
		case c.failure != "":
			ui.Wrap(c.failure).FontSize(12).Color(danger).FillWidth()
			return
		case len(c.tables) == 0:
			note := "No tables available"
			if c.loading {
				note = "Reading table list..."
			}
			ui.Text(tr(note)).FontSize(12).Color(mutedInk).FillWidth().TextCenter().PadY(12)
			return
		}
		ui.TextField(&c.search, tr("Search tables..."), tr("Search tables...")).FillWidth().Height(28).FontSize(12).Focus(focusLook()).AutoFocus()
		matching := c.matching()
		left := slices.ContainsFunc(matching, func(t searchTable) bool { return !slices.Contains(tab.searches.Objects, t.tableName) })
		all := "Deselect all"
		if left || len(matching) == 0 {
			all = "Select all"
		}
		if textButton(tr(all), outlineButton, nil).Height(28).Self(ui.Start).Clicked() {
			tab.searches.chooseAll(matching)
		}
		ui.Column().FillWidth().Basis(0).Grow(1).Radius(4).Border(1, hairline).Clip().Children(func() {
			ui.List(&c.list, len(matching), func(row ui.ListRow) { tab.declareTable(row, matching[row.Index]) }).Label(tr("Tables")).FillWidth().Basis(0).Grow(1)
		})
	})
}

func (tab *searchTab) declareTable(row ui.ListRow, table searchTable) {
	chosen := slices.Contains(tab.searches.Objects, table.tableName)
	row.Element.FillWidth().Height(28)
	row.Element.Children(func() {
		button := ui.ButtonBase(table.String()).FillWidth().FillHeight().PadX(10).Gap(8).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.5))).Focus(focusLook())
		button.Children(func() {
			box, tint := lucide.Square, mutedInk.WithAlpha(mutedInk.Alpha*0.4)
			if chosen {
				box, tint = lucide.SquareCheckBig, primaryInk
			}
			ui.Icon(box).Size(14, 14).Shrink(0).Color(tint)
			icon, color := lucide.Table, tableIconColor
			if table.Kind != tableKind {
				icon, color = lucide.Eye, purple
			}
			ui.Icon(icon).Size(14, 14).Shrink(0).Color(color)
			ui.Text(table.String()).FontSize(12).Color(ink).Ellipsis()
		})
		if button.Clicked() {
			tab.searches.chooseAll([]searchTable{table})
		}
	})
}
