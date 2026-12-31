package main

import (
	"regexp"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// declareTabs is the first bar: a tab for the result of each statement.
func (p *resultPane) declareTabs() {
	ui.Row().FillWidth().Height(43).Shrink(0).PadTop(3).PadX(12).Gap(4).Items(ui.Center).Background(barFill).Children(func() {
		for i, result := range p.results {
			if len(result.result.Columns) == 0 && result.Error == "" {
				continue // the summary has it
			}
			ui.KeyInt(i)
			label := result.title(i)
			tab := ui.ButtonBase(label).Height(22).PadX(8).Radius(6).Items(ui.Center)
			text := ink
			if i == p.shown {
				tab, text = tab.Background(primaryInk), onPrimary
			} else {
				tab = tab.Hover(ui.Look{}.Background(accent))
			}
			tab.Children(func() { ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(text) })
			if tab.Clicked() {
				p.open(i)
				p.view = tableData
			}
		}
		if current := p.current(); p.view == tableData && current != nil && current.hasRows() {
			ui.Spacer()
			p.declareColumnButtons(&current.grid)
		}
	})
}

// tableRead finds the first table a statement reads.
var tableRead = regexp.MustCompile(`(?i)\bfrom\s+((?:"[^"]+"|[\w$]+)(?:\s*\.\s*(?:"[^"]+"|[\w$]+))*)`)

// title names the result of the statement at index: the table it reads, or its number.
func (r *statementResult) title(index int) string {
	if table := tableRead.FindStringSubmatch(r.SQL); table != nil {
		return strings.ReplaceAll(table[1], `"`, "")
	}
	return "Result " + strconv.Itoa(index+1)
}

// declareToolbar is the second bar: what of the query is shown, which rows, and what
// can be done with them.
func (p *resultPane) declareToolbar() {
	current := p.current()
	ui.Row().FillWidth().Height(32).Shrink(0).Items(ui.Center).Background(barFill).Children(func() {
		ui.Row().FillHeight().PadX(8).Gap(2).Items(ui.Center).Children(func() {
			p.viewButton(tableData, "Table Data", nil, 0, p.err != "" || current != nil && (current.hasRows() || current.Error != ""))
			p.viewButton(runSummary, "Summary", &lucide.ListChecks, 0, len(p.results) > 0)
			messages := 0
			for _, result := range p.results {
				messages += len(result.result.Messages)
			}
			p.viewButton(runMessages, "Messages", &lucide.MessageSquareText, messages, messages > 0)
		})
		if p.view != tableData || current == nil || !current.hasRows() {
			return
		}
		set := &current.grid.set
		if set.editable {
			ui.Row().Width(1).FillHeight().Background(hairline)
			ui.Row().FillHeight().PadX(8).Items(ui.Center).Children(func() { declareRowFilter(set) })
			ui.Row().Width(1).FillHeight().Background(hairline)
		}
		current.grid.declareConditions()
		ui.Spacer()
		ui.Row().FillHeight().PadX(4).Gap(4).Items(ui.Center).Children(func() { p.declareActions(current) })
	})
	rule()
}

func (p *resultPane) viewButton(view paneView, label string, icon *gfx.Icon, count int, enabled bool) {
	button := ui.ButtonBase(label).Height(20).PadX(8).Gap(6).Radius(6).Items(ui.Center).Disabled(!enabled)
	text := ink
	if p.view == view {
		button = button.Background(accent)
	} else {
		button = button.Hover(ui.Look{}.Background(accent))
	}
	if !enabled {
		text.Alpha = 0.5
	}
	button.Children(func() {
		if icon != nil {
			ui.Icon(*icon).Size(14, 14).Color(text)
		}
		ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(text)
		if count > 0 {
			ui.Text(strconv.Itoa(count)).FontSize(10).Color(mutedInk)
		}
	})
	if button.Clicked() {
		p.view = view
	}
}

var rowStatuses = []rowStatus{allRows, changedRows, editedRows, newRows, deletedRows}

func declareRowFilter(set *resultSet) {
	state := &set.view.choosing
	label := set.view.status.String()
	trigger := ui.ButtonBase("Filter rows").Height(20).Gap(6).Items(ui.Center).Children(func() {
		ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(ink.WithAlpha(0.7))
		ui.Icon(ChevronDown).Size(12, 12).Color(mutedInk)
	})
	if trigger.Clicked() {
		*state = !*state
	}
	ui.Menu(trigger, state, func(menu *ui.MenuItems) {
		smallMenu(menu)
		for _, status := range rowStatuses {
			if menu.Item(status.String()).Chosen(status == set.view.status).Clicked() {
				set.view.status = status
				set.arrange()
			}
		}
	})
}

// declareActions are the commands for the rows of the result.
func (p *resultPane) declareActions(current *statementResult) {
	view := &current.grid
	set := &view.set
	idle := !p.loading && !p.saving
	if !set.editable && current.source != nil {
		ui.Row().Height(20).PadX(6).Radius(6).Border(1, hairline).Background(accent).Items(ui.Center).Children(func() {
			ui.Text("Read-only result").FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
		})
	}
	if resultButton("Refresh", lucide.RefreshCcw, faint(ink, idle)).Disabled(!idle).Tooltip("Refresh (Ctrl+R)").Clicked() {
		p.refresh()
	}
	if !set.editable {
		return
	}
	add := resultButton("Add Row", lucide.Plus, faint(ink, idle)).Border(1, hairline).Disabled(!idle).Tooltip("Add Row (Ctrl+N)")
	if add.Clicked() {
		view.finish()
		view.addRow()
	}
	turn := resultButton("Transpose Row", lucide.Rows3, ink)
	if view.turned.open {
		turn.Background(accent)
	}
	if turn.Clicked() {
		view.transpose()
	}
	rows := set.deletable(view.targetRows())
	if resultButton(deleteLabel(len(rows)), lucide.Trash2, faint(danger, len(rows) > 0)).Disabled(len(rows) == 0).Tooltip("Delete Row (Ctrl+Delete)").Clicked() {
		view.finish()
		view.askToDelete(rows)
	}
	pending := set.pending()
	if pending > 0 {
		if resultButton("Preview SQL", lucide.Eye, skyInk).Clicked() {
			p.togglePreview()
		}
	}
	p.declareCommit(pending, idle)
	if resultButton("Rollback", lucide.RotateCcw, faint(ink, pending > 0 && idle)).Border(1, hairline).Disabled(pending == 0 || !idle).Clicked() {
		p.rollback()
	}
}

func (p *resultPane) declareCommit(pending int, idle bool) {
	enabled := pending > 0 && idle
	fill := primaryInk
	if !enabled {
		fill.Alpha = 0.5
	}
	commit := ui.ButtonBase("Commit").Height(20).Shrink(0).MarginLeft(8).PadX(6).Gap(4).Radius(6).Items(ui.Center).
		Background(fill).Disabled(!enabled).Tooltip("Commit (Ctrl+S)").Children(func() {
		if pending > 0 {
			ui.Row().Height(14).MinWidth(14).PadX(4).Radius(7).Items(ui.Center).Justify(ui.Center).Background(pendingFill).Children(func() {
				ui.Text(strconv.Itoa(pending)).FontSize(9).Weight(gfx.WeightSemibold).Color(pendingInk)
			})
		} else {
			ui.Icon(lucide.Save).Size(12, 12).Color(onPrimary)
		}
		ui.Text("Commit").FontSize(12).Weight(gfx.WeightMedium).Color(onPrimary)
	})
	if commit.Clicked() {
		p.save()
	}
}

// faint is the ink of a control that may be disabled.
func faint(ink gfx.Color, enabled bool) gfx.Color {
	if !enabled {
		ink.Alpha *= 0.5
	}
	return ink
}
