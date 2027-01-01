package main

import (
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

func (f *fanOut) declare(w *workspace) {
	if !f.open {
		return
	}
	title := tr("Multi-database execution")
	body, footer := func() { f.declareChoice(w) }, func() { f.declareChoiceButtons(w) }
	switch b := f.batch; {
	case b != nil && b.merging:
		title, body, footer = tr("Merged result view"), func() { f.declareMerged(b) }, func() { f.declareBatchButtons(w, b) }
	case b != nil:
		title, body, footer = trf("Execution progress (%d/%d)", b.done(), len(b.items)), func() { f.declareProgress(w, b) }, func() { f.declareBatchButtons(w, b) }
	case f.groups.managing:
		title = tr("Manage groups")
		body, footer = func() { f.declareGroups(w) }, func() {
			ui.Spacer()
			if textButton("Close", outlineButton, nil).Clicked() {
				f.groups.managing = false
			}
		}
	}
	bounds := ui.PageBounds()
	dismissed, closed := dialog{name: "several databases", title: title, icon: &lucide.Layers, calm: true, stays: true, fills: true,
		width: min(1080, bounds.Width-32), height: min(bounds.Height*0.88, 860)}.declare(body, footer)
	if dismissed || closed {
		f.close()
	}
	f.declareQuestion(w)
	f.declareNaming(w)
	f.declareDeleting(w)
	f.declareLeaving(w)
}

// close puts the dialog away. A batch goes on without it.
func (f *fanOut) close() {
	if f.batch != nil || f.question.asking {
		f.open = false
		return
	}
	f.leave(func() { f.open = false })
}

// The choice of the targets.

func (f *fanOut) declareChoice(w *workspace) {
	wide := ui.PageBounds().Width >= 768
	about := ui.Row().FillWidth().Shrink(0).Gap(12)
	about.Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
			ui.Text(tr("SQL preview")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
			ui.Scroll().FillWidth().MaxHeight(96).Radius(6).Background(muted.WithAlpha(0.5)).Children(func() {
				ui.Wrap(f.sql).FontSize(12).LineHeight(20).Mono().Color(ink).FillWidth().PadX(12).PadY(8)
			})
		})
		side := float32(320)
		if !wide {
			side = 240
		}
		ui.Column().Width(side).Shrink(0).Gap(8).Children(func() { f.declareGroupChoice(w) })
	})
	ui.Row().FillWidth().Shrink(0).MarginTop(12).Gap(8).Items(ui.Center).Children(func() {
		const hint = "Search connections, databases, schemas..."
		ui.TextField(&f.search, tr(hint), tr(hint)).Icon(lucide.Search).Height(32).AutoFocus().FontSize(12).Basis(0).Grow(1)
		if enabled(saidButton(trIn("multiDbExecute.clearTargets", "Clear"), outlineButton, nil), len(f.chosen) > 0).Clicked() {
			f.groups.current, f.chosen, f.touched = "", nil, true
			f.check(w, nil)
		}
	})
	ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).MarginTop(12).Gap(12).Children(func() {
		ui.Column().Basis(0).Grow(1.15).MinWidth(0).FillHeight().Radius(6).Border(1, hairline).Children(func() {
			ui.Scroll().Fill().Children(func() {
				ui.Column().FillWidth().Pad(8).Gap(4).Children(func() { f.declareTargets(w) })
			})
		})
		ui.Column().Basis(0).Grow(0.85).MinWidth(0).FillHeight().Radius(6).Border(1, hairline).Children(func() { f.declareChosen(w) })
	})
	f.declareState()
}

