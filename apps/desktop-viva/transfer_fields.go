package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

func (w *workspace) declareDataTransfer() {
	d := &w.dataTransfer
	for _, run := range d.runs {
		run.declare(w)
	}
	if !d.open {
		return
	}
	frame := workDialog{title: "Data Transfer", icon: lucide.ArrowRightLeft, width: 880, compact: true, tall: 0.8, focus: dialogPart("data transfer", "cancel")}
	_, closed := frame.declare(func() { d.declare(w) }, func() {
		settingSwitch("Close this window when the transfer starts", &d.closes, 24, 14)
		if d.closes == w.panes.layout.TransferStays {
			w.keepLayout(func(l *layout) { l.TransferStays = !d.closes })
		}
		fieldLabel(tr("Close this window when the transfer starts"))
		ui.Spacer()
		if d.review.step == previewing {
			smallText(tr("Preparing transfer review"))
			ui.Slot().Width(160).Children(func() { progressBar(-1, primaryInk, 6) })
		}
		d.open = !workButton("Cancel", outlineButton, nil).Hit(frame.focus, tr("Cancel")).Clicked()
		start := enabled(workButton("Start Transfer", primaryButton, &lucide.ArrowRightLeft), d.ready())
		if start.Tooltip(tr("Data will only be written after confirmation.")).Clicked() {
			ui.After(func() { d.start(w) })
		}
	})
	if closed {
		d.open = false
	}
	if !d.open {
		d.review = transferReview{}
		return
	}
	d.edit.declare(d)
	d.review.declare(w)
	d.follow(w)
}

func (d *dataTransfer) declare(w *workspace) {
	ui.Row().FillWidth().Gap(16).Children(func() {
		d.declareSide(w, "Source", gfx.RGB(43, 127, 255), &d.from)
		swap := headButton("Swap source and target", lucide.ArrowLeftRight).MarginTop(32)
		if swap.Clicked() {
			ui.After(func() { d.swap(w) })
		}
		d.declareSide(w, "Target", gfx.RGB(0, 201, 80), &d.to)
	})
	ui.Column().FillWidth().Gap(8).MarginTop(4).Children(func() { d.declareObjects() })
	if d.failure != "" {
		failureLine(d.failure, &d.failed)
	}
	ui.Column().FillWidth().Gap(10).MarginTop(4).Children(func() { d.declareOptions(w) })
}

func (d *dataTransfer) declareSide(w *workspace, name string, tint gfx.Color, side *placeFields) {
	at := &side.at
	ui.Key(name)
	ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(12).Children(func() {
		ui.Text(tr(name)).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(tint)
		field := func(label string, declare func()) { titled(tr(name+" "+label), declare).FillWidth() }
		field("Connection", func() { w.connectionChoice(tr(name+" Connection"), &at.ConnectionID, (*connection).transfers) })
		field("Database", func() {
			choice(tr(name+" Database"), "Select database", &at.Database, side.databases, itself).Disabled(len(side.databases) == 0)
		})
		if len(side.schemas) > 0 {
			field("Schema", func() { choice(tr(name+" Schema"), "Select schema", &at.Schema, side.schemas, itself) })
		}
		if side.failure != "" {
			ui.Wrap(side.failure).FontSize(12).LineHeight(16).Color(danger).FillWidth()
		}
	})
}

var kindTitles = map[objectKind]string{
	tableKind: "Tables", viewKind: "Views", materializedViewKind: "Materialized views", procedureKind: "Procedures", functionKind: "Functions",
	triggerKind: "Triggers", sequenceKind: "Sequences", eventKind: "Events", synonymKind: "Synonyms",
}

func (d *dataTransfer) declareObjects() {
	tables := d.of(tableKind)
	ui.Row().Gap(4).Children(func() {
		ui.Text(strings.ToUpper(trIn("transfer.objects", "Objects"))).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk)
		if len(tables.names) > 0 {
			ui.Textf("(%d/%d)", len(tables.chosen()), len(tables.names)).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk.WithAlpha(0.6))
		}
	})
	if d.from.at.Database == "" {
		smallText(tr("Select source connection and database first")).Self(ui.Center).MarginTop(16)
		return
	}
	named := nameFilter(d.filter)
	all := true // that is shown is ticked
	for _, group := range d.kinds {
		for i, name := range group.names {
			all = all && (group.picked[i] || !named(name) || d.hindrance(group.kind) != "")
		}
	}
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		ui.TextField(&d.filter, tr("Search object names..."), tr("Search object names...")).Icon(lucide.Search).FontSize(12).Basis(0).Grow(1).Height(32)
		smallCheck(&d.onlyPicked, "Selected only")
		label := "Select All"
		if all {
			label = trIn("transfer.deselectAll", "Deselect All")
		}
		if workButton(label, outlineButton, nil).Clicked() {
			for _, group := range d.kinds {
				if d.hindrance(group.kind) == "" {
					group.pickAll(!all, named)
				}
			}
		}
	})
	if d.listing {
		smallText(tr("Loading...")).Self(ui.Center).MarginTop(8)
		return
	}
	ui.Scroll().FillWidth().Height(240).Pad(6).Gap(6).Radius(6).Border(1, hairline.WithAlpha(hairline.Alpha*0.8)).Lazy().Children(func() {
		for _, group := range d.kinds {
			ui.Key(string(group.kind))
			d.declareKind(group, named)
		}
	})
}

