package main

import (
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// diagramPanels are the panels beside the diagram and what is filled in there.
type diagramPanels struct {
	layers, model, export bool

	schemas       bool // their list is open
	schemaFilter  ui.Field
	pickedSchemas []string

	active   int // the layer the tables below are added to, counted from one
	filter   ui.Field
	picked   map[string]bool
	renaming int // counted from one
	name     ui.Field

	manual bool
	edit   relationEdit // of a new relation
	change relationEdit // of the chosen one
	filled string       // the ends of the relation in change
}

// relationEdit are the fields of a relation.
type relationEdit struct {
	name                 ui.Field
	from, fromColumn     string
	to, toColumn         string
	cardinality, problem string
}

var cardinalities = []string{"Source 1 · Target 1", "Source 1 · Target N", "Source N · Target 1", "Source N · Target N"}

func panelTitle(title string, more func()) {
	ui.Row().FillWidth().Height(41).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Children(func() {
		ui.Text(title).FontSize(14).Weight(gfx.WeightSemibold).Basis(0).Grow(1).Ellipsis()
		more()
	})
	rule()
}

func (d *schemaDiagram) declareLayers(w *workspace) {
	p := &d.panels
	panelTitle(tr("Layers"), func() {
		if iconButton("Add Layer", lucide.Plus).Clicked() {
			d.change(w, func() {
				number, colors := 1, map[int]bool{}
				for i := range d.Layers {
					var n int
					if _, err := fmt.Sscanf(d.Layers[i].Name, "Layer %d", &n); err == nil {
						number = max(number, n+1)
					}
					d.Layers[i].Folded, colors[d.Layers[i].Color] = true, true
				}
				color := 0
				for colors[color] {
					color++
				}
				d.Layers = append(d.Layers, diagramLayer{Name: fmt.Sprintf("Layer %d", number), Color: color})
			})
			p.active, p.picked = len(d.Layers), nil
		}
	})
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Pad(8).Gap(4).Children(func() {
			if len(d.Layers) == 0 {
				ui.Wrap(tr("No layers yet. Click + to create one.")).FontSize(12).Color(mutedInk).FillWidth().PadY(16)
			}
			for i := range d.Layers {
				ui.KeyInt(i)
				d.declareLayer(w, i)
			}
		})
	})
}

func (d *schemaDiagram) declareLayer(w *workspace, i int) {
	p, layer := &d.panels, d.Layers[i]
	line := hairline
	if p.active == i+1 {
		line = primaryInk
	}
	small := func(label string, icon gfx.Icon, tint gfx.Color) bool {
		return ui.ButtonBase(tr(label)).Size(18, 18).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(muted)).Tooltip(tr(label)).
			Children(func() { ui.Icon(icon).Size(12, 12).Color(tint) }).Clicked()
	}
	ui.Column().FillWidth().Radius(6).Border(1, line).Children(func() {
		ui.Row().FillWidth().Height(32).PadX(6).Gap(4).Items(ui.Center).Children(func() {
			fold, label := lucide.ChevronDown, "Collapse"
			if layer.Folded {
				fold, label = lucide.ChevronRight, "Expand"
			}
			if small(label, fold, mutedInk) {
				ui.After(func() { d.Layers[i].Folded = !layer.Folded })
			}
			ui.Slot().Size(12, 12).Shrink(0).Radius(6).Background(layer.tint())
			if p.renaming == i+1 {
				field := ui.TextField(&p.name, tr("Layer name"), "").Basis(0).Grow(1).Height(22).FontSize(12).PadX(4).AutoFocus()
				if field.Submitted() || small("Save", lucide.Check, successInk) {
					ui.After(func() { d.renameLayer(w, i) })
				}
				if small("Cancel", lucide.X, danger) {
					p.renaming = 0
				}
				return
			}
			name := ui.ButtonBase(layer.Name).Basis(0).Grow(1).Height(22).PadX(4).Radius(4).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted)).
				Children(func() { ui.Text(layer.Name).FontSize(12).Weight(gfx.WeightMedium).Ellipsis() })
			if name.Clicked() {
				p.active, p.picked = i+1, nil
				d.revealLayer(w, i)
			}
			if small("Rename", lucide.Pencil, mutedInk) {
				p.renaming = i + 1
				p.name.SetText(layer.Name)
			}
			lock, shut := "Lock layer (skip auto-layout inside)", lucide.LockOpen
			if layer.Locked {
				lock, shut = "Unlock layer (allow auto-layout inside)", lucide.Lock
			}
			if small(lock, shut, mutedInk) {
				ui.After(func() { d.change(w, func() { d.Layers[i].Locked = !layer.Locked }) })
			}
			eye, look := "Hide layer", lucide.Eye
			if layer.Hidden {
				eye, look = "Show layer", lucide.EyeOff
			}
			if small(eye, look, mutedInk) {
				ui.After(func() { d.change(w, func() { d.Layers[i].Hidden = !layer.Hidden }) })
			}
			if small("Delete layer", lucide.Trash2, danger) {
				ui.After(func() {
					d.change(w, func() { d.Layers = slices.Delete(d.Layers, i, i+1) })
					p.active, p.renaming = 0, 0
				})
			}
		})
		if layer.Folded {
			return
		}
		ui.Column().FillWidth().PadSides(0, 8, 8, 8).Gap(3).Children(func() {
			for _, id := range layer.Tables {
				ui.Key(id)
				ui.Row().FillWidth().Height(24).PadX(8).Gap(4).Radius(4).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.5)).Children(func() {
					ui.Text(id).FontSize(12).Basis(0).Grow(1).Ellipsis()
					if small("Remove from layer", lucide.X, mutedInk) {
						ui.After(func() {
							d.change(w, func() {
								d.Layers[i].Tables = slices.DeleteFunc(d.Layers[i].Tables, func(other string) bool { return other == id })
							})
						})
					}
				})
			}
			d.declarePicker(w, i)
		})
	})
}

