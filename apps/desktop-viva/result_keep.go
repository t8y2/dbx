package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// keeper keeps the results of earlier runs beside those of the last one. Each run then
// has a tab.
type keeper struct {
	on     bool // the next run gets a tab of its own
	runs   []*keptRun
	front  *keptRun // the one on screen, whose results are those of the pane
	naming *keptRun
	name   ui.Field

	revealed *keptRun // the tab that was last scrolled into view
}

// keptRun is one of the tabs. Its output is out of date while it is in front.
type keptRun struct {
	runOutput
	number int
	name   string
	pinned bool // a run that makes no new tab leaves it alone
}

// title is the user's name for the run, or what its first result is of, or its number.
func (run *keptRun) title(output *runOutput) string {
	if run.name != "" {
		return run.name
	}
	sql := output.script
	if len(output.results) > 0 {
		if name := output.results[0].name; name != "" {
			return name
		}
		sql = output.results[0].SQL
	}
	if table := tableReadBy(sql); table != "" {
		return table
	}
	return trf("Run %s", strconv.Itoa(run.number))
}

// output is what the run gave, whether it is in front or not.
func (p *resultPane) output(run *keptRun) *runOutput {
	if run == p.keeper.front {
		return &p.runOutput
	}
	return &run.runOutput
}

// keepRun gives the results on screen a tab, if results are to be kept or this is a run
// apart.
func (p *resultPane) keepRun(apart bool) {
	k := &p.keeper
	if !k.on && !apart || k.front != nil || len(p.results) == 0 && p.err == "" {
		return
	}
	run := &keptRun{number: 1}
	if last := len(k.runs) - 1; last >= 0 {
		run.number = k.runs[last].number + 1
	}
	k.runs, k.front = append(k.runs, run), run
}

// makeRoom prepares for the results of another run. It reports whether they get a tab of
// their own; otherwise they replace what is on screen, which is not a pinned run.
func (p *resultPane) makeRoom() bool {
	k := &p.keeper
	if p.apart {
		p.keepRun(true) // what is here stays
		return k.front != nil
	}
	if k.on || k.front == nil || !k.front.pinned {
		return k.on && k.front != nil
	}
	if free := slices.IndexFunc(k.runs, func(run *keptRun) bool { return !run.pinned }); free >= 0 {
		p.bring(k.runs[free])
		return false
	}
	return true
}

// startRun puts the run in front away and begins another one.
func (p *resultPane) startRun() {
	k := &p.keeper
	p.finishEditing()
	k.front.runOutput = p.runOutput
	p.runOutput = runOutput{}
	run := &keptRun{number: k.runs[len(k.runs)-1].number + 1}
	k.runs, k.front = append(k.runs, run), run
}

func (p *resultPane) finishEditing() {
	if current := p.current(); current != nil {
		current.grid.finish()
	}
}

// showRun shows another run, unless something is on its way to the one in front.
func (p *resultPane) showRun(run *keptRun) {
	if !p.busy() {
		p.bring(run)
	}
}

func (p *resultPane) bring(run *keptRun) {
	k := &p.keeper
	if run != k.front {
		p.finishEditing()
		if k.front != nil {
			k.front.runOutput = p.runOutput
		}
		p.runOutput, k.front = run.runOutput, run
		run.runOutput = runOutput{}
		p.timer.on = false
		p.settle()
	}
	p.view = tableData
	if len(p.results) > 0 {
		p.chooseView()
	}
}

func (p *resultPane) busy() bool { return p.loading || p.saving || p.tab.busy }

// allPending counts the changed rows of all runs.
func (p *resultPane) allPending() int {
	count := p.pending()
	for _, run := range p.keeper.runs {
		if run != p.keeper.front {
			count += run.pending()
		}
	}
	return count
}

// discardAll drops the changes of all runs.
func (p *resultPane) discardAll() {
	p.discard()
	for _, run := range p.keeper.runs {
		run.runOutput.discard()
	}
}

// drafted is a run behind the one in front that has unsaved changes, or nil.
func (p *resultPane) drafted() *keptRun {
	for _, run := range p.keeper.runs {
		if run != p.keeper.front && run.pending() > 0 {
			return run
		}
	}
	return nil
}