func (d *dataTransfer) declareKind(group *movedKind, named func(string) bool) {
	chosen, hindrance := len(group.chosen()), d.hindrance(group.kind)
	card := ui.Column().FillWidth().Shrink(0).Pad(6).Radius(8).Border(1, hairline.WithAlpha(hairline.Alpha*0.6))
	if hindrance != "" {
		card.Opacity(0.5)
	}
	card.Children(func() {
		ui.Row().FillWidth().Height(24).PadX(4).Gap(8).Items(ui.Center).Children(func() {
			icon, tint := lucide.Square, mutedInk
			switch {
			case chosen > 0 && chosen == len(group.names):
				icon, tint = lucide.SquareCheckBig, primaryInk
			case chosen > 0:
				icon, tint = lucide.SquareMinus, primaryInk
			}
			title := kindTitles[group.kind]
			pick := ui.ButtonBase(trf("Select %s", tr(title))).Size(16, 16).Focus(focusLook()).Disabled(hindrance != "")
			pick.Children(func() { ui.Icon(icon).Size(16, 16).Color(tint) })
			if pick.Clicked() {
				group.pickAll(chosen < len(group.names), named)
			}
			mark, label := lucide.ChevronDown, trf("Collapse %s", tr(title))
			if group.folded {
				mark, label = lucide.ChevronRight, trf("Expand %s", tr(title))
			}
			fold := ui.ButtonBase(label).Basis(0).Grow(1).FillHeight().Gap(6).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
			fold.Children(func() {
				look := objectIcons[group.kind]
				ui.Icon(*look.icon).Size(14, 14).Color(look.color)
				ui.Text(tr(title)).FontSize(12).Weight(gfx.WeightSemibold).Color(ink.WithAlpha(0.9))
				ui.Spacer()
				ui.Row().Height(18).PadX(4).Radius(9).Background(muted.WithAlpha(muted.Alpha * 0.6)).Items(ui.Center).Children(func() {
					ui.Textf("%d/%d", chosen, len(group.names)).FontSize(10).Mono().Color(mutedInk)
				})
				if hindrance != "" {
					ui.Row().Height(20).PadX(6).Radius(4).Border(1, cancelledFill.WithAlpha(0.2)).Background(cancelledFill.WithAlpha(0.1)).Items(ui.Center).Children(func() {
						ui.Text(tr(hindrance)).FontSize(10).Weight(gfx.WeightMedium).Color(warnInk)
					})
				}
				ui.Icon(mark).Size(14, 14).Color(mutedInk)
			})
			if fold.Clicked() {
				group.folded = !group.folded
			}
		})
		if group.folded {
			return
		}
		ui.Column().FillWidth().PadSides(4, 4, 0, 24).Gap(2).Children(func() {
			shown := 0
			for i, name := range group.names {
				if !named(name) || d.onlyPicked && !group.picked[i] {
					continue
				}
				shown++
				ui.Key(name)
				d.declareObject(group, i, hindrance == "")
			}
			if shown == 0 {
				smallText(tr("No matches")).Margin(4)
			}
		})
	})
}

func (d *dataTransfer) declareObject(group *movedKind, i int, movable bool) {
	name, look := group.names[i], objectIcons[group.kind]
	ui.Row().FillWidth().Height(24).Shrink(0).Gap(8).Items(ui.Center).Children(func() {
		row := ui.ToggleBase(&group.picked[i], name).Row().Basis(0).Grow(1).MinWidth(0).FillHeight().PadX(6).Gap(8).Radius(4).Items(ui.Center).
			Justify(ui.Start).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Disabled(!movable)
		row.Children(func() {
			tickBox(group.picked[i])
			ui.Icon(*look.icon).Size(14, 14).Shrink(0).Color(look.color)
			ui.Text(name).FontSize(12).Color(ink.WithAlpha(0.8)).Ellipsis()
		})
		if group.kind != tableKind || !group.picked[i] {
			return
		}
		d.declareEdits(name)
	})
}

