package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

func (r *dataRun) declare(d *dataCompare) {
	switch {
	case r.comparing():
		ui.Row().FillWidth().PadX(13).PadY(9).Gap(8).Radius(8).Border(1, primaryInk.WithAlpha(0.3)).Background(primaryInk.WithAlpha(0.05)).Items(ui.Center).Children(func() {
			ui.Spinner().Size(14, 14)
			smallText(r.progress())
		})
		return
	case r.task.state != taskDone:
		if r.task.failure != "" {
			failureLine(r.task.failure, &d.failure)
		}
		return
	}
	r.declareSummary(d)
	r.declareTruncated()
	r.declareFilters(d)
	r.declareTables()
	for _, table := range r.tables {
		if table.Status == "different" {
			ui.KeyInt(table.place)
			r.declareTable(d, table)
		}
	}
	r.declareScript()
	r.declareFailed()
}

func (r *dataRun) progress() string {
	return trf("Comparing %d/%d: %s", r.next+1, len(r.pairs), r.pairs[r.next].Source)
}

// totals are how many rows of each kind differ, and how many of them are chosen.
func (r *dataRun) totals() (all, chosen [3]int) {
	for _, table := range r.tables {
		for i := range table.kinds {
			all[i] += table.kinds[i].total
			chosen[i] += table.kinds[i].count()
		}
	}
	return all, chosen
}

func (r *dataRun) statuses() map[string]int {
	counts := map[string]int{}
	for _, table := range r.tables {
		counts[table.Status]++
	}
	return counts
}

func (r *dataRun) summary() string {
	all, _ := r.totals()
	counts := r.statuses()
	if len(r.tables) == 1 && counts["error"] == 0 {
		return trf("Added %d, removed %d, modified %d", all[0], all[1], all[2])
	}
	return trf("Compared %d tables: %d different, %d identical, %d failed; added %d, removed %d, modified %d",
		len(r.tables), counts["different"], counts["same"], counts["error"], all[0], all[1], all[2])
}

// unknownIgnored are the names of ignored columns that no table has, which is a mistake.
func (r *dataRun) unknownIgnored() []string {
	names := slices.Clone(r.ignored)
	for i, pair := range r.pairs {
		if i < len(r.tables) && r.tables[i].Status != "error" {
			names = append(names, pair.Ignored...)
		}
	}
	return slices.DeleteFunc(names, func(name string) bool {
		found, compared := false, false
		for _, table := range r.tables {
			if table.Status != "error" {
				found, compared = found || hasName(table.Columns, name), true
			}
		}
		return found || !compared
	})
}

func (r *dataRun) declareSummary(d *dataCompare) {
	all, chosen := r.totals()
	ui.Row().FillWidth().Pad(13).Gap(8).Radius(8).Border(1, hairline).Items(ui.Start).Children(func() {
		ui.Column().Basis(0).Grow(1).Gap(8).Children(func() {
			ui.Wrap(r.summary()).FontSize(14).LineHeight(20).Color(ink).FillWidth()
			smallText(trf("Selected: added %d, removed %d, modified %d", chosen[0], chosen[1], chosen[2]))
			same := 0
			for _, table := range r.tables {
				same += table.IgnoredOnly
			}
			if same > 0 {
				smallText(trf("%d more rows differ only in ignored columns and count as identical", same))
			}
			if unknown := r.unknownIgnored(); len(unknown) > 0 {
				ui.Wrap(trf("Ignored columns not found in any compared table: %s", strings.Join(unknown, ", "))).FontSize(12).LineHeight(16).Color(noticeInk).FillWidth()
			}
		})
		if all[0]+all[1]+all[2] > 0 && enabled(workButton(tr("Export Diffs (XLSX)"), outlineButton, &lucide.Download), !r.exporting).Clicked() {
			ui.After(r.export)
		}
	})
}

func (r *dataRun) declareTruncated() {
	var lines []string
	for _, table := range r.tables {
		if table.Truncated {
			lines = append(lines, "• "+trf("%s: %d source rows, %d target rows, compared the first %d rows only", table.Source, table.SourceRows, table.TargetRows, table.Budget))
		}
	}
	if len(lines) > 0 {
		alertBox(tr("Some tables were not compared in full"), tr("Tables above the single-compare limit were inspected only over a subset, so changes outside it are not reported. Synchronization SQL is disabled for these results; narrow the range and run complete comparisons in batches."), strings.Join(lines, "\n"))
	}
}

