package main

import (
	"fmt"
	"slices"
	"strconv"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/diagram"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// layerColors are LAYER_COLORS of the web client.
var layerColors = []string{"#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899", "#06b6d4", "#84cc16"}

func (l diagramLayer) tint() gfx.Color {
	n, _ := strconv.ParseUint(layerColors[l.Color%len(layerColors)][1:], 16, 32) // all of them are valid
	return gfx.RGB(uint8(n>>16), uint8(n>>8), uint8(n))
}

func (w *workspace) declareDiagram() {
	d := &w.diagram
	if !d.open {
		return
	}
	page := ui.PageBounds()
	width, height := page.Width*0.94, page.Height*0.9
	if d.full {
		width, height = page.Width, page.Height
	}
	icon := lucide.Workflow
	dismissed, closed := dialog{title: "Relationship Diagram", icon: &icon, calm: true, width: width, height: height}.declare(func() {
		ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).MarginSides(0, -16, 0, -16).Children(func() {
			d.declareToolbar(w)
			rule()
			d.declareBody(w)
		})
	}, nil)
	before := d.place.at
	d.place.follow(w, func() { d.whole = false; d.choosePlace(w) })
	if d.place.at != before { // another connection or database
		d.focus, d.unfocused = nil, false
	}
	if text := d.search.Text(); text != d.searched.Text() {
		d.searched.SetText(text)
		d.arrange()
	}
	switch {
	case closed:
		d.close()
	case dismissed && (d.panels.model || d.selected()):
		d.view.Unchoose()
		d.panels.model = false
	case dismissed:
		d.close()
	}
}

// selected reports whether a table or a relation is chosen.
func (d *schemaDiagram) selected() bool {
	_, table := d.view.Chosen()
	_, relation := d.view.ChosenEdge()
	return table || relation
}

const wholeDatabase = "Entire database (All schemas)"

func (d *schemaDiagram) declareToolbar(w *workspace) {
	at := &d.place.at
	idle, some := !d.loading, len(d.tables) > 0
	tool := func(label string, icon gfx.Icon, on, enabled bool) bool {
		button := outlined(resultButton(label, icon, faint(ink, enabled))).Disabled(!enabled)
		if on {
			button.Background(primaryInk.WithAlpha(0.1)).Border(1, primaryInk)
		}
		return button.Clicked()
	}
	quiet := func(label string, icon gfx.Icon, enabled bool) ui.Box {
		return ui.ButtonBase(label).Size(28, 28).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(accent)).Tooltip(label).Disabled(!enabled).
			Children(func() { ui.Icon(icon).Size(16, 16).Color(faint(ink, enabled)) })
	}
	count := func(text string) {
		ui.Row().Height(22).Shrink(0).PadX(8).Radius(11).Items(ui.Center).Background(muted).Children(func() {
			ui.Text(text).FontSize(12).Weight(gfx.WeightMedium)
		})
	}
	ui.Flow().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Center).Children(func() {
		ui.Row().Width(190).Children(func() {
			w.connectionChoice("Select connection", &at.ConnectionID, (*connection).hasTables)
		})
		ui.Row().Width(150).Children(func() {
			choice("Select database", "Select database", &at.Database, d.place.databases, itself).Disabled(len(d.place.databases) == 0)
		})
		if schemas := d.place.schemas; len(schemas) > 0 {
			chosen := at.Schema
			if d.whole {
				chosen = wholeDatabase
			}
			before := chosen
			ui.Row().Width(170).Children(func() {
				choice("Select schema", "Select schema", &chosen, append([]string{wholeDatabase}, schemas...), itself)
			})
			if chosen != before {
				if d.whole = chosen == wholeDatabase; !d.whole {
					at.Schema = chosen
				}
				d.place.shown, d.focus, d.unfocused = *at, nil, false
				d.read(w)
			}
		}
		ui.TextField(&d.search, "Search tables, columns, keys...", "Search tables, columns, keys...").Icon(lucide.Search).Width(220).Height(32).FontSize(12)
		if tool("Model Relationships", lucide.Link2, d.panels.model, some) {
			d.panels.model = !d.panels.model
			d.view.Unchoose()
		}
		if tool("Layers", lucide.Layers, d.panels.layers, true) {
			d.panels.layers = !d.panels.layers
		}
		if tool("Auto Layout", lucide.LayoutGrid, false, len(d.nodes) > 0) {
			d.change(w, d.layOut)
			d.view.Fit()
		}
		if tool("Copy SQL", lucide.Copy, false, len(d.relations) > 0) {
			d.copyJoins(w)
		}
		if len(d.focus) > 0 && some {
			label := "All Tables"
			if d.unfocused {
				label = "Related Tables"
			}
			if tool(label, lucide.Table2, false, idle) {
				d.unfocused = !d.unfocused
				d.arrange()
				d.view.Fit()
			}
		}
		count(fmt.Sprintf("%d tables", len(d.nodes)))
		count(fmt.Sprintf("%d relationships", len(d.relations)))
		if d.matches > 0 {
			count(fmt.Sprintf("%d matches", d.matches))
		}
		if len(d.Modeled) > 0 {
			count(fmt.Sprintf("%d modeled", len(d.Modeled)))
		}
		save := quiet("Export", lucide.Download, idle && len(d.nodes) > 0)
		if save.Clicked() {
			d.panels.export = !d.panels.export
		}
		ui.Menu(save, &d.panels.export, func(menu *ui.MenuItems) {
			smallMenu(menu)
			for i, format := range diagramFormats {
				if menu.Item(format.name).Clicked() {
					ui.After(func() { d.export(w, i) })
				}
			}
		})
		if quiet("Refresh diagram", lucide.RefreshCw, idle && at.Database != "").Clicked() {
			d.read(w)
		}
		full, label := lucide.Maximize2, "Fullscreen"
		if d.full {
			full, label = lucide.Minimize2, "Exit fullscreen"
		}
		if quiet(label, full, true).Clicked() {
			d.full = !d.full
		}
	})
}

