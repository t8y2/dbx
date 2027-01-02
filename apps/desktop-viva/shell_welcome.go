package main

import (
	"strconv"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// declareWelcome is the page shown while no tab is open.
func (w *workspace) declareWelcome() {
	ui.Scroll().Basis(0).Grow(1).FillWidth().Background(paper).Children(func() {
		ui.Column().FillWidth().MaxWidth(1024).Self(ui.Center).Grow(1).Shrink(0).Justify(ui.Center).PadX(32).PadY(40).Gap(24).Children(func() {
			w.declareCounts()
			// As in the web client, the two cards are below each other in a window narrower
			// than 1024.
			narrow := ui.PageBounds().Width < 1024
			cards := ui.Row().Items(ui.Stretch)
			if narrow {
				cards = ui.Column()
			}
			cards.FillWidth().Shrink(0).Gap(16).Children(func() {
				quick, actions := w.declareQuickStart(), w.declareStartActions()
				if narrow {
					quick.FillWidth().Shrink(0)
					actions.FillWidth().Shrink(0)
				} else {
					quick.Basis(0).Grow(1.2).Shrink(1)
					actions.Basis(0).Grow(0.8).Shrink(1)
				}
			})
			w.declareUsedQueries()
			declareAgentHint()
		})
	})
}

func (w *workspace) declareCounts() {
	types, connected := map[string]bool{}, 0
	for _, root := range w.sidebar.contents.roots {
		if w.sidebar.connected(root) {
			connected++
		}
	}
	for _, c := range w.connections {
		types[c.DatabaseType] = true
	}
	ui.Row().FillWidth().Gap(12).Children(func() {
		for _, count := range []struct {
			label string
			icon  gfx.Icon
			n     int
		}{{"Connections", lucide.Database, len(w.connections)}, {"Connected", lucide.ShieldCheck, connected}, {"Database Types", lucide.Sparkles, len(types)}} {
			startCard().Basis(0).Grow(1).PadX(16).PadY(12).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
				ui.Row().Height(16).Gap(8).Items(ui.Center).Children(func() {
					ui.Icon(count.icon).Size(14, 14).Color(mutedInk)
					ui.Text(tr(count.label)).FontSize(12).Color(mutedInk).MinWidth(0).Ellipsis()
				})
				ui.Text(strconv.Itoa(count.n)).FontSize(24).LineHeight(32).Weight(gfx.WeightSemibold).Color(ink).MarginTop(8)
			})
		}
	})
}

func startCard() ui.Box {
	return ui.Column().Radius(10).Border(1, hairline)
}

func cardTitle(title string) {
	ui.Row().FillWidth().Height(44).Shrink(0).PadX(16).Items(ui.Center).Children(func() {
		ui.Text(title).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
	})
	ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
}

// declareQuickStart lists the first connections, each of which opens a query.
func (w *workspace) declareQuickStart() ui.Box {
	return startCard().Children(func() {
		cardTitle(tr("Quick Start"))
		if len(w.connections) == 0 {
			ui.Text(tr("No connections yet")).FontSize(14).Color(mutedInk).MarginSides(32, 16, 32, 16)
		}
		for i := range w.connections[:min(len(w.connections), 5)] {
			c := &w.connections[i]
			if i > 0 {
				ui.Slot().FillWidth().Height(1).Background(hairline)
			}
			ui.Key(c.ID)
			row := ui.ButtonBase(c.Name).Justify(ui.Start).FillWidth().Height(60).Shrink(0).PadX(16).Gap(12).Items(ui.Center).
				Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4))).Focus(focusLook())
			row.Children(func() {
				brandImage(c.brand(), 16)
				color, ok := parseColor(c.Color)
				if !ok {
					color = gfx.RGB(0x9c, 0xa3, 0xaf)
				}
				ui.Slot().Size(4, 20).Radius(2).Background(color)
				ui.Column().Basis(0).Grow(1).Children(func() {
					ui.Text(c.Name).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
					ui.Text(c.subtitle()).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
				})
				ui.Icon(lucide.FilePlus2).Size(16, 16).Color(mutedInk)
			})
			if row.Clicked() {
				w.openConnectionQuery(c)
			}
		}
	})
}

func (w *workspace) declareStartActions() ui.Box {
	return startCard().Children(func() {
		cardTitle(trIn("welcome.shortcuts", "Shortcuts"))
		ui.Column().FillWidth().Pad(8).Gap(4).Children(func() {
			if startAction("New Connection", lucide.Plus) {
				w.newConnection()
			}
			if len(w.connections) > 0 && startAction("New Query", lucide.FilePlus2) {
				w.newQuery()
			}
			if startAction("History", lucide.History) {
				ui.After(func() { w.openDock(historyDock) })
			}
			if startAction("Import Connections", lucide.Download) {
				ui.After(w.importConnections)
			}
			ui.Row().FillWidth().MarginTop(8).PadX(12).PadY(8).Gap(8).Radius(6).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
				ui.Icon(lucide.Search).Size(14, 14).Color(mutedInk).MarginTop(3)
				ui.Wrap(tr("You can also expand connections on the left and right-click databases or tables for more actions.")).
					FontSize(12).LineHeight(20).Color(mutedInk).Basis(0).Grow(1)
			})
		})
	})
}

func startAction(label string, icon gfx.Icon) bool {
	action := ui.ButtonBase(tr(label)).Justify(ui.Start).FillWidth().Height(36).PadX(12).Gap(8).Items(ui.Center).Radius(6).
		Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.5))).Focus(focusLook())
	action.Children(func() {
		ui.Icon(icon).Size(16, 16).Color(ink)
		ui.Text(tr(label)).FontSize(14).Color(ink)
	})
	return action.Clicked()
}

func declareAgentHint() {
	startCard().FillWidth().Row().PadX(20).PadY(16).Gap(12).Background(muted.WithAlpha(muted.Alpha * 0.1)).Children(func() {
		ui.Icon(lucide.Sparkles).Size(16, 16).Color(mutedInk).MarginTop(2)
		ui.Column().Basis(0).Grow(1).Children(func() {
			ui.Text(tr("AI Agent Integration")).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
			ui.Wrap(tr("Beyond the built-in AI assistant, you can also use Claude Code, Cursor, and other coding agents to query your databases via MCP.")).
				FontSize(12).LineHeight(20).Color(mutedInk).FillWidth().MarginTop(4)
			ui.Row().Gap(8).MarginTop(8).Items(ui.Center).Children(func() {
				ui.Row().Height(20).PadX(8).Items(ui.Center).Radius(6).Background(muted).Children(func() {
					ui.Text(tr("npx @dbx-app/mcp-server")).FontSize(11).Mono().Color(ink)
				})
				learn := ui.ButtonBase(tr("Learn more")).Focus(focusLook()).Children(func() {
					ui.Text(tr("Learn more")).FontSize(12).Color(primaryInk)
				})
				if learn.Clicked() {
					_ = app.OpenURL("https://dbxio.com/cn/docs/mcp")
				}
			})
		})
	})
}