func (f *fanOut) declareGroupChoice(w *workspace) {
	ui.Row().FillWidth().Height(20).Items(ui.Center).Children(func() {
		ui.Text(tr("Execution target group")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis()
		ui.Spacer()
		if workButton("Manage groups", quietButton, &lucide.Settings2).Height(24).PadX(6).Clicked() {
			f.groups.managing = true
		}
	})
	ids, labels := []string{""}, map[string]string{"": tr("Select a target group")}
	for _, group := range savedTargetGroups() {
		if group.Kind == f.kind {
			ids = append(ids, group.ID)
			labels[group.ID] = group.Name + " · " + trf("%d selected", len(group.Targets))
		}
	}
	current := f.groups.current
	if ui.Select(&current, ids, func(id string) string { return labels[id] }).Label(tr("Execution target group")).FillWidth().Height(32).Changed() {
		ui.After(func() { f.take(w, current) })
	}
	ui.Row().FillWidth().Gap(4).Children(func() {
		smallText(tr("Database type") + ":")
		smallText(f.kind).Color(ink).Weight(gfx.WeightSemibold)
		ui.Spacer()
		smallText(trf("%d selected", len(f.chosen)))
	})
}

func (f *fanOut) declareTargets(w *workspace) {
	shown := false
	for _, c := range f.usable(w) {
		place := target{ConnectionID: c.ID}
		if !f.shows(w, c) {
			continue
		}
		shown = true
		ui.Key(c.ID)
		ui.Column().FillWidth().Radius(6).Border(1, hairline).Children(func() {
			f.declarePlace(w, place, 0, c.Name, func() { brandImage(c.brand(), 16) })
			if f.unfolded[place] {
				rule()
				ui.Column().FillWidth().PadX(8).PadY(4).Children(func() { f.declareInside(w, c) })
			}
		})
	}
	if !shown {
		ui.Text(tr("No executable targets are available.")).FontSize(14).Color(mutedInk).Margin(20).Self(ui.Center)
	}
}

// shows reports whether the search finds a connection, or something in it that is known.
func (f *fanOut) shows(w *workspace, c *connection) bool {
	return f.finds(c) || f.unfolded[target{ConnectionID: c.ID}] && slices.ContainsFunc(f.databases(w, c.ID), func(name string) bool { return f.showsDatabase(w, c, name) })
}

func (f *fanOut) showsDatabase(w *workspace, c *connection, name string) bool {
	return f.finds(c, name) || len(f.targetsIn(w, target{ConnectionID: c.ID, Database: name})) > 0
}

func (f *fanOut) declareInside(w *workspace, c *connection) {
	place := target{ConnectionID: c.ID}
	if f.single() {
		f.declareLeaf(w, place, tr("Connection-level target"))
		return
	}
	for _, name := range f.databases(w, c.ID) {
		if !f.showsDatabase(w, c, name) {
			continue
		}
		at, label := target{ConnectionID: c.ID, Database: name}, name
		if name == "" {
			label = tr("default database")
		}
		ui.Key(name)
		if !w.targetsSchemas(c.ID) || name == "" {
			f.declareLeaf(w, at, label)
			continue
		}
		f.declarePlace(w, at, 1, label, nil)
		found := f.names[at]
		if !f.unfolded[at] || found == nil {
			continue
		}
		ui.Column().FillWidth().PadLeft(24).Children(func() {
			for _, schema := range found.list {
				if f.finds(c, name, schema) {
					ui.Key(schema)
					f.declareLeaf(w, target{ConnectionID: c.ID, Database: name, Schema: schema}, schema)
				}
			}
		})
	}
}

// declarePlace is the line of a connection or a database that can be unfolded.
func (f *fanOut) declarePlace(w *workspace, place target, depth int, name string, picture func()) {
	height, size := float32(34), float32(14)
	if depth > 0 {
		height, size = 26, 12
	}
	ui.Row().FillWidth().Height(height).Shrink(0).PadX(6).Gap(4).Radius(4).Items(ui.Center).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.6))).Children(func() {
		label, icon := "Expand", lucide.ChevronRight
		if f.unfolded[place] {
			label, icon = "Collapse", lucide.ChevronDown
		}
		if ui.ButtonBase(tr(label)+": "+name).Size(18, 18).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).
			Children(func() { ui.Icon(icon).Size(14, 14).Color(ink) }).Clicked() {
			ui.After(func() { f.unfold(w, place) })
		}
		f.declareTick(w, place, name, size, picture)
		found := f.names[place]
		if found == nil {
			return
		}
		if found.loading {
			turning(14, mutedInk)
		}
		if found.failure != "" {
			ui.Icon(lucide.TriangleAlert).Size(14, 14).Shrink(0).Color(danger).Hit(ui.ID(), found.failure).Tooltip(found.failure)
			if iconButton("Retry validation", lucide.RefreshCw).Clicked() {
				ui.After(func() { f.load(w, place, func() {}) })
			}
		}
	})
}