func (d *schemaDiagram) copyJoins(w *workspace) {
	page := ui.CurrentPage()
	request := struct {
		target
		dbmlRequest
	}{d.at(), d.dbmlRequest()}
	request.Snapshot = nil // the relations are enough
	w.background.run(func() func() {
		var sql string
		err := w.core.call("diagram.joins", request, &sql)
		return func() {
			if err == nil {
				err = page.WriteClipboardText(sql)
			}
			if err != nil {
				w.report(err)
				return
			}
			w.toaster.Show("Copied", "", ui.ToastSuccess)
		}
	})
}

func (d *schemaDiagram) declareBody(w *workspace) {
	message := func(text string) {
		ui.Column().Basis(0).Grow(1).FillHeight().Items(ui.Center).Justify(ui.Center).Pad(16).Children(func() {
			ui.Wrap(text).FontSize(14).Color(mutedInk)
		})
	}
	ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).Background(barFill).Children(func() {
		if d.panels.layers && len(d.tables) > 0 {
			ui.Column().Width(224).Shrink(0).FillHeight().Background(paper).Children(func() { d.declareLayers(w) })
			ui.Row().Width(1).FillHeight().Background(hairline).Shrink(0)
		}
		switch {
		case d.failure != "" || d.place.failure != "":
			message(d.failure + d.place.failure)
		case d.loading && len(d.tables) == 0 && d.total > 0:
			message(fmt.Sprintf("Reading relationships... %d/%d", d.loaded, d.total))
		case d.loading && len(d.tables) == 0 || d.place.loading:
			message("Reading relationships...")
		case d.place.at.ConnectionID == "" || d.place.at.Database == "":
			message("Select a connection and database")
		case len(d.nodes) == 0:
			message("No matching tables")
		default:
			d.declareCanvas(w)
		}
		if len(d.tables) > 0 && (d.panels.model || d.selected()) {
			ui.Row().Width(1).FillHeight().Background(hairline).Shrink(0)
			ui.Column().Width(min(320, ui.PageBounds().Width*0.35)).Shrink(0).FillHeight().Background(paper).Children(func() { d.declareInspector(w) })
		}
	})
}

