package main

import (
	"fmt"
	"math"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/diagram"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// planLooks are the icon and the color of each kind of work.
var planLooks = map[planKind]struct {
	icon gfx.Icon
	tint gfx.Color
}{
	resultWork:   {lucide.MonitorCheck, gfx.RGB(167, 139, 250)},
	sortWork:     {lucide.ArrowDownWideNarrow, gfx.RGB(56, 189, 248)},
	joinWork:     {lucide.GitMerge, gfx.RGB(244, 114, 182)},
	tableScan:    {lucide.Table2, gfx.RGB(251, 146, 60)},
	indexScan:    {lucide.ListTree, gfx.RGB(52, 211, 153)},
	rowLookup:    {lucide.KeyRound, gfx.RGB(45, 212, 191)},
	storeWork:    {lucide.Layers, gfx.RGB(148, 163, 184)},
	groupWork:    {lucide.Sigma, gfx.RGB(192, 132, 252)},
	exchangeWork: {lucide.Split, gfx.RGB(250, 204, 21)},
	changeWork:   {lucide.Pencil, gfx.RGB(248, 113, 113)},
	otherWork:    {icon: lucide.CircleQuestionMark}, // in the color of quiet text
}

func (k planKind) look() (gfx.Icon, gfx.Color) {
	look := planLooks[k]
	if k == otherWork {
		look.tint = mutedInk
	}
	return look.icon, look.tint
}

// heat is the color of a share of the cost: the line and the chip.
func heat(share float64) (gfx.Color, chip) {
	switch {
	case math.IsNaN(share):
		return mutedInk, unknownHeat
	case share > 0.2:
		return hotLine, hotHeat
	case share >= 0.05:
		return warmLine, warmHeat
	}
	return coolLine, coolHeat
}

func (p *planPane) declareCanvas() {
	chosen, ok := p.diagram.Chosen()
	if !ok {
		chosen = p.placed.hottest()
	}
	ui.Row().Fill().Children(func() {
		ui.Column().Basis(0).Grow(1).FillHeight().Children(func() {
			p.declareZoom()
			grid := hairline
			grid.Alpha *= 0.7
			p.diagram.View(diagram.Spec{
				Label: "Explain Plan", Nodes: p.placed.nodes, Edges: p.placed.edges, Margin: planMargin,
				Grid: 28, GridColor: grid, EdgeColor: mutedInk.WithAlpha(mutedInk.Alpha * 0.7),
				Content: p.declareNode,
				Node: func(i int, zoom float32, box ui.Box) {
					box.Radius(10*zoom).Background(raised).Border(zoom, hairline).Hover(ui.Look{}.Shadow(gfx.ShadowMD))
					if i == chosen {
						box.Border(zoom, ring).Ring(2*zoom, ring.WithAlpha(0.3))
					}
				},
			}).FillWidth().Basis(0).Grow(1)
			p.declareLegend()
		})
		ui.Row().Width(1).FillHeight().Background(hairline).Shrink(0)
		ui.Column().Width(287).Shrink(0).FillHeight().Children(func() {
			if len(p.placed.places) == 0 { // a plan that is only text, as that of DuckDB
				centered("Select a node")
				return
			}
			p.declareInspector(&p.placed.places[chosen])
		})
	})
}

func (p *planPane) declareZoom() {
	ui.Row().FillWidth().Height(31).Shrink(0).PadX(8).Gap(4).Items(ui.Center).Children(func() {
		ui.Spacer()
		tool := func(label string, icon gfx.Icon) bool {
			return ui.ButtonBase(tr(label)).Size(26, 24).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(accent)).Tooltip(tr(label)).
				Children(func() { ui.Icon(icon).Size(12, 12).Color(ink) }).Clicked()
		}
		if tool("Zoom out", lucide.ZoomOut) {
			p.diagram.ZoomBy(-0.15)
		}
		if tool("Fit", lucide.Maximize2) {
			p.diagram.Fit()
		}
		if tool("Zoom in", lucide.ZoomIn) {
			p.diagram.ZoomBy(0.15)
		}
		ui.Text(fmt.Sprintf("%.0f%%", p.diagram.Zoom()*100)).FontSize(11).Mono().Color(mutedInk).Width(40).MarginLeft(4).TextEnd()
	})
	rule()
}