func (d *schemaDiagram) renameLayer(w *workspace, i int) {
	p := &d.panels
	name := strings.TrimSpace(p.name.Text())
	switch {
	case name == "":
		return
	case len([]rune(name)) > 50:
		w.toaster.Show(tr("Layer name must be less than 50 characters"), "", ui.ToastWarning)
		return
	case slices.ContainsFunc(d.Layers, func(other diagramLayer) bool { return other.Name == name && name != d.Layers[i].Name }):
		w.toaster.Show(tr("Layer name already exists"), "", ui.ToastWarning)
		return
	}
	d.change(w, func() { d.Layers[i].Name = name })
	p.renaming = 0
}

func (d *schemaDiagram) revealLayer(w *workspace, i int) {
	if d.Layers[i].Hidden {
		w.toaster.Show(tr("Layer is hidden — show it to focus on the canvas"), "", ui.ToastInfo)
		return
	}
	for node := range d.nodes {
		if d.layerOf(d.nodes[node].Label) == i {
			d.view.Reveal(node)
			return
		}
	}
}

// declarePicker adds tables to a layer. A table of another layer leaves that one.
func (d *schemaDiagram) declarePicker(w *workspace, i int) {
	p := &d.panels
	query := strings.ToLower(strings.TrimSpace(p.filter.Text()))
	var found []string
	for t := range d.tables {
		if id := d.tables[t].id; d.layerOf(id) != i && strings.Contains(strings.ToLower(id), query) {
			found = append(found, id)
		}
	}
	if p.picked == nil || p.active != i+1 {
		if p.active != i+1 {
			return // the picker is that of the active layer
		}
		p.picked = map[string]bool{}
	}
	ui.TextField(&p.filter, tr("Filter tables..."), tr("Filter tables...")).FillWidth().Height(26).FontSize(11).MarginTop(6)
	ui.Row().FillWidth().Gap(4).Children(func() {
		for _, button := range []struct {
			label string
			on    bool
		}{{"Select all", true}, {"Clear", false}} {
			ui.Key(button.label)
			if ui.ButtonBase(tr(button.label)).Basis(0).Grow(1).Height(18).Radius(4).Center().Background(muted).
				Children(func() { ui.Text(tr(button.label)).FontSize(10) }).Clicked() {
				for _, id := range found {
					p.picked[id] = button.on
				}
			}
		}
	})
	ui.Scroll().FillWidth().MaxHeight(192).Radius(4).Border(1, hairline).Children(func() {
		for _, id := range found {
			ui.Key(id)
			row := ui.ButtonBase(id).FillWidth().Height(24).Shrink(0).PadX(8).Gap(6).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Children(func() {
				icon, tint := lucide.Square, mutedInk
				if p.picked[id] {
					icon, tint = lucide.SquareCheckBig, primaryInk
				}
				ui.Icon(icon).Size(12, 12).Shrink(0).Color(tint)
				ui.Text(id).FontSize(12).Basis(0).Grow(1).Ellipsis()
				if other := d.layerOf(id); other >= 0 {
					ui.Text(d.Layers[other].Name).FontSize(9).Color(mutedInk).Shrink(0)
				}
			})
			if row.Clicked() {
				p.picked[id] = !p.picked[id]
			}
		}
		if len(found) == 0 {
			ui.Text(tr("No matching tables")).FontSize(10).Color(mutedInk).Pad(8)
		}
	})
	var chosen []string
	for t := range d.tables {
		if id := d.tables[t].id; p.picked[id] {
			chosen = append(chosen, id)
		}
	}
	if ui.Button(trf("Add %d selected", len(chosen))).Small().FillWidth().Height(24).FontSize(12).Background(primaryInk).Color(onPrimary).Disabled(len(chosen) == 0).Clicked() {
		ui.After(func() {
			d.change(w, func() {
				for l := range d.Layers {
					d.Layers[l].Tables = slices.DeleteFunc(d.Layers[l].Tables, func(id string) bool { return slices.Contains(chosen, id) })
				}
				d.Layers[i].Tables = append(d.Layers[i].Tables, chosen...)
				d.arrange()
				d.layOut() // so that the frame has only its own tables in it
			})
			d.view.Fit()
			p.picked = nil
		})
	}
}