func (d *schemaDiagram) declareCanvas(w *workspace) {
	chosen, any := d.view.Chosen()
	ui.Stack().Basis(0).Grow(1).FillHeight().Children(func() {
		view := d.view.View(diagram.Spec{
			Label: "Relationship Diagram", Nodes: d.nodes, Edges: d.edges, Margin: diagramMargin,
			Grid: 24, GridColor: hairline.WithAlpha(hairline.Alpha * 0.5), ChosenColor: gfx.RGB(0x25, 0x63, 0xeb), BadgeFill: paper, LabelColor: ink,
			Free: true, MinZoom: 0.05, MaxZoom: 2,
			Back:    d.declareFrames,
			Content: d.declareCard,
			Node: func(i int, zoom float32, box ui.Box) {
				box.Radius(6*zoom).Background(paper).Border(1, hairline).Shadow(gfx.ShadowSM)
				if any && i == chosen {
					box.Border(1, primaryInk).Ring(1, primaryInk.WithAlpha(0.3))
				}
			},
			Move: d.moveTo,
			Moved: func(int) {
				d.moving = false
				d.settle(w)
			},
			Open: func(node int) {
				ui.After(func() { d.openTable(w, d.nodes[node].Label) })
			},
		}).Fill()
		if view.Shortcut(ui.Primary, "z") {
			d.step(w, &d.undo, &d.redo)
		}
		if view.Shortcut(ui.Primary|gfx.ModifierShift, "z") {
			d.step(w, &d.redo, &d.undo)
		}
		ui.Column().Absolute().Left(12).Bottom(12).Gap(4).Children(func() {
			tool := func(label string, icon gfx.Icon, enabled bool) bool {
				return ui.ButtonBase(label).Size(28, 28).Radius(6).Center().Border(1, hairline).Background(raised).Hover(ui.Look{}.Background(accent)).
					Tooltip(label).Disabled(!enabled).Children(func() { ui.Icon(icon).Size(14, 14).Color(faint(ink, enabled)) }).Clicked()
			}
			if tool("Undo", lucide.Undo2, len(d.undo) > 0) {
				d.step(w, &d.undo, &d.redo)
			}
			if tool("Redo", lucide.RotateCw, len(d.redo) > 0) {
				d.step(w, &d.redo, &d.undo)
			}
			if tool("Zoom in", lucide.ZoomIn, d.view.Zoom() < 2) {
				d.view.ZoomTo(d.view.Zoom() * 1.2)
			}
			if tool("Zoom out", lucide.ZoomOut, d.view.Zoom() > 0.05) {
				d.view.ZoomTo(d.view.Zoom() / 1.2)
			}
			if tool("Fit view", lucide.Maximize2, true) {
				d.view.Fit()
			}
		})
	})
}

// openTable closes the diagram for the rows of a table.
func (d *schemaDiagram) openTable(w *workspace, id string) {
	table := d.table(id)
	if table == nil {
		return
	}
	at := d.place.at
	if at.Schema = table.Schema; len(d.place.schemas) == 0 {
		at.Schema = ""
	}
	d.close()
	w.openTable(objectRequest{target: at, Name: table.Name, Kind: tableKind}, "")
}

// declareFrames are the layers behind their tables.
func (d *schemaDiagram) declareFrames(zoom float32) {
	for i, layer := range d.Layers {
		frame, ok := d.frame(i)
		if !ok || layer.Hidden {
			continue
		}
		ui.KeyInt(i)
		tint := layer.tint()
		ui.Column().Absolute().Left(frame.X*zoom).Top(frame.Y*zoom).Size(frame.Width*zoom, frame.Height*zoom).Radius(8*zoom).
			Border(2*zoom, tint).Background(paper.WithAlpha(0.4)).Clip().Children(func() {
			ui.Row().FillWidth().Height(layerHead * zoom).PadX(16 * zoom).Items(ui.Center).Background(tint.WithAlpha(0.2)).Children(func() {
				ui.Text(layer.Name).FontSize(14 * zoom).Weight(gfx.WeightSemibold).Color(tint).Ellipsis()
			})
		})
	}
}

// farZoom is where the columns of a card can no longer be read, and are left out.
const farZoom = 0.3