func (f *fanOut) declareLeaf(w *workspace, at target, name string) {
	ui.Row().FillWidth().Height(26).Shrink(0).PadX(6).Radius(4).Items(ui.Center).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.6))).Children(func() {
		f.declareTick(w, at, name, 12, nil)
	})
}

// declareTick chooses all that is in a place.
func (f *fanOut) declareTick(w *workspace, place target, name string, size float32, picture func()) {
	inside := f.targetsIn(w, place)
	chosen := 0
	for _, at := range inside {
		if slices.Contains(f.chosen, at) {
			chosen++
		}
	}
	icon, tint := lucide.Square, mutedInk
	switch {
	case chosen == 0:
	case chosen == len(inside):
		icon, tint = lucide.SquareCheckBig, primaryInk
	default:
		icon, tint = lucide.SquareMinus, primaryInk
	}
	line := ui.ButtonBase(name).FillHeight().Basis(0).Grow(1).MinWidth(0).Gap(8).Radius(4).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
	line.Children(func() {
		ui.Icon(icon).Size(16, 16).Shrink(0).Color(tint)
		if picture != nil {
			picture()
		}
		text := ui.Text(name).FontSize(size).Color(ink).Ellipsis().MinWidth(0)
		if picture != nil {
			text.Weight(gfx.WeightMedium)
		}
	})
	if line.Clicked() {
		ui.After(func() { f.toggle(w, place) })
	}
}

func (f *fanOut) declareChosen(w *workspace) {
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Text(tr("Selected targets")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		ui.Spacer()
		f.declareCount("", len(f.chosen))
	})
	if len(f.chosen) == 0 {
		ui.Text(tr("No executable targets are available.")).FontSize(14).Color(mutedInk).Margin(20).Self(ui.Center)
		return
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Pad(8).Gap(4).Children(func() {
			for i, at := range f.chosen {
				ui.KeyInt(i)
				name := w.targetName(at)
				ui.Row().FillWidth().Radius(6).Border(1, hairline).PadX(8).PadY(6).Gap(8).Items(ui.Center).Children(func() {
					ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
						ui.Text(name).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).Ellipsis().EllipsisTooltip(true)
						problem, known := f.checked[at]
						text, tint := tr("Target is valid"), succeededFill
						switch {
						case !known:
							text, tint = tr("Waiting for target validation"), mutedInk
						case problem != "":
							text, tint = tr(problem), danger
						}
						ui.Wrap(text).FontSize(11).LineHeight(15).Color(tint).FillWidth()
					})
					if iconButton("Remove target", lucide.X).Clicked() {
						ui.After(func() { f.drop(w, at) })
					}
				})
			}
		})
	})
}

// declareCount is a number in a small frame, with a word before it.
func (f *fanOut) declareCount(word string, count int) {
	text := strings.TrimSpace(word + " " + trf("%d", count))
	ui.Row().Height(20).PadX(8).Radius(10).Shrink(0).Border(1, hairline).Items(ui.Center).Children(func() {
		ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
	})
}

// declareState is the line over the buttons: how the SQL will run and what is in the way.
func (f *fanOut) declareState() {
	ui.Flow().FillWidth().Shrink(0).PadY(8).Gap(8).LineGap(2).Items(ui.Center).Children(func() {
		how := "Serial execution; continue after failures"
		if f.parallel {
			how = "Parallel execution; continue after failures"
		}
		smallText(tr(how))
		switch wrong := f.wrong(); {
		case f.checking || f.question.asking:
			turning(12, mutedInk)
			smallText(tr("Loading..."))
		case wrong > 0:
			smallText(trf("%d invalid target(s)", wrong)).Color(danger)
		}
		if f.changed() {
			smallText(tr("Target selection modified")).Color(warning)
		}
	})
}

