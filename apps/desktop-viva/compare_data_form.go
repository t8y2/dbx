package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

func (d *dataCompare) declareForm(w *workspace) {
	busy, chosen := d.busy(), d.chosen()
	ui.Row().FillWidth().Gap(16).Items(ui.Start).Children(func() {
		d.declareSide(w, "Source", sourceTint, &d.from, busy, func() {
			none := tr("No tables available for compare")
			switch {
			case d.from.at.ConnectionID == "" || d.from.at.Database == "":
				none = tr("Select source connection and database first, then choose tables to compare")
			case d.from.listing || d.from.loading:
				none = tr("Loading...")
			}
			if d.pick.declare(tr("Source tables"), tr("Search tables..."), none, d.from.tables, d.picked, objectIcons[tableKind], 160, !busy) {
				ui.After(func() { d.clear(w) })
			}
		})
		if enabled(headButton(tr("Swap source and target"), lucide.ArrowLeftRight).MarginTop(24), !busy && !d.from.loading && !d.to.loading && !d.from.listing && !d.to.listing).Clicked() {
			ui.After(func() { d.swap(w) })
		}
		d.declareSide(w, "Target", targetTint, &d.to, busy, func() {
			if len(chosen) > 1 {
				d.declareMatches(chosen)
				return
			}
			titled(tr("Target table"), func() {
				table := d.target
				tables := d.to.tables
				if table != "" && !slices.Contains(tables, table) {
					tables = append([]string{table}, tables...)
				}
				choice(tr("Target table"), tr("Select table"), &table, tables, itself).Disabled(busy || len(tables) == 0)
				if table != d.target {
					ui.After(func() {
						d.target = table
						d.clear(w)
					})
				}
			}).FillWidth()
		})
	})
	d.declareKeys(w, chosen, busy)
	d.declareIgnored(w, chosen, busy)
}

func (d *dataCompare) declareSide(w *workspace, name string, tint gfx.Color, side *compareSide, busy bool, tables func()) {
	ui.Key(name)
	ui.Column().Basis(0).Grow(1).MinWidth(0).Pad(13).Gap(8).Radius(8).Border(1, tint.WithAlpha(0.35)).Background(tint.WithAlpha(0.05)).Children(func() {
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			ui.Row().Size(20, 20).Radius(10).Background(tint.WithAlpha(0.15)).Center().Children(func() {
				ui.Text(name[:1]).FontSize(11).Weight(gfx.WeightSemibold).Color(tint)
			})
			ui.Text(sideName(name)).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(tint)
		})
		// Their names are in the fields; the web client shows no labels here.
		side.declareChoices(w, name, w.comparesData, func(_ string, control func()) { control() }, busy)
		tables()
	})
}

// declareMatches tells which tables of the target the ticked ones go with.
func (d *dataCompare) declareMatches(chosen []string) {
	ui.Column().FillWidth().Pad(13).Gap(8).Radius(8).Border(1, hairline).Children(func() {
		ui.Wrap(tr("Batch mode automatically matches target tables by the same name")).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).FillWidth()
		var missing []string
		for _, table := range chosen {
			if !d.matched(table) {
				missing = append(missing, table)
			}
		}
		smallText(trf("%d/%d tables matched", len(chosen)-len(missing), len(chosen)))
		if len(missing) > 0 {
			ui.Wrap(trf("Missing same-name target tables: %s", strings.Join(missing, ", "))).FontSize(12).LineHeight(16).Color(danger).FillWidth()
		}
		ui.Scroll().FillWidth().MaxHeight(144).Radius(4).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Lazy().Children(func() {
			for i, table := range chosen {
				ui.Key(table)
				row := ui.Row().FillWidth().Height(25).Shrink(0).PadX(8).Gap(8).Items(ui.Center)
				if i > 0 {
					row.Draw(drawUpperEdge)
				}
				row.Children(func() {
					ui.Text(table).FontSize(12).Mono().Color(ink).Ellipsis()
					ui.Spacer()
					smallText("→")
					ui.Spacer()
					tint := ink
					if !d.matched(table) {
						tint = danger
					}
					ui.Text(table).FontSize(12).Mono().Color(tint).Ellipsis()
				})
			}
		})
	})
}

// keyChip tells where the key columns of a table come from.
func keyChip(manual, missing bool) {
	switch {
	case missing:
		badge(tr("Select columns"), 6, danger.WithAlpha(0.15), danger, gfx.WeightMedium)
	case manual:
		badge(tr("Manual"), 6, primaryInk.WithAlpha(0.15), primaryInk, gfx.WeightMedium)
	default:
		badge(tr("Auto"), 6, muted, mutedInk, gfx.WeightMedium)
	}
}

