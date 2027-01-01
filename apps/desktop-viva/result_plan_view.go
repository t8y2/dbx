package main

import (
	"fmt"
	"math"
	"regexp"
	"strings"

	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// chip is a small colored word: its ground and its text.
type chip struct{ fill, ink gfx.Color }

// How much of the cost a node has, from nothing known to a lot.
var (
	planInk                  gfx.Color // of the button in the editor's bar
	unknownHeat, coolHeat    chip
	warmHeat, hotHeat        chip
	coolLine, warmLine       = gfx.RGB(34, 197, 94), gfx.RGB(245, 158, 11)
	hotLine                  = gfx.RGB(239, 68, 68)
	planChipFill, segmentsBg gfx.Color
	analyzeInk               gfx.Color
)

var _ = themed(func(pick shades) {
	planInk = pick(gfx.RGB(127, 34, 254), gfx.RGB(196, 180, 255))
	analyzeInk = pick(gfx.RGB(0, 166, 62), gfx.RGB(123, 241, 168))
	unknownHeat = chip{muted, mutedInk}
	coolHeat = chip{pick(gfx.RGB(220, 252, 231), gfx.RGBA(13, 84, 43, 0.3)), pick(gfx.RGB(0, 130, 54), gfx.RGB(123, 241, 168))}
	warmHeat = chip{pick(gfx.RGB(254, 243, 198), gfx.RGBA(123, 51, 6, 0.3)), pick(gfx.RGB(187, 77, 0), gfx.RGB(255, 210, 48))}
	hotHeat = chip{pick(gfx.RGB(255, 226, 226), gfx.RGBA(130, 24, 26, 0.3)), pick(gfx.RGB(193, 0, 7), gfx.RGB(255, 162, 162))}
	planChipFill, segmentsBg = muted, muted.WithAlpha(muted.Alpha*0.4).Over(paper)
})

// planTool is a button of the plan's bar, 24 high.
func planTool(label string, icon gfx.Icon, tint gfx.Color) ui.Box {
	return ui.ButtonBase(tr(label)).Height(24).Shrink(0).PadX(9).Gap(4).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Children(func() {
		ui.Icon(icon).Size(14, 14).Color(tint)
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(tint)
	})
}

func (p *resultPane) declarePlan() {
	plan := &p.plan
	drawn, tabular := len(plan.Nodes) > 0 || plan.Raw != "", plan.Table != nil || plan.TableError != ""
	ui.Row().FillWidth().Height(35).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Children(func() {
		ui.Row().Height(22).Shrink(0).PadX(8).Gap(4).Radius(6).Border(1, hairline).Background(planChipFill).Items(ui.Center).Children(func() {
			ui.Icon(lucide.GitBranch).Size(14, 14).Color(ink)
			ui.Text(tr("Explain Plan")).FontSize(12).Weight(gfx.WeightMedium)
		})
		if drawn || tabular {
			about := strings.ToUpper(plan.database)
			if drawn {
				about += trf(" · %d nodes", len(plan.rows))
			}
			ui.Text(about).FontSize(12).Color(mutedInk).Shrink(0)
		}
		if plan.measured && drawn {
			ui.Row().Height(19).Shrink(0).MarginLeft(4).PadX(6).Radius(4).Background(coolHeat.fill).Items(ui.Center).Children(func() {
				ui.Text(tr("ANALYZE")).FontSize(10).Weight(gfx.WeightSemibold).Color(coolHeat.ink)
			})
		}
		ui.Spacer()
		if drawn {
			on := len(plan.Nodes) > 0
			button := planTool("Export", lucide.Download, faint(ink, on)).Disabled(!on)
			if button.Clicked() {
				plan.export = !plan.export
			}
			ui.Menu(button, &plan.export, func(menu *ui.MenuItems) {
				menu.Align(ui.End)
				for _, format := range planFormats {
					if menu.Item(tr(format.label)).Clicked() {
						ui.After(func() { plan.save(p.tab, format) })
					}
				}
			})
		}
		if !drawn && !tabular {
			return
		}
		ui.Row().Height(30).Shrink(0).Pad(2).Radius(6).Border(1, hairline).Background(segmentsBg).Children(func() {
			segment := func(view planView, label string, icon gfx.Icon) {
				button := planTool(label, icon, ink)
				if plan.view == view {
					button.Background(muted)
				}
				if button.Clicked() {
					plan.view = view
				}
			}
			if drawn {
				segment(planCanvas, trIn("explain.canvas", "Canvas"), lucide.Workflow)
				segment(planTree, "Tree", lucide.GitBranch)
				segment(planSummary, "Summary", lucide.Table2)
				if plan.JSON {
					segment(planRaw, "JSON", lucide.Braces)
				} else {
					segment(planRaw, "TEXT", lucide.FileText)
				}
			}
			if tabular {
				segment(planTable, trIn("explain.standardTable", "Table"), lucide.Table2)
			}
		})
	})
	rule()
	ui.Column().FillWidth().Basis(0).Grow(1).Children(func() {
		switch {
		case plan.loading:
			centered("Reading explain plan...")
		case plan.view == planTable && plan.TableError != "":
			plan.declareProblem(plan.TableError)
		case plan.view == planTable && plan.Table != nil:
			plan.declareTable()
		case plan.Error != "":
			plan.declareProblem(plan.Error)
		case !drawn:
			centered("No explain plan")
		case plan.view == planCanvas:
			plan.declareCanvas()
		case plan.view == planTree:
			plan.declareTree()
		case plan.view == planSummary:
			plan.declareSummary()
		default:
			plan.declareRaw(p)
		}
	})
}

func centered(message string) {
	ui.Column().Fill().Items(ui.Center).Justify(ui.Center).Children(func() {
		ui.Text(tr(message)).FontSize(14).Color(mutedInk)
	})
}

func (p *planPane) declareProblem(message string) {
	ui.Column().Fill().Pad(12).Items(ui.Center).Justify(ui.Center).Children(func() {
		ui.Row().MaxWidth(576).PadX(12).PadY(8).Gap(8).Items(ui.Start).Radius(6).Border(1, errorLine).Background(danger.WithAlpha(0.05)).Children(func() {
			ui.Icon(lucide.CircleAlert).Size(16, 16).Color(danger).MarginTop(2)
			ui.TextSelectionArea(&p.details).Shrink(1).Children(func() { ui.Wrap(message).FontSize(14).LineHeight(20).Color(danger) })
		})
	})
}

// declareTree shows the nodes as lines that fold, each with the first of its details.
func (p *planPane) declareTree() {
	ui.Scroll().Fill().Children(func() {
		ui.Column().FillWidth().Items(ui.Center).Children(func() {
			ui.Column().FillWidth().MaxWidth(1024).Pad(8).Gap(1).Children(func() {
				for i, node := range p.Nodes {
					ui.KeyInt(i)
					p.declareBranch(node)
				}
			})
		})
	})
}

func (p *planPane) declareBranch(node *planNode) {
	folded := p.folded[node]
	ui.Column().FillWidth().Gap(1).Children(func() {
		p.declareTreeRow(node, folded)
		if len(node.Children) == 0 || folded {
			return
		}
		ui.Row().FillWidth().PadLeft(12).Children(func() {
			ui.Row().Width(1).FillHeight().Background(hairline).Shrink(0)
			ui.Column().Basis(0).Grow(1).PadLeft(8).Gap(1).Children(func() {
				for i, child := range node.Children {
					ui.KeyInt(i)
					p.declareBranch(child)
				}
			})
		})
	})
}

func (p *planPane) declareTreeRow(node *planNode, folded bool) {
	soft := ink.WithAlpha(ink.Alpha * 0.8)
	ui.Row().FillWidth().Height(30).PadX(8).Gap(4).Items(ui.Center).Radius(6).Border(1, hairline).Background(paper).Children(func() {
		if len(node.Children) > 0 {
			icon := ChevronDown
			if folded {
				icon = lucide.ChevronRight
			}
			fold := ui.ButtonBase(node.Title).Size(20, 20).MarginLeft(-4).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(accent)).
				Children(func() { ui.Icon(icon).Size(12, 12).Color(soft) })
			if fold.Clicked() {
				if p.folded == nil {
					p.folded = map[*planNode]bool{}
				}
				p.folded[node] = !folded
			}
		} else {
			ui.Row().Size(20, 20).Shrink(0)
		}
		ui.Row().Height(20).PadX(4).Shrink(0).Radius(4).Background(muted).Items(ui.Center).Children(func() {
			ui.Text(node.Type).FontSize(12).Weight(gfx.WeightMedium)
		})
		word := func(text string, tint gfx.Color) ui.Box {
			return ui.Text(tr(text)).FontSize(12).FontFace(gridFace).Color(tint).Shrink(0)
		}
		if node.Relation != "" {
			ui.Text(node.Relation).FontSize(12).MaxWidth(120).Shrink(0).Ellipsis()
		}
		if node.Index != "" {
			ui.Text("[" + node.Index + "]").FontSize(12).Weight(gfx.WeightMedium).Color(soft).Shrink(0)
		}
		if node.Cost != "" {
			word(fmt.Sprintf("c:%s", node.Cost), soft)
		}
		if node.Rows != "" {
			word(fmt.Sprintf("e:%s", node.Rows), soft)
		}
		if actual := node.detail("Actual Rows"); actual != "" {
			text := fmt.Sprintf("a:%s", actual)
			if share := readPlanNumber(actual) / readPlanNumber(node.Rows) * 100; actual != node.Rows && !math.IsNaN(share) && !math.IsInf(share, 0) {
				text += fmt.Sprintf("(%.0f%%)", math.Round(share))
			}
			word(text, ink).Weight(gfx.WeightSemibold)
		}
		details := node.details()
		ui.Row().Basis(0).Grow(1).MarginLeft(4).Gap(8).Items(ui.Center).Children(func() {
			shown := 0
			for _, d := range details {
				if d.name == "Actual Rows" || shown == 2 {
					continue
				}
				shown++
				ui.KeyInt(shown)
				ui.Row().Basis(0).Grow(1).Gap(3).Children(func() {
					if d.name != "" {
						ui.Text(d.name + ":").FontSize(12).Weight(gfx.WeightMedium).Shrink(0)
					}
					ui.Text(d.text).FontSize(12).Color(soft).Shrink(1).Ellipsis()
				})
			}
		})
		if len(details) > 0 {
			p.declareDetails(node, details)
		}
	})
}