// alertBox is a warning of several parts, which are translated already.
func alertBox(parts ...string) {
	ui.Column().FillWidth().PadX(12).PadY(8).Gap(4).Radius(6).Border(1, cancelledFill.WithAlpha(0.3)).Background(cancelledFill.WithAlpha(0.1)).Children(func() {
		for i, part := range parts {
			ui.KeyInt(i)
			ui.Wrap(part).FontSize(12).LineHeight(16).Color(noticeInk).FillWidth()
		}
	})
}

// stayingButton is a button that stays pressed.
func stayingButton(label string, on bool) ui.Box {
	button := workButton(label, outlineButton, nil)
	if on {
		button.Border(1, primaryInk)
	}
	return button
}

func (r *dataRun) declareFilters(d *dataCompare) {
	all, _ := r.totals()
	ui.Column().FillWidth().Pad(13).Gap(12).Radius(8).Border(1, hairline).Children(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			for i, kind := range differenceKinds {
				if stayingButton(fmt.Sprintf("%s · %d", kind.name(), all[i]), !d.hidden[i]).Clicked() {
					d.hidden[i] = !d.hidden[i]
				}
			}
			ui.Spacer()
			if stayingButton(tr("Side-by-side"), d.beside).Clicked() {
				d.beside = !d.beside
			}
			ui.Select(&d.limit, []int{50, 100, 200, 500}, func(limit int) string { return trf("Preview %d", limit) }).
				Label(tr("Preview rows")).FontSize(12).Width(128).Height(28)
		})
		ui.Row().FillWidth().Gap(8).Children(func() {
			for _, kind := range differenceKinds {
				if enabled(workButton(trf("Select all %s", kind.name()), outlineButton, nil), r.settled()).Clicked() {
					ui.After(func() { r.choose(kind, true) })
				}
			}
			if enabled(workButton(tr("Clear all selections"), outlineButton, nil), r.settled()).Clicked() {
				ui.After(func() {
					for _, table := range r.tables {
						for i := range table.kinds {
							table.kinds[i].choose(false)
						}
					}
					r.replan()
				})
			}
		})
	})
}

func (r *dataRun) declareTables() {
	cells := func(row ui.Box, cell ...func()) {
		row.FillWidth().Shrink(0).PadX(12).Gap(12).Items(ui.Start).Children(func() {
			for i, content := range cell {
				ui.KeyInt(i)
				box := ui.Column().MinWidth(0)
				switch i {
				case 0, 1:
					box.Basis(0).Grow(1)
				case 2:
					box.Width(90)
				default:
					box.Basis(0).Grow(3)
				}
				box.Children(content)
			}
		})
	}
	ui.Column().FillWidth().Radius(8).Border(1, hairline).Clip().Children(func() {
		head := func(text string) func() {
			return func() { ui.Text(text).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink) }
		}
		cells(ui.Row().PadY(8).Background(muted), head(tr("Table")), head(tr("Target table")), head(tr("Status")), head(tr("Details")))
		ui.Scroll().FillWidth().MaxHeight(224).Lazy().Children(func() {
			for _, table := range r.tables {
				ui.KeyInt(table.place)
				cells(ui.Row().PadY(8).Draw(drawUpperEdge), func() {
					ui.Text(table.Source).FontSize(12).LineHeight(16).Mono().Color(ink).Ellipsis()
				}, func() {
					ui.Text(table.Target).FontSize(12).LineHeight(16).Mono().Color(mutedInk).Ellipsis()
				}, func() {
					label, tint, fill := trIn("dataCompare.statusSame", "Same"), success, success
					switch table.Status {
					case "different":
						label, tint, fill = "Different", noticeInk, amber500
					case "error":
						label, tint, fill = "Failed", danger, danger
					}
					ui.Row().Children(func() {
						ui.Row().Height(20).PadX(8).Radius(4).Items(ui.Center).Background(fill.WithAlpha(0.15)).Children(func() {
							ui.Text(tr(label)).FontSize(11).Color(tint)
						})
					})
				}, func() { table.declareDetails() })
			}
		})
	})
}