// declareNode is what the diagram shows in a box, in lengths multiplied by zoom.
func (p *planPane) declareNode(i int, zoom float32) {
	place := &p.placed.places[i]
	line, share := heat(place.share)
	small := func(text string) ui.Box {
		return ui.Text(text).FontSize(10 * zoom).Mono().Color(mutedInk)
	}
	ui.Row().Fill().Clip().Radius(10 * zoom).Children(func() {
		ui.Row().Width(3 * zoom).FillHeight().Shrink(0).Background(line)
		ui.Column().Basis(0).Grow(1).PadSides(6*zoom, 10*zoom, 6*zoom, 9*zoom).Gap(4 * zoom).Items(ui.Start).Children(func() {
			ui.Row().FillWidth().Height(20 * zoom).Gap(6 * zoom).Items(ui.Center).Children(func() {
				planIcon(place.kind, 20*zoom, 12*zoom)
				ui.Text(place.Type).FontSize(12 * zoom).Weight(gfx.WeightSemibold).Color(ink).Basis(0).Grow(1).Ellipsis()
				if text := sharePercent(place.share); text != "" {
					ui.Row().Height(15 * zoom).PadX(4 * zoom).Shrink(0).Radius(4).Background(share.fill).Items(ui.Center).Children(func() {
						ui.Text(text).FontSize(10 * zoom).Mono().Weight(gfx.WeightSemibold).Color(share.ink)
					})
				}
			})
			ui.Row().FillWidth().Height(15 * zoom).Gap(6 * zoom).Items(ui.Center).Children(func() {
				small(place.Relation).Shrink(1).Ellipsis()
				if place.Index != "" {
					small("[" + place.Index + "]").Color(planLooks[indexScan].tint).Shrink(1).Ellipsis()
				}
			})
			ui.Row().FillWidth().Height(15 * zoom).Gap(6 * zoom).Items(ui.Center).Children(func() {
				small(trf("Est. rows %s", shortRows(place.rows))).Shrink(1).Ellipsis()
				ui.Spacer()
				if off := place.off(); off != "" {
					small(off).Weight(gfx.WeightSemibold).Color(amberInk).Shrink(0)
				}
			})
		})
	})
}

func planIcon(kind planKind, size, icon float32) {
	shape, tint := kind.look()
	ui.Row().Size(size, size).Shrink(0).Radius(4).Center().Background(tint.WithAlpha(tint.Alpha * 0.18)).Children(func() {
		ui.Icon(shape).Size(icon, icon).Color(tint)
	})
}

func (p *planPane) declareLegend() {
	rule()
	ui.Row().FillWidth().Height(25).Shrink(0).PadX(12).Gap(12).Items(ui.Center).Children(func() {
		word := func(text string) ui.Box { return ui.Text(tr(text)).FontSize(11).Color(mutedInk).Shrink(0) }
		word("Heat = % of total cost")
		for i, mark := range []gfx.Color{coolLine, warmLine, hotLine} {
			ui.KeyInt(i)
			ui.Row().Shrink(0).Gap(4).Items(ui.Center).Children(func() {
				ui.Row().Size(8, 8).Radius(2).Background(mark)
				word([]string{"< 5%", "5–20%", "> 20%"}[i])
			})
		}
		word("Edge width = rows").MarginLeft(8)
	})
}

// declareInspector tells about one node beside the diagram.
func (p *planPane) declareInspector(place *planPlace) {
	ui.Scroll().Fill().Children(func() {
		ui.Column().FillWidth().Pad(12).Gap(8).Children(func() {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				planIcon(place.kind, 24, 14)
				ui.Text(place.Type).FontSize(14).Weight(gfx.WeightSemibold).Basis(0).Grow(1).Ellipsis()
			})
			source := place.Relation
			if place.Index != "" {
				source += " [" + place.Index + "]"
			}
			if source != "" {
				ui.Text(source).FontSize(11).LineHeight(16).Mono().Color(mutedInk).Ellipsis()
			}
		})
		rule()
		line, _ := heat(place.share)
		known := func(text string) string {
			if text == "" {
				return "—"
			}
			return text
		}
		actual := ink
		if place.off() != "" {
			actual = amberInk
		}
		facts := []struct {
			name, text string
			tint       gfx.Color
		}{
			{"Cost share", known(sharePercent(place.share)), line}, {"Cost", known(place.Cost), ink},
			{"Est. rows", shortRows(place.rows), ink}, {"Actual rows", shortRows(place.actual), actual},
		}
		for row := range 2 {
			ui.KeyInt(row)
			ui.Row().FillWidth().Height(47).Children(func() {
				for i, fact := range facts[2*row : 2*row+2] {
					if i == 1 {
						ui.Row().Width(1).FillHeight().Background(hairline).Shrink(0)
					}
					ui.KeyInt(i)
					ui.Column().Basis(0).Grow(1).Pad(8).Children(func() {
						ui.Text(strings.ToUpper(tr(fact.name))).FontSize(10).LineHeight(15).Color(mutedInk)
						ui.Text(fact.text).FontSize(12).LineHeight(16).Mono().Weight(gfx.WeightSemibold).Color(fact.tint).Ellipsis()
					})
				}
			})
			rule()
		}
		if details := place.details(); len(details) > 0 {
			ui.TextSelectionArea(&p.details).FillWidth().Pad(12).Children(func() {
				ui.Text(strings.ToUpper(tr("Details"))).FontSize(10).LineHeight(15).Color(mutedInk).MarginBottom(8)
				detailLines(details, func(text ui.Box) ui.Box { return text.Mono().Color(mutedInk).FillWidth() }, 11, 20)
			})
		}
	})
}
