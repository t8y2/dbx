package main

import (
	"fmt"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

func (d *schemaCompare) declareForm(w *workspace) {
	ui.Scroll().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
		ui.Column().FillWidth().PadRight(4).Gap(16).Children(func() {
			ui.Row().FillWidth().Gap(16).Children(func() {
				d.declareSide(w, "Source", sourceTint, &d.from)
				swap := headButton(tr("Swap source and target"), lucide.ArrowLeftRight).MarginTop(32)
				if swap.Clicked() {
					ui.After(d.swap)
				}
				d.declareSide(w, "Target", targetTint, &d.to)
			})
			if d.run != nil && d.run.failed() {
				failureLine(d.run.task.failure, &d.run.failure)
			}
			if d.from.settled() && d.from.at == d.to.at {
				warningBox(tr("Source and target are the same schema."))
			}
			if shared := d.sharedSchemas(); len(shared) > 0 {
				formBox(func() {
					d.pickExtra.declare(tr("Also compare these schemas"), tr("Search schemas..."), "", shared, d.extra, schemaIcon, 160, true)
					noteText(tr("Each one is compared with the schema of the same name on the target, then reviewed and deployed separately."))
				})
			}
			formBox(func() {
				d.declareTables()
				ui.Slot().FillWidth().Height(1).Background(hairline)
				d.declareRoutines()
			})
			formBox(func() { smallCheck(&d.options.IgnoreComments, tr("Ignore comment differences")) })
		})
	})
}

var schemaIcon = nodeIcon{&lucide.FolderOpen, amber500}

func formBox(content func()) {
	ui.Column().FillWidth().Pad(13).Gap(12).Radius(8).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(content)
}

func (d *schemaCompare) declareSide(w *workspace, name string, tint gfx.Color, side *compareSide) {
	ui.Key(name)
	ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(12).Children(func() {
		ui.Text(sideName(name)).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(tint)
		side.declareChoices(w, name, w.comparesSchemas, func(label string, control func()) {
			titled(label, control).FillWidth()
		}, false)
		c := w.connection(side.at.ConnectionID)
		if c == nil {
			return
		}
		ui.Column().FillWidth().Pad(13).Gap(6).Radius(8).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
			ui.Text(trIn("diff.info", "Info")).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(tint)
			line := func(label, value string) {
				if value == "" {
					value = "--"
				}
				ui.Row().FillWidth().Gap(8).Items(ui.Start).Children(func() {
					smallText(tr(label)).Width(104)
					ui.Wrap(value).FontSize(12).LineHeight(16).Color(ink).Basis(0).Grow(1)
				})
			}
			line("Connection type", c.DatabaseType)
			line("Connection name", c.Name)
			line("Host", c.Host)
			line("Port", fmt.Sprint(c.Port))
			line("Server Version", side.version)
		})
	})
}

// scopeLine is the switch for a kind of objects, and the button to choose among them.
func scopeLine(on *bool, label, switchLabel string, usable bool, action string) (pressed bool) {
	ui.Row().FillWidth().Height(24).Gap(8).Items(ui.Center).Children(func() {
		settingSwitch(switchLabel, on, 24, 14).Disabled(!usable).Changed() // asked for, *on has the answer at once
		name := fieldLabel(label)
		if !usable {
			name.Color(mutedInk)
		}
		ui.Spacer()
		if action != "" {
			pressed = workButton(action, quietButton, nil).Height(24).Clicked()
		}
	})
	return pressed
}