func (d *dataTransfer) declareOptions(w *workspace) {
	ui.Column().Gap(4).Children(func() {
		fieldLabel(tr("Transfer content"))
		option := func(content, label, about string) {
			line := radioLine(&d.content, content, label, 14, func() ui.Box {
				return ui.Row().Gap(8).Children(func() {
					ui.Text(tr(label)).FontSize(12).LineHeight(16).Color(ink)
					if about != "" {
						smallText(tr(about)).Opacity(0.7)
					}
				})
			})
			line.Height(16)
		}
		option(structureAndData, "Structure and data", "")
		option(structureOnly, "Structure only", "Create table and object structures only, no data")
		option(dataOnly, "Data only", "Copy data only into existing target tables")
	})
	strategies := d.strategies()
	if !slices.Contains(strategies, d.strategy) {
		d.strategy = keepAndAdd
	}
	line := func(label string, field func()) {
		ui.Row().Height(32).Gap(12).Items(ui.Center).Children(func() {
			fieldLabel(tr(label))
			field()
		})
	}
	line("Target table handling", func() {
		fitting("Target table handling", &d.strategy, strategies, func(strategy string) string { return tr(strategyLabel(d.content, strategy)) }).Self(ui.Center)
	})
	if d.strategy == skipDuplicates {
		smallText(tr("Direct MySQL only. Inserts one row at a time, skipping primary and unique key conflicts. Other errors are reported. Slower, with no rollback of earlier inserts."))
	}
	if len(d.abilities.Kinds) > 0 {
		if d.content == dataOnly {
			smallText(tr("Rebuild is unavailable for data-only transfers. Select structure and data or structure only."))
		} else if !d.abilities.Rebuild {
			smallText(tr("The selected target engine does not support rebuilding target tables."))
		}
	}
	toggle := func(label, about string, on *bool) {
		ui.Column().FillWidth().Gap(4).Children(func() {
			ui.Row().Gap(12).Items(ui.Center).Children(func() {
				fieldLabel(tr(label))
				settingSwitch(label, on, 24, 14)
			})
			ui.Wrap(tr(about)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		})
	}
	if d.canCommitOnce() {
		toggle("One transaction per table", "MySQL InnoDB append only, with foreign key checks enabled. Failure or cancellation rolls back writes to the current table. Committed tables and new structures remain.", &d.oneTransaction)
	}
	if d.canSkipChecks() {
		toggle("Temporarily disable foreign key checks on the target", "Applies only to this transfer and is restored automatically. The target database does not recheck existing rows when checks resume.", &d.skipChecks)
	}
	cases := []string{"preserve", "lower", "upper"}
	caseName := func(id string) string {
		return tr(map[string]string{"preserve": "Preserve", "lower": trIn("transfer.tableNameCaseLower", "Lowercase"), "upper": trIn("transfer.tableNameCaseUpper", "Uppercase")}[id])
	}
	line("Target table name case", func() { fitting("Target table name case", &d.tableCase, cases, caseName).Self(ui.Center) })
	line("Target column name case", func() { fitting("Target column name case", &d.columnCase, cases, caseName).Self(ui.Center) })
	if d.abilities.StripNotNull && d.content != dataOnly {
		toggle("Strip NOT NULL constraints", "Cross-dialect table creation only: omit NOT NULL constraints on non-primary-key columns (e.g. for dialects like Oracle that treat empty strings as NULL). Same-dialect transfers keep native DDL unchanged.", &d.nullable)
	}
	line("Batch size", func() { ui.TextField(&d.batch, tr("Batch size"), tr("Automatic")).Width(96).Height(28) })
	line("Operation timeout (seconds)", func() {
		fitting("Operation timeout", &d.ownTimeout, []bool{false, true}, func(own bool) string {
			if own {
				return tr("Custom")
			}
			return tr("Inherit connections")
		}).Self(ui.Center)
		if d.ownTimeout {
			ui.TextField(&d.timeout, tr("Seconds"), "").Width(96).Height(28)
		}
	})
	if hint := d.timeoutHint(); hint != "" {
		ui.Wrap(tr(hint)).FontSize(12).LineHeight(20).Color(mutedInk).FillWidth()
	}
}