func (f *fanOut) declareChoiceButtons(w *workspace) {
	savable := f.fine() && !f.checking
	group := targetGroupOf(f.groups.current)
	if enabled(workButton("Save as group", outlineButton, nil), savable).Clicked() {
		f.askName(savesAs, nil)
	}
	if group != nil {
		if enabled(workButton("Save changes", outlineButton, nil), savable && f.changed()).Clicked() {
			f.askName(savesChanges, group)
		}
		if enabled(workButton("Save as new group", outlineButton, nil), savable).Clicked() {
			f.askName(savesCopy, group)
		}
	}
	ui.Spacer()
	if workButton("Cancel", outlineButton, nil).Clicked() {
		ui.After(f.close)
	}
	order := "Switch to parallel"
	if f.parallel {
		order = "Switch to serial"
	}
	if workButton(order, outlineButton, nil).Clicked() {
		f.parallel = !f.parallel
	}
	if enabled(saidButton(trIn("multiDbExecute.execute", "Execute"), primaryButton, &lucide.Play), f.fine() && !f.checking && !f.question.asking).Clicked() {
		ui.After(func() { f.execute(w) })
	}
}

// The saved groups.

func (f *fanOut) declareGroups(w *workspace) {
	noteText("Target groups are reusable SQL execution targets and do not change connection groups.")
	groups := savedTargetGroups()
	if len(groups) == 0 {
		ui.Column().FillWidth().MarginTop(12).Pad(24).Radius(6).Border(1, hairline).Items(ui.Center).Children(func() {
			ui.Text(tr("No target groups")).FontSize(14).Color(mutedInk)
		})
		return
	}
	ui.Scroll().FillWidth().MarginTop(12).Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			for _, group := range groups {
				ui.Key(group.ID)
				ui.Row().FillWidth().PadX(12).PadY(8).Gap(12).Radius(6).Border(1, hairline).Items(ui.Center).Children(func() {
					ui.Icon(lucide.FolderOpen).Size(16, 16).Shrink(0).Color(mutedInk)
					ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
						ui.Text(group.Name).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
						smallText(group.Kind + " · " + trf("%d", len(group.Targets)) + " " + tr("targets"))
					})
					fits, state := group.Kind == f.kind, "Type mismatch"
					if fits {
						state = "Available"
					}
					outlineBadge(tr(state))
					if enabled(taskButton("Load group", lucide.FolderOpen), fits).Clicked() {
						ui.After(func() { f.take(w, group.ID) })
					}
					if taskButton("Rename group", lucide.Pencil).Clicked() {
						f.askName(renames, &group)
					}
					if taskButton("Delete group", lucide.Trash2).Clicked() {
						f.groups.deletes, f.groups.subject = true, group.ID
					}
				})
			}
		})
	})
}