func (d *schemaDiagram) declareInspector(w *workspace) {
	shut := func() {
		if iconButton("Close", lucide.X).Clicked() {
			d.view.Unchoose()
			d.panels.model = false
		}
	}
	if node, ok := d.view.Chosen(); ok && node < len(d.shown) {
		table := &d.tables[d.shown[node]]
		panelTitle(trf("Table · %s", table.Name), shut)
		d.declareTable(w, table)
		return
	}
	if edge, ok := d.view.ChosenEdge(); ok && edge < len(d.relations) {
		panelTitle(tr("Relationship"), shut)
		d.declareRelation(w, d.relations[edge])
		return
	}
	panelTitle(tr("Model Relationships"), shut)
	d.declareModel(w)
}

func (d *schemaDiagram) declareTable(w *workspace, table *diagramTable) {
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Pad(12).Gap(8).Children(func() {
			if table.Comment != "" {
				ui.Wrap(table.Comment).FontSize(12).Color(mutedInk).FillWidth()
			}
			ui.Text(tr("Fields")).FontSize(12).Weight(gfx.WeightMedium)
			for i, column := range table.Columns {
				ui.KeyInt(i)
				ui.Column().FillWidth().Pad(8).Gap(4).Radius(4).Border(1, hairline).Children(func() {
					ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
						if column.Key {
							ui.Icon(lucide.KeyRound).Size(12, 12).Shrink(0).Color(amber500)
						}
						ui.Text(column.Name).FontSize(12).Mono().Basis(0).Grow(1).Ellipsis()
						if column.dropped {
							ui.Text(tr("Drop")).FontSize(10).Color(danger).Shrink(0)
						}
						null := "NOT NULL"
						if column.Nullable {
							null = "NULL"
						}
						ui.Text(tr(null)).FontSize(10).Color(mutedInk).Shrink(0)
					})
					ui.Text(column.DataType).FontSize(11).Mono().Color(mutedInk).FillWidth().Ellipsis()
					if column.Comment != "" {
						ui.Wrap(column.Comment).FontSize(11).Color(mutedInk).FillWidth()
					}
				})
			}
			ui.Text(tr("Indexes")).FontSize(12).Weight(gfx.WeightMedium).MarginTop(4)
			if len(table.Indexes) == 0 {
				ui.Text(tr("No indexes yet")).FontSize(11).Color(mutedInk)
			}
			for i, index := range table.Indexes {
				ui.Key(fmt.Sprint("index", i))
				ui.Column().FillWidth().Pad(8).Gap(4).Radius(4).Border(1, hairline).Children(func() {
					text := strings.Join(index.Columns, ", ")
					if index.Primary || index.Unique {
						text += " · UNIQUE"
					}
					ui.Text(text).FontSize(11).Mono().FillWidth().Ellipsis()
				})
			}
		})
	})
	rule()
	ui.Column().FillWidth().Pad(12).Gap(8).Children(func() {
		ui.Row().FillWidth().Gap(8).Children(func() {
			if ui.Button(tr("Edit Structure")).Outline().Small().FontSize(12).Basis(0).Grow(1).Height(32).Disabled(!d.edits(w) || table.goes()).Clicked() {
				d.editTable(w, table.Schema, table.Name)
			}
			if ui.Button(tr("View Data")).Outline().Small().FontSize(12).Basis(0).Grow(1).Height(32).Disabled(table.waits != nil && table.waits.New).Clicked() {
				ui.After(func() { d.openTable(w, table.id) })
			}
		})
		d.declareDrafts(w, table)
	})
}

func (r diagramRelation) kindName() string {
	switch {
	case r.kind == keyRelation:
		return "Foreign key"
	case r.kind == modeledRelation:
		return "Custom"
	case r.exact:
		return "Inferred · high"
	}
	return "Inferred · medium"
}