// keyHint explains the key columns of a table.
func (d *dataCompare) keyHint(table string) (hint string, wrong bool) {
	keys, manual := d.keysOf(table)
	columns := d.columns[table]
	switch {
	case columns != nil && columns.failure != "":
		return columns.failure, true
	case !d.matched(table):
		return tr("No same-name target table, so no match columns are needed"), false
	case manual && len(keys) == 0:
		return trf("Manually selected match columns: %s", tr("No column selected")), false
	case manual:
		return trf("Manually selected match columns: %s", strings.Join(keys, ", ")), false
	case len(keys) > 0:
		return trf("Using the primary key automatically: %s", strings.Join(keys, ", ")), false
	case !columns.known():
		return tr("Auto"), false
	}
	return tr("This table has no primary key. Select the match columns manually."), true
}

func (d *dataCompare) declareKeyHint(table string) {
	hint, wrong := d.keyHint(table)
	tint := mutedInk
	if wrong {
		tint = danger
	}
	ui.Wrap(hint).FontSize(11).LineHeight(16).Color(tint)
}

func (d *dataCompare) declareKeyReset(w *workspace, table string, busy bool) {
	if enabled(workButton(tr("Use primary key"), quietButton, nil).Height(24), !busy).Clicked() {
		ui.After(func() {
			delete(d.keys, table)
			d.clear(w)
		})
	}
}

func (d *dataCompare) declareKeys(w *workspace, chosen []string, busy bool) {
	ui.Key("keys")
	ui.Column().FillWidth().Gap(4).Children(func() {
		ui.Row().MinHeight(20).Gap(8).Items(ui.Center).Children(func() {
			fieldLabel(tr("Key Columns"))
			if len(chosen) == 1 {
				_, manual := d.keysOf(chosen[0])
				keyChip(manual, false)
				if manual {
					d.declareKeyReset(w, chosen[0], busy)
				}
			}
		})
		switch len(chosen) {
		case 0:
			noteText(tr("Select source tables first"))
		case 1:
			d.declareKeyPick(w, chosen[0], busy)
			d.declareKeyHint(chosen[0])
		default:
			ui.Column().FillWidth().Radius(8).Border(1, hairline).Clip().Children(func() {
				ui.Row().FillWidth().PadX(8).PadY(4).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
					noteText(tr("Each table keeps its own match columns; primary keys are used by default."))
				})
				ui.Scroll().FillWidth().MaxHeight(224).Lazy().Children(func() {
					for _, table := range chosen {
						ui.Key(table)
						d.declareTableKeys(w, table, busy)
					}
				})
			})
		}
	})
}

func (d *dataCompare) declareKeyPick(w *workspace, table string, busy bool) {
	keys, _ := d.keysOf(table)
	columns := d.columns[table]
	if keys, changed := d.declareColumns("keys of "+table, tr("Select match columns"), keys, d.columnsOf(table), nil, columns == nil || columns.loading, busy); changed {
		ui.After(func() {
			d.setKeys(table, keys)
			d.clear(w)
		})
	}
}

// declareTableKeys is the line of one of several tables, with its columns when it is open.
func (d *dataCompare) declareTableKeys(w *workspace, table string, busy bool) {
	keys, manual := d.keysOf(table)
	columns := d.columns[table]
	open := d.unfolded == table
	ui.Column().FillWidth().Shrink(0).Draw(drawUpperEdge).Children(func() {
		line := ui.ButtonBase(table).FillWidth().Height(29).PadX(8).Gap(8).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4))).Focus(focusLook())
		line.Children(func() {
			mark := lucide.ChevronRight
			if open {
				mark = lucide.ChevronDown
			}
			ui.Icon(mark).Size(14, 14).Shrink(0).Color(ink)
			ui.Text(table).FontSize(12).Mono().Color(ink).Ellipsis().Basis(0).Grow(1)
			text, tint := strings.Join(keys, ", "), mutedInk
			loading := columns == nil || columns.loading
			switch {
			case loading:
				text = tr("Loading columns...")
			case text == "":
				text, tint = tr("Select columns"), danger
			case manual:
				tint = ink
			}
			ui.Text(text).FontSize(12).Mono().Color(tint).Ellipsis()
			keyChip(manual, !manual && len(keys) == 0 && !loading)
		})
		if line.Clicked() {
			d.unfolded = table
			if open {
				d.unfolded = ""
			}
		}
		if !open {
			return
		}
		ui.Column().FillWidth().Pad(8).Gap(4).Background(muted.WithAlpha(muted.Alpha * 0.1)).Draw(drawUpperEdge).Children(func() {
			d.declareKeyPick(w, table, busy)
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				d.declareKeyHint(table)
				if manual {
					d.declareKeyReset(w, table, busy)
				}
			})
			ui.Text(tr("Ignored Columns")).FontSize(11).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk).MarginTop(4)
			if ignored, changed := d.declareColumns("ignored of "+table, tr("Select ignored columns"), d.ignoredIn[table], d.columnsOf(table), keys, columns == nil || columns.loading, busy); changed {
				ui.After(func() {
					d.ignoredIn[table] = ignored
					d.clear(w)
				})
			}
			d.declareEffective(table)
		})
	})
}

func (d *dataCompare) declareEffective(table string) {
	if ignored := d.ignoredOf(table); len(ignored) > 0 {
		ui.Wrap(trf("Effective ignored columns: %s", strings.Join(ignored, ", "))).FontSize(11).LineHeight(16).Color(mutedInk).FillWidth()
	}
}