func (t *dataTable) declareDetails() {
	line := func(text string, tint gfx.Color) {
		ui.Wrap(text).FontSize(12).LineHeight(16).Color(tint).FillWidth()
	}
	if t.Status == "error" {
		line(errorMarker.ReplaceAllString(t.Error, ""), danger)
		return
	}
	ui.Column().FillWidth().Gap(4).Children(func() {
		line(trf("Added %d, removed %d, modified %d", t.Added, t.Removed, t.Modified), mutedInk)
		line(trf("Source %d rows, target %d rows; full compare completed", t.SourceRows, t.TargetRows), mutedInk)
		if t.Truncated {
			line(trf("Inspected a subset (up to %d rows per side); synchronization disabled", t.Budget), noticeInk)
		}
		line(trf("Key columns: %s", strings.Join(t.Keys, ", ")), mutedInk)
		if t.Status == "different" {
			chosen := 0
			for i := range t.kinds {
				chosen += t.kinds[i].count()
			}
			line(trf("Selected %d/%d", chosen, t.Added+t.Removed+t.Modified), mutedInk)
		}
	})
}

func (r *dataRun) declareTable(d *dataCompare, table *dataTable) {
	ui.Column().FillWidth().Radius(8).Border(1, hairline).Clip().Children(func() {
		head := ui.ButtonBase(table.Source).FillWidth().Height(37).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Justify(ui.Start).Background(muted.WithAlpha(muted.Alpha * 0.3)).Focus(focusLook())
		head.Children(func() {
			mark := lucide.ChevronDown
			if table.folded {
				mark = lucide.ChevronRight
			}
			ui.Icon(mark).Size(16, 16).Color(ink)
			ui.Text(table.Source).FontSize(14).Mono().Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			ui.Text("→").FontSize(14).Color(mutedInk)
			ui.Text(table.Target).FontSize(14).Mono().Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis()
		})
		if head.Clicked() {
			table.folded = !table.folded
		}
		if table.folded {
			return
		}
		ui.Column().FillWidth().Pad(12).Gap(12).Draw(drawUpperEdge).Children(func() {
			for i, kind := range differenceKinds {
				if !d.hidden[i] && table.kinds[i].total > 0 {
					ui.KeyInt(i)
					r.declareKind(d, table, kind)
				}
			}
		})
	})
}

func (r *dataRun) declareKind(d *dataCompare, table *dataTable, kind differenceKind) {
	rows := &table.kinds[kind]
	usable := table.Eligible && r.settled()
	shown := rows.total
	if !rows.all {
		shown = min(shown, d.limit)
	}
	ui.Column().FillWidth().Radius(8).Border(1, hairline).Clip().Children(func() {
		ui.Row().FillWidth().Height(41).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.2)).DrawOver(drawLowerEdge).Children(func() {
			fieldLabel(kind.name())
			smallText(fmt.Sprintf("%d/%d", rows.count(), rows.total))
			ui.Spacer()
			for _, on := range []bool{true, false} {
				label := trf("Clear %s", kind.name())
				if on {
					label = trf("Select all %s", kind.name())
				}
				if enabled(workButton(label, quietButton, nil).Height(24), usable).Clicked() {
					ui.After(func() {
						rows.choose(on)
						r.replan()
					})
				}
			}
			if rows.total > d.limit {
				label := trf("Show all %d", rows.total)
				if rows.all {
					label = tr("Show less")
				}
				if workButton(label, quietButton, nil).Height(24).Clicked() {
					rows.all = !rows.all
				}
			}
		})
		height := float32(56)
		if d.beside {
			height = 112
		}
		if d.beside {
			ui.Key("beside") // the rows have other heights
		}
		ui.List(&rows.list, shown, func(listed ui.ListRow) {
			listed.Element.FillWidth()
			listed.Element.Children(func() { r.declareRow(d, table, kind, listed.Index, usable) })
		}).Label(kind.name() + tr(" rows")).FillWidth().Height(min(float32(shown)*height, 288))
		if left := rows.total - shown; left > 0 {
			ui.Row().FillWidth().PadX(12).PadY(8).Draw(drawUpperEdge).Children(func() {
				smallText(trf("%d more rows hidden in preview", left))
			})
		}
	})
}