func (d *schemaDiagram) declareRelation(w *workspace, relation diagramRelation) {
	p := &d.panels
	if p.filled != relation.ends() {
		p.filled = relation.ends()
		p.change = relationEdit{from: relation.From, fromColumn: relation.FromColumn, to: relation.To, toColumn: relation.ToColumn, cardinality: relation.cardinality()}
		p.change.name.SetText(relation.Name)
	}
	note := func(text string) { ui.Wrap(text).FontSize(11).Color(mutedInk).FillWidth() }
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Pad(12).Gap(10).Children(func() {
			note(tr(relation.kindName()) + " · " + relation.cardinality())
			if relation.kind == keyRelation {
				note(tr("This relationship comes from a database foreign key and cannot be edited here."))
				for _, end := range [][2]string{
					{"Source", relation.From + "." + relation.FromColumn}, {"Target", relation.To + "." + relation.ToColumn}, {"Cardinality", relation.cardinality()},
				} {
					ui.Key(end[0])
					ui.Column().FillWidth().Gap(4).Children(func() {
						ui.Text(tr(end[0])).FontSize(10).Color(mutedInk)
						ui.Wrap(end[1]).FontSize(12).Mono().FillWidth()
					})
				}
				return
			}
			d.declareEdit(&p.change)
			button := func(label string, kind buttonKind) bool {
				return textButton(tr(label), kind, nil).FillWidth().Height(32).Clicked()
			}
			if button("Save", primaryButton) {
				edited := p.change
				ui.After(func() {
					if p.change.problem = d.setRelation(w, relation.ends(), edited.relation()); p.change.problem == "" {
						d.chooseRelation(edited.relation().ends())
						w.toaster.Show(tr("Relationship updated"), "", ui.ToastSuccess)
					}
				})
			}
			if relation.kind == suggestedRelation {
				if button("Ignore", outlineButton) {
					ui.After(func() { d.change(w, func() { d.Ignored = append(d.Ignored, relation.ends()) }) })
				}
			} else if button("Remove relationship", dangerButton) {
				ui.After(func() { d.removeRelation(w, relation.ends()) })
			}
		})
	})
}

func (d *schemaDiagram) chooseRelation(ends string) {
	if at := slices.IndexFunc(d.relations, func(r diagramRelation) bool { return r.ends() == ends }); at >= 0 {
		d.view.ChooseEdge(at)
	}
}

// removeRelation takes back what the user said. Names do not say it again.
func (d *schemaDiagram) removeRelation(w *workspace, ends string) {
	d.change(w, func() {
		d.Modeled = slices.DeleteFunc(d.Modeled, func(r diagramRelation) bool { return r.ends() == ends })
		d.Ignored = append(d.Ignored, ends)
	})
}

func (e *relationEdit) relation() diagramRelation {
	return diagramRelation{
		Name: e.name.Text(), From: e.from, FromColumn: e.fromColumn, To: e.to, ToColumn: e.toColumn,
		FromOne: strings.HasPrefix(e.cardinality, "Source 1"), ToOne: strings.HasSuffix(e.cardinality, "1"),
	}
}

func (d *schemaDiagram) declareEdit(e *relationEdit) {
	ids := make([]string, len(d.tables))
	for i := range d.tables {
		ids[i] = d.tables[i].id
	}
	columns := func(id string) []string {
		var names []string
		if table := d.table(id); table != nil {
			for _, column := range table.Columns {
				names = append(names, column.Name)
			}
		}
		return names
	}
	field := func(label string, value *string, of []string) {
		ui.Key(label)
		ui.Column().FillWidth().Gap(4).Children(func() {
			ui.Text(tr(label)).FontSize(10).Color(mutedInk)
			ui.Combobox(value, of, nil, label).FillWidth().Height(32).FontSize(12)
		})
	}
	ui.TextField(&e.name, tr("Name"), tr("Optional")).FillWidth().Height(32).FontSize(12)
	field("Source table", &e.from, ids)
	field("Source column", &e.fromColumn, columns(e.from))
	field("Cardinality", &e.cardinality, cardinalities)
	field("Target table", &e.to, ids)
	field("Target column", &e.toColumn, columns(e.to))
	// A column of the table chosen before is none of this one's.
	for _, side := range []struct {
		table  string
		column *string
	}{{e.from, &e.fromColumn}, {e.to, &e.toColumn}} {
		if names := columns(side.table); len(names) > 0 && !slices.Contains(names, *side.column) {
			*side.column = names[0]
		}
	}
	if e.problem != "" {
		ui.Wrap(tr(e.problem)).FontSize(12).Color(danger).FillWidth()
	}
}

