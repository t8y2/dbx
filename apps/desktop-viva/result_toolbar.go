package main

import (
	"fmt"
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
		p.declareRuns()
		declare := func() {
			for i, result := range p.results {
				if len(p.keeper.runs) > 0 && len(p.results) == 1 {
					break // the tab of the run says it
				}
				if len(result.result.Columns) == 0 && result.Error == "" {
					continue // the summary has it
				}
				ui.KeyInt(i)
				label := result.title(i)
				tab := ui.ButtonBase(label).Height(22).PadX(8).Shrink(0).Radius(6).Items(ui.Center)
				text := ink
				if i == p.shown && p.view != explainPlan && p.view != resultChart && p.view != searchProfile && p.view != resultGraph {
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
		}
		if len(p.keeper.runs) > 0 {
			declare() // the tabs of the runs take the room
		} else {
			ui.Scroll().Basis(0).Grow(1).FillHeight().WheelSideways().Children(func() {
				ui.Row().FillHeight().Gap(4).Items(ui.Center).Children(declare)
			})
		}
		p.declareAll()
		p.declareBatch()
		if current := p.current(); p.showsGrid(current) {
			p.declareColumnButtons(&current.grid)
		} else if p.showsFailure(current) && p.tab.documents == nil {
			p.declareCopyFormat()
		}
		p.declareViewOptions()
		p.declareWindowButtons()
	})
}

// tableRead finds the first table a statement reads.
var tableRead = regexp.MustCompile(`(?i)\bfrom\s+((?:"[^"]+"|[\w$]+)(?:\s*\.\s*(?:"[^"]+"|[\w$]+))*)`)

// title names the result of the statement at index: the table it reads, or its number.
func (r *statementResult) title(index int) string {
	if name := r.sourceName(); name != "" {
		return name
	}
	return trf("Result %s", strconv.Itoa(index+1))
}

// sourceName is what the result is of, when its statement or a comment over it tells.
func (r *statementResult) sourceName() string {
	if r.name != "" {
		return r.name
	}
	if r.Documents != nil {
		return r.Documents.Database + "." + r.Documents.Collection
	}
	if r.Named != "" {
		return r.RanOn + "." + r.Named
	}
	if table := tableReadBy(r.SQL); table != "" {
		if speaksElastic(r.grid.databaseType) {
			return fmt.Sprintf("default.%s", table)
		}
		return table
	}
	return ""
}

var (
	tableWritten  = regexp.MustCompile(`(?i)^(?:insert\s+(?:ignore\s+)?into|replace\s+into|update|delete\s+from|merge\s+into|truncate(?:\s+table)?)\s+((?:["\x60][^"\x60]+["\x60]|[\w$]+)(?:\s*\.\s*(?:["\x60][^"\x60]+["\x60]|[\w$]+))*)`)
	resultComment = regexp.MustCompile(`^\s*(--|#)\s*(?i:name\s*:\s*)?(.*?)\s*$`)
)

// resultNames are the names that the comment on the line over each statement gives its
// result (queryResultNameFromPreamble). before is what comes before the script.
func resultNames(before, script string, statements []statementRun, hashes bool) []string {
	names, from := make([]string, len(statements)), 0
	for i := range statements {
		sql := statements[i].SQL
		at := strings.Index(script[from:], sql)
		if at < 0 {
			continue
		}
		above := script[from : from+at]
		if from == 0 {
			above = before + above
		}
		code := afterComments(sql, hashes)
		above += sql[:len(sql)-len(code)]
		above = strings.TrimSuffix(strings.TrimSuffix(strings.TrimRight(above, " \t"), "\n"), "\r")
		found := resultComment.FindStringSubmatch(above[strings.LastIndexByte(above, '\n')+1:])
		if found != nil && (found[1] == "--" || hashes) {
			names[i] = found[2]
		}
		from += at + len(sql)
	}
	return names
}