func (p *planPane) declareDetails(node *planNode, details []planDetail) {
	soft := ink.WithAlpha(ink.Alpha * 0.8)
	button := ui.ButtonBase(tr("Details")).Height(20).Shrink(0).PadX(6).Gap(4).Radius(6).Border(1, hairline).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Children(func() {
		ui.Icon(lucide.Info).Size(12, 12).Color(soft)
		ui.Text(tr("Details")).FontSize(11).Color(soft)
	})
	if button.Clicked() {
		p.open = node
	}
	open := p.open == node
	ui.Popover(button, &open, ui.PopoverSpec{Width: 512, Align: ui.End, Padding: 1}, func() {
		ui.Scroll().FillWidth().MaxHeight(384).Children(func() {
			ui.TextSelectionArea(&p.details).FillWidth().Pad(12).Children(func() { detailLines(details, ui.Box.FillWidth, 12, 20) })
		})
	})
	if !open && p.open == node {
		p.open = nil
	}
}

// detailLines lists details one under the other, with their names above them.
func detailLines(details []planDetail, style func(ui.Box) ui.Box, size, line float32) {
	for i, d := range details {
		ui.KeyInt(i)
		ui.Column().FillWidth().Gap(4).PadTop(min(float32(i)*8, 8)).PadBottom(8).Children(func() {
			if d.name != "" {
				ui.Text(d.name).FontSize(11).Weight(gfx.WeightMedium)
			}
			style(ui.Wrap(d.text).FontSize(size).LineHeight(line).OverflowWrap(ui.OverflowWrapAnywhere))
		})
		if i+1 < len(details) {
			rule()
		}
	}
}