func (f *fanOut) declareNaming(w *workspace) {
	g := &f.groups
	if g.naming == notNaming {
		return
	}
	title := map[groupNaming]string{savesAs: "Save as group", savesChanges: "Save changes", savesCopy: "Save as new group", renames: "Rename group"}[g.naming]
	save, cancel := false, false
	name := strings.TrimSpace(g.name.Text())
	dismissed, closed := dialog{name: "target group name", title: tr(title), width: 420, fills: true}.declare(func() {
		titled("Group name", func() {
			save = ui.TextField(&g.name, tr("Group name"), "").FillWidth().AutoFocus().Submitted()
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		save = enabled(textButton("Save", primaryButton, nil), name != "").Clicked() || save
	})
	switch {
	case save && name != "":
		ui.After(func() {
			if problem := f.saveGroup(w, name, time.Now()); problem != "" {
				w.toaster.Show(tr(problem), "", ui.ToastError)
				return
			}
			w.toaster.Show(tr("Target group saved"), "", ui.ToastSuccess)
			if after := g.after; after != nil {
				g.after = nil
				after()
			}
		})
	case cancel || dismissed || closed:
		g.naming, g.after = notNaming, nil
	}
}

func (f *fanOut) declareDeleting(w *workspace) {
	g := &f.groups
	if !g.deletes {
		return
	}
	group := targetGroupOf(g.subject)
	if group == nil {
		g.deletes = false
		return
	}
	agreed, cancelled := false, false
	cancelID := dialogPart("target group deletion", "cancel")
	dismissed, closed := dialog{name: "target group deletion", title: tr("Delete group"), danger: true, width: 420, focus: cancelID}.declare(func() {
		ui.Wrap(trf("Delete target group “%s”? Connections and databases will not be affected.", group.Name)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		cancelled = textButton("Cancel", outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		agreed = textButton("Delete group", dangerButton, nil).Clicked()
	})
	if agreed {
		ui.After(func() { f.deleteGroup(w) })
	}
	if agreed || cancelled || dismissed || closed {
		g.deletes = false
	}
}

// declareLeaving asks about a changed choice before it is replaced or the dialog closes.
func (f *fanOut) declareLeaving(w *workspace) {
	g := &f.groups
	if g.leaving == nil {
		return
	}
	save, drop, cancel := false, false, false
	dismissed, closed := dialog{name: "changed targets", title: tr("Target selection modified"), width: 480}.declare(func() {
		ui.Wrap(tr("The current target selection has unsaved changes. Save them before continuing?")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel operation", outlineButton, nil).Clicked()
		drop = textButton("Discard changes", outlineButton, nil).Clicked()
		save = enabled(textButton("Save changes", primaryButton, nil), f.fine()).Clicked()
	})
	then := g.leaving
	switch {
	case save:
		g.leaving, g.after = nil, then
		if group := targetGroupOf(g.current); group != nil {
			f.askName(savesChanges, group)
		} else {
			f.askName(savesAs, nil)
		}
	case drop:
		g.leaving, g.current, f.touched = nil, "", false
		ui.After(then)
	case cancel || dismissed || closed:
		g.leaving = nil
	}
}

// declareQuestion asks for the code before dangerous SQL runs everywhere.
func (f *fanOut) declareQuestion(w *workspace) {
	q := &f.question
	if !q.open {
		return
	}
	agreed, cancelled := false, false
	dismissed, closed := dialog{name: "dangerous on several", title: tr("Confirm target execution"), icon: &lucide.TriangleAlert, danger: true, width: 520, fills: true, stays: true}.declare(func() {
		ui.Column().FillWidth().PadY(8).Gap(12).Children(func() {
			ui.Wrap(tr("This SQL statement may modify or delete data irreversibly. Are you sure you want to execute it?")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			ui.Scroll().FillWidth().MaxHeight(96).Children(func() {
				ui.Column().FillWidth().Gap(2).Children(func() {
					smallText(trf("Data sources (%d)", len(f.chosen)))
					for i, at := range f.chosen {
						ui.KeyInt(i)
						smallText("• " + w.targetName(at))
					}
				})
			})
			q.preview.declare()
			ui.Column().FillWidth().Pad(12).Gap(8).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
				ui.Row().FillWidth().Height(24).Items(ui.Center).Children(func() {
					smallText(tr("Type this code to confirm"))
					ui.Spacer()
					icon := lucide.Copy
					if q.copied {
						icon = lucide.Check
					}
					if taskButton("Copy code", icon).Clicked() {
						q.copied = app.SetClipboardText(q.code) == nil
					}
				})
				ui.Text(strings.Join(strings.Split(q.code, ""), " ")).FontSize(18).Mono().Color(ink)
				agreed = ui.TextField(&q.typed, tr("Verification code"), tr("Verification code")).FillWidth().Height(32).Mono().AutoFocus().Submitted()
				ui.Wrap(tr("Asked once per batch; paste it if you copied it.")).FontSize(12).LineHeight(16).Weight(gfx.WeightSemibold).Color(danger).FillWidth()
			})
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton("Cancel", outlineButton, nil).Clicked()
		agreed = enabled(textButton("Execute on this target", dangerButton, nil), q.matches()).Clicked() || agreed
	})
	switch {
	case agreed && q.matches():
		f.question = fanQuestion{}
		ui.After(func() { f.start(w) })
	case cancelled || dismissed || closed:
		f.question = fanQuestion{}
	}
}

// The run.

func (b *fanBatch) declareCounts(f *fanOut) {
	how := trIn("multiDbExecute.serial", "Serial")
	if b.parallel {
		how = trIn("multiDbExecute.parallel", "Parallel")
	}
	ui.Flow().FillWidth().Shrink(0).Gap(8).LineGap(4).Items(ui.Center).Children(func() {
		smallText(trf("Execution progress (%d/%d)", b.done(), len(b.items)))
		outlineBadge(how)
		smallText(trf("Elapsed: %s", taskTime(b.elapsed().Truncate(elapsedStep(b.running())))))
		for _, state := range []fanState{fanSuccess, fanFailed, fanSkipped, fanNotAsked} {
			ui.KeyInt(int(state))
			f.declareCount(state.name(), b.count(state))
		}
	})
	if b.running() {
		ui.Canvas().RequestFrameIn(taskTick)
	}
}

// elapsedStep is how exact the time is: whole seconds while it runs.
func elapsedStep(running bool) time.Duration {
	if running {
		return time.Second
	}
	return time.Millisecond
}

func (s fanState) look() (gfx.Icon, gfx.Color) {
	switch s {
	case fanSuccess:
		return lucide.Check, succeededFill
	case fanFailed:
		return lucide.TriangleAlert, danger
	case fanSkipped:
		return lucide.X, warning
	}
	return lucide.Circle, mutedInk.WithAlpha(0.4)
}

func (f *fanOut) declareProgress(w *workspace, b *fanBatch) {
	b.declareCounts(f)
	ui.Scroll().FillWidth().MarginTop(12).Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			for i, item := range b.items {
				ui.KeyInt(i)
				icon, tint := item.state.look()
				ui.Row().FillWidth().PadX(12).PadY(8).Gap(12).Radius(6).Border(1, hairline).Children(func() {
					ui.Row().Height(20).Shrink(0).Items(ui.Center).Children(func() {
						if item.state == fanRunning {
							turning(16, primaryInk)
						} else {
							ui.Icon(icon).Size(16, 16).Color(tint)
						}
					})
					ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
						name := ui.Text(item.label).FontSize(14).LineHeight(20).Ellipsis().EllipsisTooltip(true)
						switch item.state {
						case fanPending, fanNotAsked:
							name.Color(mutedInk)
						case fanRunning:
							name.Color(primaryInk)
						default:
							name.Color(tint)
						}
						smallText(item.state.name())
						if item.took > 0 {
							smallText(trf("Elapsed: %s", taskTime(item.took)))
						}
						if item.failure != "" {
							ui.Wrap(said(item.failure)).FontSize(12).LineHeight(16).Color(danger).FillWidth()
						}
					})
				})
			}
		})
	})
}