func (d *schemaCompare) declareTables() {
	action := ""
	switch {
	case d.options.Tables && d.restrict:
		action = tr("Compare all tables")
	case d.options.Tables && d.from.settled():
		action = tr("Choose tables...")
	}
	ui.Column().FillWidth().Gap(6).Children(func() {
		if scopeLine(&d.options.Tables, tr("Tables"), tr("Compare tables"), true, action) {
			d.restrict = !d.restrict
		}
		switch {
		case !d.options.Tables:
			noteText(tr("Table compare is off. Turn on the switch to include tables."))
			return
		case !d.restrict:
			noteText(tr("Comparing all tables (after regex filters). Choose specific tables to limit the comparison."))
			return
		}
		none := tr("No tables available for compare")
		if d.from.listing {
			none = tr("Loading...")
		}
		d.pick.declare(tr("Source tables"), tr("Search tables..."), none, d.from.tables, d.picked, objectIcons[tableKind], 160, true)
	})
	if chosen := chosenNames(d.from.tables, d.picked); d.options.Tables && d.restrict && len(chosen) > 0 && d.to.settled() {
		d.declareMatches(chosen)
	}
}

// declareMatches is the table with the target of each source table.
func (d *schemaCompare) declareMatches(chosen []string) {
	ui.Key("matches")
	ui.Column().FillWidth().Pad(13).Gap(8).Radius(8).Border(1, hairline).Children(func() {
		matched := 0
		targets := make([]string, len(chosen))
		for i, name := range chosen {
			if targets[i] = d.targetOf(name, d.to.tables); targets[i] != "" {
				matched++
			}
		}
		ui.Row().FillWidth().Children(func() {
			fieldLabel(tr("Target table matching"))
			ui.Spacer()
			smallText(trf("%d/%d tables matched", matched, len(chosen)))
		})
		ui.Column().FillWidth().Radius(4).Border(1, hairline).Clip().Children(func() {
			cells := func(row ui.Box, first, second, third, fourth func()) {
				row.FillWidth().PadX(8).Gap(16).Items(ui.Center).Children(func() {
					for i, cell := range []func(){first, second, third, fourth} {
						ui.KeyInt(i)
						box := ui.Row().MinWidth(0).Items(ui.Center)
						switch i {
						case 0, 1:
							box.Basis(0).Grow(1)
						case 2:
							box.Width(80)
						default:
							box.Width(28)
						}
						box.Children(cell)
					}
				})
			}
			head := func(text string) func() {
				return func() { ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk) }
			}
			cells(ui.Row().Height(28).Background(muted.WithAlpha(muted.Alpha*0.3)), head(tr("Source tables")), head(tr("Target table")), head(tr("Status")), func() {})
			for i, name := range chosen {
				ui.Key(name)
				status, tint := "Automatic", success
				switch {
				case targets[i] == "":
					status, tint = "Unmatched", mutedInk
				case targets[i] != name:
					status, tint = "Manual", sourceTint
				}
				cells(ui.Row().Height(40).Draw(drawUpperEdge), func() {
					icon := objectIcons[tableKind]
					ui.Row().MinWidth(0).Gap(6).Items(ui.Center).Children(func() {
						ui.Icon(*icon.icon).Size(14, 14).Color(icon.color)
						ui.Text(name).FontSize(12).Mono().Color(ink).Ellipsis()
					})
				}, func() {
					other := targets[i]
					free := []string{""}
					for _, table := range d.to.tables {
						if table == other || !d.isTarget(targets, table) {
							free = append(free, table)
						}
					}
					ui.Select(&other, free, func(table string) string {
						if table == "" {
							return tr("Select target table")
						}
						return table
					}).Label(trf("Target of %s", name)).FontSize(12).FillWidth().Height(28)
					if other != targets[i] {
						d.mapped[name] = other
					}
				}, func() { ui.Text(tr(status)).FontSize(12).Color(tint) }, func() {
					if headButton(trf("Delete %s", name), lucide.Trash2).Clicked() {
						ui.After(func() { delete(d.picked, name) })
					}
				})
			}
		})
		if missing := len(chosen) - matched; missing > 0 {
			smallText(trf("%d selected source table(s) have no target mapping", missing))
		}
	})
}

func (d *schemaCompare) isTarget(targets []string, table string) bool {
	for _, other := range targets {
		if other == table {
			return true
		}
	}
	return false
}