func (p *planPane) declareSummary() {
	cells := make([][]string, len(p.rows))
	for i, row := range p.rows {
		cells[i] = row.cells()
	}
	headings := make([]string, len(planColumns))
	for i, name := range planColumns {
		headings[i] = tr(name)
	}
	plainTable(headings, cells, func(row, column int, text ui.Box) {
		switch column {
		case 0:
			text.Weight(gfx.WeightMedium).Color(ink).MarginLeft(float32(p.rows[row].depth) * 18)
		case 3, 4:
			text.Color(ink)
		}
	}, func(row, column int) float32 {
		if column == 0 {
			return float32(p.rows[row].depth) * 18
		}
		return 0
	})
}

func (p *planPane) declareTable() {
	cells := make([][]string, len(p.Table.Rows))
	for i, row := range p.Table.Rows {
		for _, v := range row {
			cells[i] = append(cells[i], v.String())
		}
	}
	plainTable(p.Table.Columns, cells, nil, nil)
}

// plainTable shows rows in a frame, as wide as the place it is in. The last column takes
// several lines when there is too little room. style changes the look of a cell, and
// indent is the room before it.
func plainTable(columns []string, rows [][]string, style func(row, column int, text ui.Box), indent func(row, column int) float32) {
	canvas := ui.Canvas()
	widths, sum := make([]float32, len(columns)), float32(0)
	for i, title := range columns {
		widths[i] = canvas.TextWidthWeight(title, 12, gfx.WeightMedium)
		for j, row := range rows {
			width := canvas.TextWidthWeight(row[i], 12, gfx.WeightMedium)
			if indent != nil {
				width += indent(j, i)
			}
			widths[i] = max(widths[i], width)
		}
		widths[i] += 17
		sum += widths[i]
	}
	area := ui.Scroll().Fill()
	if room := area.ScrollState().ViewportWidth - 26; room > 0 {
		last := len(widths) - 1
		if sum < room {
			for i := range widths {
				widths[i] *= room / sum
			}
		} else if len(widths) > 0 {
			widths[last] = max(widths[last]-(sum-room), 160)
		}
	}
	area.Children(func() {
		ui.Column().FillWidth().Pad(12).Children(func() {
			ui.Column().FillWidth().Radius(6).Border(1, hairline).Clip().Children(func() {
				line := func(row int, cells []string) ui.Box {
					return ui.Row().FillWidth().Items(ui.Center).Children(func() {
						for i, cell := range cells {
							ui.KeyInt(i)
							ui.Row().Width(widths[i]).Shrink(0).PadX(8).PadY(6).Children(func() {
								text := ui.Wrap(cell).FontSize(12).LineHeight(16).FontFace(gridFace).Color(mutedInk).FillWidth()
								if row < 0 {
									text.Weight(gfx.WeightMedium)
								} else if style != nil {
									style(row, i, text)
								}
							})
						}
					})
				}
				line(-1, columns).Background(muted.WithAlpha(muted.Alpha * 0.7))
				for i, row := range rows {
					ui.KeyInt(i)
					ui.Column().FillWidth().Children(func() {
						rule()
						line(i, row)
					})
				}
			})
		})
	})
}