func (f *fanOut) declareBatchButtons(w *workspace, b *fanBatch) {
	ui.Spacer()
	if b.merging {
		if textButton("Back to progress", outlineButton, nil).Clicked() {
			b.merging = false
		}
		if textButton("Export all (Excel)", outlineButton, &lucide.Download).Clicked() {
			ui.After(func() { f.export(w, b) })
		}
	} else if b.running() {
		if enabled(textButton("Cancel batch", dangerButton, &lucide.X), !b.cancelled).Clicked() {
			b.cancel()
		}
		if textButton("Minimize", outlineButton, nil).Clicked() {
			f.open = false
		}
		return
	} else if len(b.items) > 1 && textButton("Merged result view", outlineButton, &lucide.Layers).Clicked() {
		b.merging = true
	}
	if textButton("Close", primaryButton, nil).Clicked() {
		f.open = false
	}
}

// The results together.

func (f *fanOut) declareMerged(b *fanBatch) {
	if b.merged == nil {
		b.merged = b.merge()
		m := b.merged
		if m.sources > 0 {
			m.pane.init(f.tab)
			result := m.pane.newResult(f.tab.at, statementRun{ran: true, result: queryResult{Columns: m.columns, ColumnTypes: m.types, Rows: m.rows}}, true)
			result.page.Size = max(len(m.rows), 1)
			m.pane.results = []*statementResult{result}
		}
	}
	m := b.merged
	ui.Flow().FillWidth().Shrink(0).Gap(8).LineGap(2).Items(ui.Center).Children(func() {
		if m.sources > 0 {
			smallText(trf("%d data sources · %d rows", m.sources, len(m.rows)))
			smallText(trf("Up to %d rows per data source", fanRows))
			if m.full > 0 {
				smallText(trf("%d data source(s) hit the per-source limit (%d rows); more rows may exist", m.full, fanRows)).Color(warning)
			}
			if m.cut {
				smallText(trf("Merged result truncated (limit %d rows)", mergedRows)).Color(warning)
			}
		} else {
			rows := uint64(0)
			for _, item := range b.items {
				rows += item.affected()
			}
			smallText(trf("%d targets · %d rows affected", len(b.items), rows))
		}
		smallText(trf("Executed at: %s", b.started.Format(time.DateTime)))
		smallText(trf("Elapsed: %s", taskTime(b.elapsed())))
	})
	ui.Text(strings.Join(strings.Fields(b.sql), " ")).FontSize(12).LineHeight(16).Mono().Color(mutedInk).Ellipsis().FillWidth().Shrink(0).MarginTop(4)
	if m.sources == 0 {
		f.declareWritten(b)
		return
	}
	pane, result := &m.pane, m.pane.current()
	ui.Column().FillWidth().MarginTop(12).Basis(0).Grow(1).MinHeight(0).Border(1, hairline).Radius(6).Clip().Children(func() {
		ui.Row().FillWidth().Basis(0).Grow(1).Children(func() { pane.declareGrid(result) })
		f.declareSums(m)
	})
	pane.dialog.declare()
	pane.record.declare(pane)
	pane.declareExportOptions()
	pane.declareExportRun()
}