// afterComments is sql from its first word on.
func afterComments(sql string, hashes bool) string {
	for {
		sql = strings.TrimLeft(sql, " \t\r\n")
		end := ""
		switch {
		case strings.HasPrefix(sql, "--"), hashes && strings.HasPrefix(sql, "#"):
			end = "\n"
		case strings.HasPrefix(sql, "/*"):
			end = "*/"
		default:
			return sql
		}
		_, sql, _ = strings.Cut(sql, end)
	}
}

// tableReadBy is the table that sql writes to, or else the first one that it reads, or "".
func tableReadBy(sql string) string {
	if table := tableWritten.FindStringSubmatch(afterComments(sql, false)); table != nil {
		return strings.NewReplacer(`"`, "", "`", "").Replace(table[1])
	}
	if table := tableRead.FindStringSubmatch(sql); table != nil {
		return strings.ReplaceAll(table[1], `"`, "")
	}
	return ""
}

// declareToolbar is the second bar: what of the query is shown, which rows, and what
// can be done with them.
func (p *resultPane) declareToolbar() {
	current := p.current()
	actions := wider("Table Data", "All rows", "Refresh", "Auto", "Add Row", "Delete Row", "Transpose Row", "Commit", "Rollback") + 2*arrowWidth
	p.compact = p.width > 0 && p.width < p.roomForLabels()+actions+wider("Summary", "Chart", "Messages", "Field statistics", "Explain Plan", "Save Results")
	p.tight = p.width > 0 && p.width < roomForActions+actions
	bar := ui.Row().FillWidth().Height(32).Shrink(0).Items(ui.Center).Background(barFill).Draw(func(d *ui.DrawContext) {
		if p.width != d.Rect.Width {
			p.width = d.Rect.Width
			d.Canvas.RequestFrame()
		}
	})
	bar.Children(func() {
		rollBar(p.width, p.roomForIcons()+wider("Table Data", "All rows"), func() {
			ui.Row().FillHeight().PadX(8).Gap(2).Items(ui.Center).Children(func() {
				p.viewButton(tableData, "Table Data", nil, 0, p.err != "" || current != nil && (current.hasRows() || current.Error != ""))
				if p.graph.has(current) {
					p.viewButton(resultGraph, "Graph", &lucide.Network, 0, true)
				}
				p.viewButton(runSummary, "Summary", &lucide.ListChecks, 0, len(p.results) > 0)
				p.viewButton(resultChart, "Chart", &lucide.ChartColumn, 0, !p.showsResponse(current) && p.chart.follow(current))
				messages := 0
				for _, result := range p.results {
					messages += len(result.result.Messages)
				}
				p.viewButton(runMessages, "Messages", &lucide.MessageSquareText, messages, messages > 0)
				if p.showsGrid(current) && current.result.Body != "" {
					ui.Row().Width(1).Height(16).MarginX(4).Background(hairline)
					if textOnlyButton("JSON view").Clicked() {
						p.response.follow(current)
						p.response.open = true
					}
				}
			})
			if !p.showsGrid(current) {
				ui.Spacer()
				ui.Row().FillHeight().PadX(4).Gap(4).Items(ui.Center).Children(p.declareOutputs)
				// A failed statement can be run again, once or from time to time.
				if p.showsFailure(current) {
					ui.Row().Width(1).FillHeight().Background(hairline)
					ui.Row().FillHeight().PadX(4).Gap(4).Items(ui.Center).Children(func() { p.declareActions(current) })
				}
				return
			}
			set := &current.grid.set
			if current.grid.filtersRows() {
				ui.Row().Width(1).FillHeight().Background(hairline)
				ui.Row().FillHeight().PadX(8).Items(ui.Center).Children(func() { declareRowFilter(set) })
				ui.Row().Width(1).FillHeight().Background(hairline)
			}
			current.grid.declareConditions()
			ui.Spacer()
			ui.Row().FillHeight().PadX(4).Gap(4).Items(ui.Center).Children(p.declareOutputs)
			ui.Row().Width(1).FillHeight().Background(hairline)
			ui.Row().FillHeight().PadX(4).Gap(4).Items(ui.Center).Children(func() { p.declareActions(current) })
		})
	})
	rule()
}