func (d *dataCompare) declareIgnored(w *workspace, chosen []string, busy bool) {
	ui.Key("ignored")
	ui.Column().FillWidth().Gap(4).Children(func() {
		ui.Row().FillWidth().MinHeight(24).Gap(8).Items(ui.Center).Children(func() {
			fieldLabel(tr("Ignored Columns"))
			if len(chosen) > 0 && enabled(workButton(tr("Ignore audit columns"), quietButton, nil).Height(24), !busy).Clicked() {
				ui.After(func() { d.ignoreAudit(w, chosen) })
			}
			ui.Text(tr("Value differences in these columns never mark rows as modified")).FontSize(11).Color(mutedInk).Ellipsis()
		})
		if len(chosen) == 0 {
			noteText(tr("Select source tables first"))
			return
		}
		var keys []string // of several tables each has its own
		loading := false
		if len(chosen) == 1 {
			keys, _ = d.keysOf(chosen[0])
			columns := d.columns[chosen[0]]
			loading = columns == nil || columns.loading
		}
		if ignored, changed := d.declareColumns("ignored", tr("Select ignored columns"), d.ignored, d.allColumns(chosen), keys, loading, busy); changed {
			ui.After(func() {
				d.ignored = ignored
				d.clear(w)
			})
		}
		if len(chosen) == 1 {
			d.declareEffective(chosen[0])
		} else {
			noteText(tr("Each table adds its own ignored columns on top of the global list."))
		}
	})
}

// columnsPick is a field that opens a list of columns to tick.
type columnsPick struct {
	open   bool
	filter string
}

// declareColumns is CompareKeyColumnsSelect.vue: the ticked columns, and those the user can
// tick. The barred ones cannot be. It returns the ticked ones after a change.
func (d *dataCompare) declareColumns(id, hint string, picked []string, columns []comparableColumn, barred []string, loading, busy bool) (next []string, changed bool) {
	pick := d.lists[id]
	if pick == nil {
		pick = &columnsPick{}
		d.lists[id] = pick
	}
	ui.Key(id)
	field := ui.ButtonBase(hint).FillWidth().Height(32).PadX(10).Gap(6).Radius(6).Border(1, fieldLine).Items(ui.Center).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4))).Focus(focusLook()).Disabled(busy)
	field.Children(func() {
		switch {
		case loading:
			ui.Text(tr("Loading columns...")).FontSize(12).Color(mutedInk)
		case len(picked) > 0:
			ui.Text(strings.Join(picked, ", ")).FontSize(12).Mono().Color(ink).Ellipsis()
		default:
			ui.Text(hint).FontSize(12).Color(mutedInk)
		}
		ui.Spacer()
		ui.Icon(lucide.ChevronDown).Size(14, 14).Shrink(0).Color(mutedInk)
	})
	if field.Clicked() {
		pick.open, pick.filter = !pick.open, ""
	}
	ui.Popover(field, &pick.open, ui.PopoverSpec{Align: ui.Start, Width: 480, Padding: 6, KeepOpenOnAnchor: true}, func() {
		ui.Column().FillWidth().Gap(4).Children(func() {
			ui.TextField(&pick.filter, tr("Search columns..."), tr("Search columns...")).FontSize(12).FillWidth().Height(26)
			shown := nameFilter(pick.filter)
			none := true
			ui.Scroll().FillWidth().MaxHeight(256).Children(func() {
				for _, column := range columns {
					if !shown(column.Name) {
						continue
					}
					none = false
					ui.Key(column.Name)
					bar := hasName(barred, column.Name)
					on := hasName(picked, column.Name) && !bar
					row := ui.ToggleBase(&on, column.Name).Row().FillWidth().Height(28).Shrink(0).PadX(8).Gap(8).Radius(6).Items(ui.Center).Justify(ui.Start).
						Hover(ui.Look{}.Background(accent)).Focus(focusLook()).Disabled(bar)
					if bar {
						row.Tooltip(tr("Match columns cannot be ignored")).Opacity(0.5)
					}
					row.Children(func() {
						declareSquare(on)
						ui.Text(column.Name).FontSize(12).Mono().Color(ink).Ellipsis().Basis(0).Grow(1)
						if column.Key {
							badge("PK", 4, amber500.WithAlpha(0.15), noticeInk, gfx.WeightMedium)
						}
					})
					if row.Changed() {
						changed = true
						next = slices.DeleteFunc(slices.Clone(picked), func(name string) bool { return strings.EqualFold(name, column.Name) })
						if on {
							next = append(next, column.Name)
						}
					}
				}
				if none {
					ui.Row().Pad(8).Children(func() { smallText(tr("No columns available")) })
				}
			})
			ui.Row().FillWidth().PadX(8).PadTop(6).Draw(drawUpperEdge).Children(func() {
				noteText(trf("%d/%d columns selected", len(picked), len(columns)))
			})
		})
	})
	return next, changed
}