func (p *planPane) declareRaw(pane *resultPane) {
	ui.Stack().Fill().Pad(12).Children(func() {
		ui.Column().Fill().Radius(6).Border(1, hairline).Background(barFill).Clip().Children(func() {
			if p.JSON {
				p.text.declare("JSON", p.Raw).FillWidth().Basis(0).Grow(1)
				return
			}
			ui.Scroll().Sideways().Scrollbars().Fill().Children(func() {
				ui.TextSelectionArea(&p.details).Pad(12).Children(func() { ui.Paragraph(p.Raw, 0).FontSize(12).Mono().LineHeight(19.5) })
			})
		})
		label := "Copy TEXT"
		if p.JSON {
			label = "Copy JSON"
		}
		page := ui.CurrentPage()
		if planTool(label, lucide.Copy, ink).Absolute().Top(20).Right(27).Border(1, hairline).Background(paper).Clicked() {
			_ = page.WriteClipboardText(p.Raw)
			pane.say(tr("Copied"))
		}
	})
}

// jsonView shows JSON in the colors of the editor, with the numbers of its lines.
type jsonView struct {
	sqlView
	style components.CodeEditorStyle
	folds jsonFolding
}

var jsonGutter = components.CodeEditorGutter{LineNumberPadding: 8, Fold: 16, FoldLast: true}

func (v *jsonView) declare(label, text string) ui.Box {
	v.style = codeStyle
	v.style.Background, v.style.CurrentLine, v.style.ScrollPastEnd = barFill, muted.WithAlpha(muted.Alpha*0.5), false
	box := v.show(label, text, components.CodeEditorSnapshot{
		FontSize: 13, TabWidth: 2, Style: &v.style, HighlightLine: highlightJSON, Gutter: &jsonGutter,
		LineNumbers: true, FoldGutter: true, CurrentLine: true, ScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown,
	})
	if v.view.Pointer == nil {
		v.view.Pointer = func(event gfx.PointerEvent) gfx.EventResult { return v.folds.press(&v.view, event) }
	}
	v.folds.present(&v.view, v.document)
	return box
}

var jsonParts = regexp.MustCompile(`("(?:[^"\\]|\\.)*"\s*:)|("(?:[^"\\]|\\.)*")|(-?\d[\d.eE+-]*)|(true|false|null)`)

// highlightJSON colors a line of JSON laid out in lines, where nothing goes on in the next.
func highlightJSON(_ string, _ int, line string, runs []components.CodeEditorRun) []components.CodeEditorRun {
	for _, run := range jsonRuns(line) {
		runs = append(runs, components.CodeEditorRun{Start: run.start, End: run.end, Color: codeColors[run.ink]})
	}
	return runs
}

type jsonRun struct {
	start, end int
	ink        codeInk
}

func jsonRuns(line string) (runs []jsonRun) {
	for _, at := range jsonParts.FindAllStringSubmatchIndex(line, -1) {
		for i, ink := range []codeInk{identifierInk, stringInk, numberInk, builtinInk} {
			start, end := at[2*i+2], at[2*i+3]
			if start < 0 {
				continue
			}
			if ink == identifierInk {
				end = start + strings.LastIndexByte(line[start:end], '"') + 1
			}
			runs = append(runs, jsonRun{start, end, ink})
		}
	}
	return runs
}