func (d *schemaCompare) declareRoutines() {
	action := ""
	switch {
	case d.comparesRoutines() && d.restrictRoutines:
		action = tr("Compare all routines")
	case d.comparesRoutines() && len(d.routines) > 0:
		action = tr("Choose routines...")
	}
	on := d.comparesRoutines()
	ui.Key("routines")
	ui.Column().FillWidth().Gap(6).Children(func() {
		before := on
		if scopeLine(&on, tr("Routines"), tr("Compare routines"), d.routinesCompared, action) {
			d.restrictRoutines = !d.restrictRoutines
		}
		if on != before {
			d.options.Functions = on
		}
		switch {
		case !d.routinesCompared:
			noteText(tr("Procedure/function compare requires compatible supported database types and readable routine source on both sides."))
		case !on:
			noteText(tr("Routine compare is off. Turn on the switch to include procedures and functions."))
		case d.restrictRoutines:
			d.pickRoutine.declare(tr("Source routines"), tr("Search objects..."), tr("No routines found"), d.routines, d.pickedRoutines, objectIcons[functionKind], 160, true)
			noteText(tr("Routines are matched by the same name (and signature). Manual rename mapping is not available in this release."))
		default:
			noteText(tr("Comparing all functions and procedures. Choose specific routines to limit the comparison."))
			if d.tooManyRoutines() {
				warningBox(trf("This schema has %d routines (limit %d for unrestricted compare). Choose specific routines before comparing.", len(d.routines), unrestrictedRoutines))
			}
		}
	})
}

func (d *schemaCompare) declareFormButtons(w *workspace) {
	if workButton(tr("Compare options"), outlineButton, &lucide.Settings).Clicked() {
		ui.After(func() { d.choosing, d.draft = true, d.options })
	}
	if d.run != nil && d.run.found && workButton(tr("Back to Result"), quietButton, nil).Clicked() {
		ui.After(func() { d.form = false })
	}
	ui.Spacer()
	if enabled(workButton(trIn("diff.compare", "Compare"), primaryButton, &lucide.GitCompareArrows), d.ready()).Clicked() {
		ui.After(func() { d.unlessEdited(func() { d.compare(w) }) })
	}
}