// showsFailure reports whether what is shown is why a statement failed. The buttons of
// the web client that act on its rows are left out: they would change nothing here.
func (p *resultPane) showsFailure(current *statementResult) bool {
	return p.view == tableData && p.tab.table == nil && current != nil && current.Error != ""
}

// roomForIcons is how wide the bar is with nothing but icons.
func (p *resultPane) roomForIcons() float32 {
	switch current := p.current(); {
	case !p.showsGrid(current):
		return 260
	case !current.grid.set.editable:
		return 420
	}
	return 500
}

// rollBar declares what is in a bar, which is moved with the wheel where the bar is too
// narrow for it.
func rollBar(width, room float32, content func()) {
	if width == 0 || width >= room {
		content()
		return
	}
	ui.Scroll().FillWidth().FillHeight().WheelSideways().Children(func() {
		ui.Row().Width(room).FillHeight().Items(ui.Center).Children(content)
	})
}

// declareOutputs is what else there is of the statement, at the right side of the bar.
func (p *resultPane) declareOutputs() {
	if current := p.current(); p.showsGrid(current) && len(current.result.Rows) > 0 {
		if p.outputButton("Field statistics", lucide.ChartColumn, ink).Clicked() {
			current.grid.finish()
			p.fields.show(&current.result)
		}
	}
	p.viewButton(explainPlan, "Explain Plan", &lucide.GitBranch, 0, p.plan.has())
	if len(p.response.profile.shards) > 0 {
		p.viewButton(searchProfile, "Profile", &lucide.Gauge, 0, true)
	}
	if len(p.results) > 0 {
		if p.outputButton("Save Results", lucide.Archive, faint(mutedInk, !p.archiving)).Disabled(p.archiving).Clicked() {
			ui.After(func() { p.saveArchive(false) })
		}
		p.declareArchiveMenu()
	}
}

// roomForLabels is how wide the bar has to be to name all of its buttons.
func (p *resultPane) roomForLabels() float32 {
	current := p.current()
	if p.view != tableData || current == nil || !current.grid.set.editable {
		return 900
	}
	if current.grid.set.pending() > 0 {
		return 1490 // for Preview SQL and the count
	}
	return 1400
}

// roomForActions is how wide the bar has to be for the names of the commands.
const roomForActions = 940

// outputButton is a button of the bar that has only its icon when there is little room.
func (p *resultPane) outputButton(label string, icon gfx.Icon, tint gfx.Color) ui.Box {
	if !p.compact {
		return resultButton(label, icon, tint)
	}
	return bareButton(label, icon, tint)
}

// actionButton is a command, which gives up its name last.
func (p *resultPane) actionButton(label string, icon gfx.Icon, tint gfx.Color) ui.Box {
	if !p.tight {
		return resultButton(label, icon, tint)
	}
	return bareButton(label, icon, tint)
}

func bareButton(label string, icon gfx.Icon, tint gfx.Color) ui.Box {
	return ui.ButtonBase(tr(label)).Size(24, 20).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(accent)).Tooltip(tr(label)).
		Children(func() { ui.Icon(icon).Size(14, 14).Color(tint) })
}