// closeRuns takes runs away, once the user has agreed to lose what was changed in them.
// The one beside the last of them comes to the front if that is gone.
func (p *resultPane) closeRuns(runs []*keptRun) {
	k := &p.keeper
	if p.busy() || len(runs) == 0 {
		return
	}
	for _, run := range runs {
		if p.output(run).pending() > 0 {
			p.showRun(run)
			p.dialog.confirmClose(func() {
				p.discard()
				p.closeRuns(runs)
			})
			return
		}
	}
	at := slices.Index(k.runs, runs[len(runs)-1])
	k.runs = slices.DeleteFunc(slices.Clone(k.runs), func(run *keptRun) bool { return slices.Contains(runs, run) })
	switch {
	case !slices.Contains(runs, k.front):
	case len(k.runs) == 0:
		k.front = nil
		p.tab.clearResults()
	default:
		k.front = nil
		p.showRun(k.runs[min(at, len(k.runs)-1)])
	}
}

// close takes results that have no tab away.
func (p *resultPane) close() {
	p.finishEditing()
	if p.pending() > 0 {
		p.dialog.confirmClose(func() {
			p.discard()
			p.close()
		})
		return
	}
	p.tab.clearResults()
}

// press shows a run and pins it, so that the next query leaves it alone. Pressing it once
// more lets it go.
func (p *resultPane) press(run *keptRun) {
	shown := run == p.keeper.front && p.view != explainPlan
	if p.showRun(run); p.keeper.front != run || !prefs.PinOnClick {
		return
	}
	run.pinned = !run.pinned || !shown
}

// declareRuns is the start of the bar of tabs: whether to keep results, and the runs.
func (p *resultPane) declareRuns() {
	k := &p.keeper
	if p.tab.table != nil || p.current() == nil && len(k.runs) == 0 {
		return
	}
	label, tint := "Auto-keep query results", mutedInk
	if k.on {
		label, tint = "Auto-keep results enabled", primaryInk
	}
	pin := paneButton(label, func() { pinIcon(14, tint, k.on) })
	if k.on {
		pin.Background(primaryInk.WithAlpha(0.1))
	}
	if pin.Clicked() {
		if k.on = !k.on; k.on {
			p.keepRun(false)
			p.say(tr("Auto-keep results enabled"))
		} else {
			p.say(tr("Auto-keep results disabled"))
		}
	}
	if len(k.runs) == 0 {
		if paneButton("Close result", paneIcon(lucide.X)).Clicked() {
			ui.After(p.close)
		}
	}
	ui.Row().Size(1, 16).Shrink(0).MarginX(4).Background(hairline)
	if len(k.runs) == 0 {
		return
	}
	var act func()
	runs := ui.Scroll().FillHeight().Basis(0).Grow(1).MinWidth(160).WheelSideways()
	runs.Children(func() {
		ui.Row().FillHeight().Gap(4).PadX(4).Items(ui.Center).Children(func() {
			for i, run := range k.runs {
				ui.KeyInt(run.number)
				if asked := p.declareRun(i, run, runs); asked != nil {
					act = asked
				}
			}
		})
	})
	if len(p.results) > 1 {
		ui.Row().Size(1, 16).Shrink(0).MarginX(4).Background(hairline)
	}
	if act != nil {
		ui.After(act)
	}
}

func (p *resultPane) declareRun(i int, run *keptRun, runs ui.Box) (act func()) {
	k, front := &p.keeper, run == p.keeper.front
	title := run.title(p.output(run))
	remove := func() { p.closeRuns([]*keptRun{run}) }
	tab := ui.ButtonBase(title).Height(28).Shrink(0).PadLeft(10).PadRight(2).Gap(4).Radius(6).Border(1, gfx.Color{}).Items(ui.Center)
	tint := mutedInk
	if front {
		tint = ink
		tab.Background(paper).Border(1, hairline).Shadow(gfx.ShadowSM)
	} else {
		tab.Hover(ui.Look{}.Background(paper).Border(hairline))
	}
	if front && k.revealed != run {
		reveal(runs, tab, func() { k.revealed = run })
	}
	tab.Children(func() {
		if run.pinned {
			pinIcon(12, primaryInk, true)
		}
		ui.Text(title).FontSize(12).Weight(gfx.WeightMedium).Color(tint)
		closing := ui.ButtonBase(trf("Remove run %s", strconv.Itoa(run.number))).Size(20, 20).Shrink(0).Radius(4).Center().
			Hover(ui.Look{}.Background(accent)).Children(func() { ui.Icon(lucide.X).Size(12, 12).Color(mutedInk) })
		if closing.Clicked() {
			act = remove
		}
	})
	ui.ContextMenu(tab, func(menu *ui.MenuItems) {
		if menu.Item(tr("Rename result tab")).Icon(lucide.Pencil).Clicked() {
			k.naming = run
			k.name.SetText(title)
			k.name.Select(0, len(title))
		}
		pin := "Pin result tab"
		if run.pinned {
			pin = "Unpin result tab"
		}
		if menu.Item(tr(pin)).Icon(lucide.Pin).Clicked() {
			run.pinned = !run.pinned
		}
		if menu.Item(tr("Unpin all result tabs")).Icon(lucide.Pin).Disabled(!slices.ContainsFunc(k.runs, func(run *keptRun) bool { return run.pinned })).Clicked() {
			for _, run := range k.runs {
				run.pinned = false
			}
		}
		menu.Separator()
		if menu.Item(tr("Close result")).Icon(lucide.X).Disabled(p.busy()).Clicked() {
			ui.After(remove)
		}
		others := func(label string, runs []*keptRun) {
			if menu.Item(tr(label)).Icon(lucide.X).Disabled(len(runs) == 0 || p.busy()).Clicked() {
				ui.After(func() {
					p.showRun(run)
					p.closeRuns(runs)
				})
			}
		}
		others("Close other result tabs", slices.Concat(k.runs[:i], k.runs[i+1:]))
		others("Close result tabs to the left", slices.Clone(k.runs[:i]))
		others("Close result tabs to the right", slices.Clone(k.runs[i+1:]))
		// As with the tabs of the window, pinned ones and the others close apart.
		if menu.Item(tr("Close all result tabs")).Icon(lucide.X).Disabled(p.busy()).Clicked() {
			ui.After(func() {
				p.closeRuns(slices.DeleteFunc(slices.Clone(k.runs), func(other *keptRun) bool { return other.pinned != run.pinned }))
			})
		}
	})
	if act == nil && tab.Clicked() {
		return func() { p.press(run) }
	}
	return act
}