// declareSums is the line with what the columns of numbers add up to.
func (f *fanOut) declareSums(m *mergedResult) {
	if !slices.ContainsFunc(m.sums, func(sum string) bool { return sum != "" }) {
		return
	}
	ui.Row().FillWidth().Height(1).Shrink(0).Background(hairline)
	ui.Scroll().FillWidth().Height(28).Shrink(0).WheelSideways().Background(muted).Children(func() {
		ui.Row().FillHeight().PadX(12).Gap(16).Items(ui.Center).Children(func() {
			smallText(tr("SUM")).Weight(gfx.WeightMedium)
			for i, sum := range m.sums {
				if sum == "" {
					continue
				}
				ui.KeyInt(i)
				about := trf("Sum of %d numeric values", m.counts[i])
				ui.Row().Gap(6).Shrink(0).Hit(ui.ID(), about).Tooltip(about).Children(func() {
					smallText(m.columns[i])
					smallText(sum).Color(ink)
				})
			}
		})
	})
}

// declareWritten lists what the SQL did on each target when it read nothing.
func (f *fanOut) declareWritten(b *fanBatch) {
	w := f.tab.workspace
	line := func(cells [5]string, tint gfx.Color, head bool, end func()) {
		row := ui.Row().FillWidth().MinHeight(30).Items(ui.Center).DrawOver(drawLowerEdge)
		if head {
			row.Background(muted)
		}
		row.Children(func() {
			for i, width := range [5]float32{0, 96, 88, 80, 0} {
				color := ink
				if i == 1 || i == 4 {
					color = tint
				}
				cell := ui.Row().PadX(8).MinWidth(0)
				if width > 0 {
					cell.Width(width).Shrink(0)
				} else {
					cell.Basis(0).Grow(1)
				}
				cell.Children(func() { ui.Text(cells[i]).FontSize(12).LineHeight(16).Color(color).Ellipsis().EllipsisTooltip(true) })
			}
			ui.Row().Width(110).Shrink(0).Justify(ui.End).PadRight(8).Children(end)
		})
	}
	ui.Scroll().FillWidth().MarginTop(12).Basis(0).Grow(1).Border(1, hairline).Radius(6).Children(func() {
		ui.Column().FillWidth().Children(func() {
			line([5]string{tr("Source"), tr("Status"), tr("Affected rows"), trIn("multiDbExecute.durationColumn", "Elapsed"), tr("Error")}, ink, true, func() {})
			for i, item := range b.items {
				ui.KeyInt(i)
				rows := "—"
				if item.state == fanSuccess {
					rows = trf("%d", item.affected())
				}
				_, tint := item.state.look()
				line([5]string{item.label, item.state.name(), rows, taskTime(item.took), item.failure}, tint, false, func() {
					if slices.Contains([]fanState{fanFailed, fanSkipped, fanNotAsked}, item.state) && workButton("Re-run here", outlineButton, &lucide.RefreshCw).Height(24).PadX(8).Clicked() {
						ui.After(func() { f.again(w, b, item) })
					}
				})
			}
		})
	})
}