// declareOptions is the dialog with what is compared, and how.
func (d *schemaCompare) declareOptions() {
	o := &d.draft
	cancelID := dialogPart("compare options", "cancel")
	cancel, done := false, false
	frame := workDialog{title: tr("Compare Options"), icon: lucide.Settings, width: 900, compact: true, focus: cancelID}
	_, closed := frame.declare(func() {
		section := func(icon gfx.Icon, title string, content func()) {
			ui.Key(title)
			ui.Column().FillWidth().Gap(8).Children(func() {
				ui.Row().Gap(8).Items(ui.Center).Children(func() {
					ui.Icon(icon).Size(16, 16).Color(mutedInk)
					ui.Text(title).FontSize(12).LineHeight(16).Weight(gfx.WeightSemibold).Color(ink)
				})
				content()
			})
		}
		type item struct {
			on    *bool
			label string
		}
		grid := func(items ...item) {
			for i := 0; i < len(items); i += 2 {
				ui.KeyInt(i)
				ui.Row().FillWidth().Gap(4).Children(func() {
					for _, item := range items[i:min(i+2, len(items))] {
						ui.Key(item.label)
						optionTile(item.on, tr(item.label))
					}
					if i+1 == len(items) {
						ui.Slot().Basis(0).Grow(1)
					}
				})
			}
		}
		ui.Row().FillWidth().Gap(16).Items(ui.Start).Children(func() {
			ui.Column().Basis(0).Grow(1.15).MinWidth(0).Gap(16).Children(func() {
				section(lucide.ListChecks, tr("Object scope"), func() {
					grid(item{&o.Tables, "Compare tables"}, item{&o.Views, "Compare views"}, item{&o.Functions, "Compare functions"}, item{&o.Indexes, "Compare indexes"},
						item{&o.Sequences, "Compare sequences"}, item{&o.Triggers, "Compare triggers"}, item{&o.Rules, "Compare rules"}, item{&o.Owners, "Compare owners"})
				})
				section(lucide.TableProperties, tr("Table structure"), func() {
					grid(item{&o.PrimaryKeys, "Compare primary keys"}, item{&o.ForeignKeys, "Compare foreign keys"}, item{&o.UniqueKeys, "Compare unique keys"},
						item{&o.ColumnOrder, "Compare column order"}, item{&o.Charset, "Compare character sets and collations"})
					noteText(tr("When disabled, existing columns retain their target character set and collation; new columns and tables inherit target defaults."))
				})
				section(lucide.Settings2, tr("Comparison behavior"), func() {
					grid(item{&o.Cascade, "Use CASCADE delete"}, item{&o.LastValues, "Compare sequence last values"}, item{&o.AnyTableNameCase, "Ignore table name case"},
						item{&o.AnyColumnNameCase, "Ignore column name case"}, item{&o.Rollback, "Enable rollback"})
				})
			})
			ui.Slot().Width(1).Self(ui.Stretch).Background(hairline)
			ui.Column().Basis(0).Grow(0.85).MinWidth(0).Gap(10).Children(func() {
				section(lucide.ListFilter, tr("Table filter"), func() {
					ui.Row().Gap(6).Items(ui.Center).Children(func() {
						smallText(tr("Use one rule per line. A match on any line counts."))
						helpMark("Matches full table names. Do not type /.../.\nBlank include means all tables. Blank skip means no exclusions.\n^user_ means starts with user_; _bak$ means ends with _bak; a|b means a or b. Separate skip rules with commas; escape a literal comma as \\,.")
					})
					rules := func(label, hint string, value *string) {
						titled(label, func() { ui.TextArea(value, label, hint).Mono().FontSize(12).FillWidth().Height(56) }).FillWidth()
					}
					rules(tr("Only compare matched tables"), tr("e.g. ^user_"), &o.Include)
					rules(tr("Skip matched tables"), tr("Comma-separated rules, e.g. ^im_, ^ib_, log$"), &o.Exclude)
					titled(tr("When both match"), func() {
						ui.Select(&o.IncludeWins, []bool{false, true}, func(wins bool) string {
							if wins {
								return tr("Include wins")
							}
							return tr("Exclude wins")
						}).Label(tr("When both match")).FontSize(12).FillWidth().Height(32)
					}).FillWidth()
				})
			})
		})
	}, func() {
		ui.Spacer()
		cancel = workButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		done = workButton(tr("Done"), primaryButton, nil).Clicked()
	})
	if done {
		if !o.Tables { // views are compared with them
			o.Views = false
		}
		d.options = *o
	}
	d.choosing = !cancel && !done && !closed
}

// optionTile is a choice on a tile of its own, which is tinted while it is on.
func optionTile(on *bool, label string) {
	tile := ui.ToggleBase(on, label).Row().Basis(0).Grow(1).MinWidth(0).MinHeight(32).PadX(8).PadY(6).Gap(8).Radius(6).Items(ui.Center).Justify(ui.Start).
		Focus(focusLook())
	if *on {
		tile.Background(primaryInk.WithAlpha(0.05)).Hover(ui.Look{}.Background(primaryInk.WithAlpha(0.1)))
	} else {
		tile.Hover(ui.Look{}.Background(muted))
	}
	tile.Children(func() {
		box := ui.Row().Size(16, 16).Shrink(0).Radius(4).Border(1, fieldLine).Center()
		if *on {
			box.Background(primaryInk).Border(1, primaryInk)
		}
		box.Children(func() {
			if *on {
				ui.Icon(lucide.Check).Size(12, 12).Color(onPrimary)
			}
		})
		ui.Wrap(label).FontSize(14).LineHeight(20).Color(ink).Basis(0).Grow(1)
	})
}