// differenceText is a value as the user reads it.
func differenceText(value comparedValue) string {
	if len(value) == 0 || bytes.Equal(value, []byte("null")) {
		return "NULL"
	}
	var text string
	if value[0] == '"' && json.Unmarshal(value, &text) == nil {
		return text
	}
	return string(value)
}

func cutText(text string, most int) string {
	if runes := []rune(text); len(runes) > most {
		return string(runes[:most-3]) + "..."
	}
	return text
}

func (row *comparedRow) keyText() string {
	keys := make([]string, len(row.Key))
	for i, key := range row.Key {
		keys[i] = key.column + "=" + differenceText(key.value)
	}
	return strings.Join(keys, ", ")
}

// text is the row in a line: its values, or what changes.
func (row *comparedRow) text(kind differenceKind) string {
	parts := make([]string, len(row.Values))
	for i, value := range row.Values {
		switch kind {
		case addedRows:
			parts[i] = value.Column + "=" + differenceText(value.Source)
		case removedRows:
			parts[i] = value.Column + "=" + differenceText(value.Target)
		default:
			parts[i] = value.Column + ": " + differenceText(value.Target) + " -> " + differenceText(value.Source)
		}
	}
	if kind == modifiedRows {
		return cutText(strings.Join(parts, ", "), 220)
	}
	return cutText(strings.Join(parts, ", "), 160)
}

func (r *dataRun) declareRow(d *dataCompare, table *dataTable, kind differenceKind, i int, usable bool) {
	row := r.row(table, kind, i)
	if row == nil {
		ui.Row().FillWidth().Height(52).PadX(12).Items(ui.Center).Children(func() { smallText(tr("Loading...")) })
		return
	}
	rows := &table.kinds[kind]
	on := rows.takes(i)
	line := ui.ToggleBase(&on, cmp.Or(row.keyText(), row.text(kind))).Row().FillWidth().PadX(12).PadY(8).Gap(12).Items(ui.Start).Justify(ui.Start).
		Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4))).Focus(focusLook()).Disabled(!usable)
	line.Children(func() {
		ui.Row().PadTop(1).Children(func() { declareSquare(on) })
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
			if key := row.keyText(); key != "" { // rows of a table the target does not have need none
				ui.Text(key).FontSize(12).LineHeight(16).Mono().Color(ink).Ellipsis()
			}
			if !d.beside {
				ui.Wrap(row.text(kind)).FontSize(12).LineHeight(16).Color(mutedInk).OverflowWrap(ui.OverflowWrapAnywhere).FillWidth()
				return
			}
			ui.Row().FillWidth().MarginTop(4).Gap(8).Items(ui.Stretch).Children(func() {
				row.declareSide("Target", gfx.RGB(251, 44, 54), kind != addedRows, false)
				row.declareSide("Source", gfx.RGB(0, 201, 80), kind != removedRows, true)
			})
		})
	})
	if line.Changed() {
		ui.After(func() {
			rows.toggle(i)
			r.replan()
		})
	}
}

// declareSide is the row of one side, or that there is none.
func (row *comparedRow) declareSide(name string, tint gfx.Color, there, source bool) {
	ui.Key(name)
	side := ui.Column().Basis(0).Grow(1).MinWidth(0).PadX(8).PadY(4).Radius(4).Border(1, hairline)
	if there {
		side.Background(tint.WithAlpha(0.1))
	} else {
		side.Background(muted.WithAlpha(muted.Alpha * 0.3))
	}
	side.Children(func() {
		ui.Text(sideName(name)).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).MarginBottom(4)
		if !there {
			smallText(tr("No row"))
			return
		}
		for i, value := range row.Values {
			ui.KeyInt(i)
			text := differenceText(value.Target)
			if source {
				text = differenceText(value.Source)
			}
			if text == "" {
				text = `""`
			}
			ui.Row().FillWidth().Gap(6).Children(func() {
				ui.Text(value.Column).FontSize(12).LineHeight(16).Mono().Shrink(0).Color(mutedInk)
				ui.Text(strings.ReplaceAll(cutText(text, 512), "\n", " ")).FontSize(12).LineHeight(16).Mono().Color(ink).Ellipsis().EllipsisTooltip(true)
			})
		}
	})
}