func (p *resultPane) viewButton(view paneView, label string, icon *gfx.Icon, count int, enabled bool) {
	button := ui.ButtonBase(tr(label)).Height(20).PadX(8).Gap(6).Shrink(0).Radius(6).Items(ui.Center).Disabled(!enabled)
	named := icon == nil || !p.compact
	if !named {
		button.PadX(5).Tooltip(tr(label))
	}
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
		if named {
			ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(text)
		}
		if named && count > 0 {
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
	trigger := ui.ButtonBase(tr("Filter rows")).Height(20).Shrink(0).Gap(6).Items(ui.Center).Children(func() {
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink.WithAlpha(0.7))
		ui.Icon(ChevronDown).Size(12, 12).Color(mutedInk)
	})
	if trigger.Clicked() {
		*state = !*state
	}
	ui.Menu(trigger, state, func(menu *ui.MenuItems) {
		smallMenu(menu)
		for _, status := range rowStatuses {
			if menu.Item(tr(status.String())).Chosen(status == set.view.status).Clicked() {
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
	if !set.editable && (current.source != nil || current.Error != "") && p.tab.table == nil && !current.ofRequest() && current.Cells == nil {
		ui.Row().Height(20).PadX(6).Radius(6).Border(1, hairline).Background(accent).Items(ui.Center).Children(func() {
			ui.Text(tr("Read-only result")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
		})
	}
	p.declareSideButton(current)
	if p.actionButton("Refresh", lucide.RefreshCcw, faint(ink, idle)).Disabled(!idle).Tooltip(trf("Refresh (%s)", keyWords("Mod+R"))).Clicked() {
		p.refresh()
	}
	p.declareTimer()
	if !set.editable {
		return
	}
	if set.grows() {
		ui.Row().Height(20).Shrink(0).Radius(6).Border(1, hairline).Items(ui.Center).Children(func() {
			add := p.actionButton("Add Row", lucide.Plus, faint(ink, idle)).Disabled(!idle).Tooltip(trf("Add Row (%s)", keyWords("Mod+N")))
			if add.Clicked() {
				view.addRow()
			}
			ui.Row().Width(1).FillHeight().Background(hairline)
			p.declareRowMenu(view, idle)
		})
	}
	p.declareDocumentRows(current, idle)
	rows := view.deletableRows()
	if p.actionButton(deleteLabel(rows), lucide.Trash2, faint(danger, rows > 0)).Disabled(rows == 0).Tooltip(trf("Delete Row (%s)", keyWords("Mod+Delete"))).Clicked() {
		view.finish()
		view.askToDelete(view.targetRows())
	}
	// As in the web client, a table has it in the menu of its cells alone, until its rows
	// are turned.
	if p.tab.table == nil || view.turned.open {
		turn := p.actionButton("Transpose Row", lucide.Rows3, ink)
		if view.turned.open {
			turn.Background(accent)
		}
		if turn.Clicked() {
			view.transpose()
		}
	}
	pending := set.pending()
	if pending > 0 {
		if p.actionButton("Preview SQL", lucide.Eye, skyInk).Clicked() {
			p.togglePreview()
		}
	}
	save, discard, _ := view.saveWords()
	p.declareCommit(save, pending, idle)
	if p.actionButton(discard, lucide.RotateCcw, faint(ink, pending > 0 && idle)).Border(1, hairline).Disabled(pending == 0 || !idle).Clicked() {
		p.rollback()
	}
}

func (p *resultPane) declareCommit(word string, pending int, idle bool) {
	enabled := pending > 0 && idle
	fill := primaryInk
	if !enabled {
		fill.Alpha = 0.5
	}
	commit := ui.ButtonBase(tr(word)).Height(20).Shrink(0).MarginLeft(8).PadX(6).Gap(4).Radius(6).Items(ui.Center).
		Background(fill).Disabled(!enabled).Tooltip(fmt.Sprintf("%s (%s)", tr(word), keyWords("Mod+S"))).Children(func() {
		if pending > 0 {
			ui.Row().Height(14).MinWidth(14).PadX(4).Radius(7).Items(ui.Center).Justify(ui.Center).Background(pendingFill).Children(func() {
				ui.Text(strconv.Itoa(pending)).FontSize(9).Weight(gfx.WeightSemibold).Color(pendingInk)
			})
		} else {
			ui.Icon(lucide.Save).Size(12, 12).Color(onPrimary)
		}
		if !p.tight {
			ui.Text(tr(word)).FontSize(12).Weight(gfx.WeightMedium).Color(onPrimary)
		}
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