// declareCard is a table in the diagram, in lengths multiplied by zoom.
func (d *schemaDiagram) declareCard(node int, zoom float32) {
	table := &d.tables[d.shown[node]]
	tint := gfx.RGB(0x9c, 0xa3, 0xaf)
	if layer := d.layerOf(table.id); layer >= 0 {
		tint = d.Layers[layer].tint()
	}
	text := func(s string, size float32) ui.Box { return ui.Text(s).FontSize(size * zoom).Ellipsis() }
	line := func() { ui.Row().FillWidth().Height(1).Shrink(0).Background(hairline.WithAlpha(hairline.Alpha * 0.5)) }
	ui.Column().Fill().Clip().Radius(6 * zoom).Children(func() {
		ui.Row().FillWidth().Height(cardHead * zoom).Shrink(0).PadX(12 * zoom).Gap(8 * zoom).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
			ui.Icon(lucide.Table2).Size(16*zoom, 16*zoom).Shrink(0).Color(mutedInk)
			text(table.id, 14).Weight(gfx.WeightMedium).Basis(0).Grow(1)
			ui.Row().Height(20*zoom).Shrink(0).PadX(6*zoom).Radius(10*zoom).Border(1, hairline).Items(ui.Center).Children(func() {
				ui.Textf("%d", len(table.Columns)).FontSize(10 * zoom).Weight(gfx.WeightMedium)
			})
		})
		if zoom < farZoom {
			return
		}
		line()
		if table.Comment != "" {
			ui.Row().FillWidth().Height(cardComment * zoom).Shrink(0).PadX(12 * zoom).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
				text(table.Comment, 10).Color(mutedInk).FillWidth()
			})
		}
		visible := d.visibleColumns(table)
		for i, column := range table.Columns[:visible] {
			ui.KeyInt(i)
			ui.Row().FillWidth().Height(cardRow * zoom).Shrink(0).PadX(12 * zoom).Gap(6 * zoom).Items(ui.Center).Children(func() {
				mark := func(icon gfx.Icon, color gfx.Color) { ui.Icon(icon).Size(12*zoom, 12*zoom).Shrink(0).Color(color) }
				switch {
				case column.Key:
					mark(lucide.KeyRound, amber500)
				case table.refers(column.Name):
					mark(lucide.Link2, primaryInk)
				case slices.ContainsFunc(d.relations, func(r diagramRelation) bool {
					return r.From == table.id && r.FromColumn == column.Name || r.To == table.id && r.ToColumn == column.Name
				}):
					mark(lucide.Link2, mutedInk)
				default:
					ui.Row().Size(12*zoom, 12*zoom).Shrink(0)
				}
				text(column.Name, 12).Mono().Basis(0).Grow(1)
				text(column.DataType, 10).Color(mutedInk).Width(112 * zoom).Shrink(0).TextEnd()
			})
			if column.Comment != "" {
				ui.Row().FillWidth().Height(cardComment*zoom).Shrink(0).PadSides(0, 12*zoom, 2*zoom, 30*zoom).Items(ui.Center).Children(func() {
					text(column.Comment, 10).Color(mutedInk).FillWidth()
				})
			}
		}
		if len(table.Columns) > foldedColumns {
			label, icon := moreFields(len(table.Columns)-foldedColumns), lucide.ChevronDown
			if d.unfolded[table.id] {
				label, icon = "Collapse fields", lucide.ChevronUp
			}
			fold := ui.ButtonBase(label).FillWidth().Height(cardRow * zoom).Shrink(0).Gap(4 * zoom).Center().Hover(ui.Look{}.Background(accent)).Children(func() {
				ui.Icon(icon).Size(14*zoom, 14*zoom).Color(mutedInk)
				ui.Text(label).FontSize(12 * zoom).Color(mutedInk)
			})
			if fold.Clicked() {
				id := table.id
				ui.After(func() {
					d.unfolded[id] = !d.unfolded[id]
					d.arrange()
				})
			}
		}
	})
	// The color of its layer is on the edge of the card.
	ui.Row().Absolute().Left(0).Top(0).Width(3 * zoom).FillHeight().Background(tint)
}

// hasDiagram reports whether a row of the sidebar opens a diagram: a database, a schema or a
// table.
func (s *sidebar) hasDiagram(n *treeNode) bool {
	place := n.kind == databaseNode || n.kind == schemaNode || n.kind == objectNode && n.of == tableKind
	return place && s.contents.profiles[n.at.ConnectionID].Diagrams
}

func (s *sidebar) openDiagram(n *treeNode) {
	var tables []string
	if n.kind == objectNode {
		tables = []string{n.object.Name}
	}
	s.workspace.openDiagram(n.at, tables)
}