func (r *dataRun) declareScript() {
	counts := r.statuses()
	switch {
	case !r.planned:
		ui.Text(tr("Updating sync plan...")).FontSize(14).Color(mutedInk)
	case r.plan.SQL != "":
		ui.Column().FillWidth().Gap(4).Children(func() {
			if r.left != "" {
				smallText(r.left)
			}
			fieldLabel(tr("Sync SQL"))
			ui.Column().FillWidth().Height(192).Radius(6).Border(1, hairline).Clip().Children(func() {
				r.preview.fill(muted.WithAlpha(muted.Alpha*0.2), previewLineHeight)
			})
		})
	case counts["different"]+counts["error"] == 0:
		ui.Text(tr("Data is identical, no sync SQL needed")).FontSize(14).Color(mutedInk)
	default:
		ui.Text(tr("No differences are selected for execution")).FontSize(14).Color(mutedInk)
	}
}

func (r *dataRun) declareFailed() {
	if len(r.failed) == 0 || r.syncing() {
		return
	}
	ui.Column().FillWidth().Gap(4).Children(func() {
		ui.Text(r.syncSummary()).FontSize(12).Weight(gfx.WeightMedium).Color(danger)
		ui.Scroll().FillWidth().MaxHeight(128).Pad(8).Gap(4).Radius(8).Border(1, hairline).Background(danger.WithAlpha(0.05)).Lazy().Children(func() {
			for i, failed := range r.failed {
				ui.KeyInt(i)
				ui.Wrap(errorMarker.ReplaceAllString(failed.Error, "") + " — " + cutText(failed.SQL, 83)).FontSize(12).LineHeight(16).Mono().Color(danger).
					OverflowWrap(ui.OverflowWrapAnywhere).FillWidth()
			}
		})
	})
}

func (d *dataCompare) declareButtons(w *workspace, held bool) {
	run := d.run
	if run == nil || run.comparing() || run.task.state != taskDone {
		ui.Spacer()
		if run != nil && run.comparing() {
			smallText(run.progress())
			if workButton(tr("Cancel"), outlineButton, nil).Clicked() {
				ui.After(func() { d.clear(w) })
			}
		}
		if workButton(tr("Close"), outlineButton, nil).Clicked() {
			ui.After(d.leave)
		}
		if enabled(workButton(trIn("dataCompare.compare", "Compare Data"), primaryButton, &lucide.GitCompareArrows), d.ready()).Clicked() {
			ui.After(func() { d.compare(w) })
		}
		return
	}
	if enabled(workButton(tr("Close"), outlineButton, nil), !held).Clicked() {
		ui.After(d.leave)
	}
	if enabled(workButton(tr("Compare Again"), outlineButton, &lucide.RotateCcw), d.ready()).Clicked() {
		ui.After(func() { d.compare(w) })
	}
	plan := run.plan
	text := trf("Plan: %d inserts, %d updates, %d deletes, %d statements", plan.Inserts, plan.Updates, plan.Deletes, plan.Statements)
	switch {
	case run.syncing():
		text = trf("Executing: %d/%d", run.done, plan.Statements)
	case !run.planned:
		text = tr("Updating sync plan...")
	}
	smallText(text).Ellipsis().EllipsisTooltip(true)
	ui.Spacer()
	if enabled(workButton(tr("Copy SQL"), outlineButton, &lucide.Copy), run.planned && plan.SQL != "").Clicked() {
		w.copyAs(plan.SQL, tr("Copied to clipboard"))
	}
	if run.transaction != "" {
		smallText(tr("Awaiting Commit or Rollback"))
		if enabled(workButton(tr("Rollback"), outlineButton, nil), !run.resolving).Clicked() {
			ui.After(func() { run.commit(false, func() {}) })
		}
		if enabled(workButton(tr("Commit"), primaryButton, nil), !run.resolving && !run.broken).Clicked() {
			ui.After(func() { run.commit(true, func() {}) })
		}
		return
	}
	if d.transactions {
		smallCheck(&d.hold, tr("Manual Transaction")).Tooltip(tr("Changes wait for Commit or Rollback. An error rolls back the transaction.")).Disabled(!run.settled())
	}
	if run.syncing() {
		ui.Spinner().Size(14, 14)
	}
	if enabled(workButton(tr("Execute Sync"), primaryButton, &lucide.Play), run.executable()).Clicked() {
		ui.After(func() { run.execute(d.hold && d.transactions) })
	}
}