// declareName is the dialog for the name of a run.
func (k *keeper) declareName() {
	run := k.naming
	if run == nil {
		return
	}
	ui.Key("result tab name")
	save, cancel := false, false
	name := strings.TrimSpace(k.name.Text())
	dismissed, closed := dialog{title: tr("Rename result tab"), width: 384}.declare(func() {
		save = ui.TextField(&k.name, tr("Result tab name"), "").FillWidth().AutoFocus().Submitted()
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		save = enabled(textButton(tr("Save"), primaryButton, nil), name != "").Clicked() || save
	})
	if save && name != "" {
		run.name = name
	}
	if save && name != "" || cancel || dismissed || closed {
		k.naming = nil
	}
}

// declareWindowButtons make the results fill the window, or put them away.
func (p *resultPane) declareWindowButtons() {
	w := p.tab.workspace
	if p.tab.table != nil {
		return
	}
	label, icon, full := "Fullscreen results", lucide.Maximize2, p.tab
	if w.panes.full == p.tab {
		label, icon, full = "Exit fullscreen results", lucide.Minimize2, nil
	}
	if paneButton(label, paneIcon(icon)).Clicked() {
		w.panes.full = full
	}
	if paneButton("Hide results", paneIcon(ChevronDown)).Clicked() {
		p.finishEditing()
		p.tab.hidden = true
	}
}

// fullResults is the tab whose results fill the window, until Escape or another tab.
func (w *workspace) fullResults() *queryTab {
	tab := w.panes.full
	if tab != nil && (tab != w.outputTab() || !tab.output || tab.hidden || w.aside() || ui.Shortcut(0, "escape")) {
		w.panes.full, tab = nil, nil
	}
	return tab
}

// declareShowResults brings results that were put away back.
func (tab *queryTab) declareShowResults() {
	show := ui.ButtonBase(tr("Show results")).Absolute().Bottom(12).Right(12).Height(28).PadX(12).Radius(14).Items(ui.Center).
		Border(1, hairline).Background(paper).Hover(ui.Look{}.Background(accent)).Shadow(gfx.ShadowLG).
		Children(func() { ui.Text(tr("Show results")).FontSize(12).Weight(gfx.WeightMedium) })
	if show.Clicked() {
		tab.hidden = false
	}
}

func paneButton(label string, icon func()) ui.Box {
	return ui.ButtonBase(tr(label)).Size(28, 24).Shrink(0).Radius(6).Center().Tooltip(tr(label)).Hover(ui.Look{}.Background(accent)).Children(icon)
}

func paneIcon(icon gfx.Icon) func() {
	return func() { ui.Icon(icon).Size(14, 14).Color(mutedInk) }
}

// pinIcon is Lucide's pin, filled for what is pinned.
func pinIcon(size float32, tint gfx.Color, filled bool) {
	ui.Slot().Size(size, size).Shrink(0).Draw(func(d *ui.DrawContext) {
		d.Canvas.DrawIcon(lucide.Pin, d.Rect, tint)
		if filled {
			inside := lucide.Pin
			inside.Stroke = 0
			d.Canvas.DrawIcon(inside, d.Rect, tint)
		}
	})
}