// declareModel are the relations that names suggest, for the user to answer, and a form for
// others.
func (d *schemaDiagram) declareModel(w *workspace) {
	p := &d.panels
	var open []diagramRelation
	for _, relation := range d.relations {
		if relation.kind == suggestedRelation {
			open = append(open, relation)
		}
	}
	confirm := func(relations []diagramRelation) {
		ui.After(func() {
			d.change(w, func() {
				for _, relation := range relations {
					relation.kind = modeledRelation
					relation.Name = strings.Join([]string{relation.From, relation.FromColumn, relation.To, relation.ToColumn}, "_")
					d.Modeled = append(d.Modeled, relation)
				}
			})
		})
	}
	ignore := func(relations []diagramRelation) {
		ui.After(func() {
			d.change(w, func() {
				for _, relation := range relations {
					d.Ignored = append(d.Ignored, relation.ends())
				}
			})
		})
	}
	small := func(label string, enabled bool) bool {
		return ui.Button(tr(label)).Outline().Small().Height(24).PadX(8).FontSize(11).Disabled(!enabled).Clicked()
	}
	ui.Row().FillWidth().PadX(12).PadY(8).Gap(4).Shrink(0).Children(func() {
		if small("Confirm all", len(open) > 0) {
			confirm(open)
		}
		if small("Ignore all", len(open) > 0) {
			ignore(open)
		}
		if small("Clear all", len(d.Ignored) > 0) {
			ui.After(func() { d.change(w, func() { d.Ignored = nil }) })
		}
	})
	rule()
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Pad(8).Gap(4).Children(func() {
			if len(open) == 0 {
				ui.Text(tr("No inferred relationships")).FontSize(12).Color(mutedInk).Pad(8)
			}
			for i, relation := range open {
				ui.KeyInt(i)
				ui.Column().FillWidth().Pad(8).Gap(6).Radius(6).Border(1, hairline).Children(func() {
					ui.Wrap(relation.From + "." + relation.FromColumn + " → " + relation.To + "." + relation.ToColumn).FontSize(11).Mono().FillWidth()
					ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
						ui.Text(tr(relation.kindName())).FontSize(10).Color(mutedInk).Basis(0).Grow(1)
						if small("Confirm", true) {
							confirm([]diagramRelation{relation})
						}
						if small("Ignore", true) {
							ignore([]diagramRelation{relation})
						}
					})
				})
			}
		})
	})
	rule()
	fold := lucide.ChevronRight
	if p.manual {
		fold = lucide.ChevronDown
	}
	if ui.ButtonBase(tr("Manual add")).FillWidth().Height(32).Shrink(0).PadX(12).Gap(6).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted)).Children(func() {
		ui.Icon(fold).Size(14, 14).Color(ink)
		ui.Text(tr("Manual add")).FontSize(12).Weight(gfx.WeightMedium)
	}).Clicked() {
		if p.manual = !p.manual; p.manual && p.edit.from == "" {
			p.edit.from, p.edit.to, p.edit.cardinality = d.tables[0].id, d.tables[min(1, len(d.tables)-1)].id, cardinalities[2]
		}
	}
	if !p.manual {
		return
	}
	ui.Scroll().FillWidth().MaxHeight(min(420, ui.PageBounds().Height*0.42)).Children(func() {
		ui.Column().FillWidth().Pad(12).Gap(8).Children(func() {
			d.declareEdit(&p.edit)
			if textButton(tr("Add relationship"), primaryButton, nil).FillWidth().Height(32).Clicked() {
				added := p.edit.relation()
				ui.After(func() {
					if p.edit.problem = d.setRelation(w, "", added); p.edit.problem == "" {
						p.edit.name.SetText("")
						w.toaster.Show(tr("Relationship added"), "", ui.ToastSuccess)
					}
				})
			}
			for i, relation := range d.Modeled {
				ui.KeyInt(i)
				ui.Row().FillWidth().Height(24).PadX(8).Gap(4).Radius(4).Items(ui.Center).Background(muted).Children(func() {
					ui.Text(fmt.Sprintf("%s.%s %s:%s %s.%s", relation.From, relation.FromColumn, oneOrMany(relation.FromOne), oneOrMany(relation.ToOne), relation.To, relation.ToColumn)).
						FontSize(10).Basis(0).Grow(1).Ellipsis()
					if iconButton("Remove relationship", lucide.Trash2).Clicked() {
						ui.After(func() { d.removeRelation(w, relation.ends()) })
					}
				})
			}
		})
	})
}
