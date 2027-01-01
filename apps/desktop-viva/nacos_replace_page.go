package main

import (
	"cmp"
	"context"
	"fmt"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// nacosReplace replaces a text in the contents of many configurations, after a look at
// what changes, and keeps what it did so that it can be taken back
// (NacosContentReplaceDialog.vue).
type nacosReplace struct {
	page *nacosConsole
	open bool
	past bool // the history shows and not the form

	search, replacement string
	scope               string
	group, dataID       string

	previewing       context.CancelFunc
	runs             int
	scanned, matched int
	target           string

	batch   *replaceBatch
	sent    bool // the batch is no plan any more
	picked  map[nacosConfigKey]bool
	at      int // the item that is compared
	compare diffDialog
	failure string
	working bool

	batches []*replaceBatch
	reading bool
	reads   int
	items   ui.ListState
	history ui.ListState
}

func (r *nacosReplace) show() {
	*r = nacosReplace{page: r.page, open: true, scope: scanCurrent, runs: r.runs + 1, reads: r.reads, working: r.working}
	r.readHistory()
}

// forget drops the batch that shows, because it is not about what was typed any more.
func (r *nacosReplace) forget() {
	r.batch, r.sent, r.picked, r.at, r.failure = nil, false, nil, 0, ""
}

func (r *nacosReplace) busy() bool { return r.previewing != nil || r.working }

// look compares what an item was and is going to be.
func (r *nacosReplace) look(at int) {
	r.at = at
	if at >= len(r.batch.Items) {
		return
	}
	item := &r.batch.Items[at]
	r.compare.show(diffDialog{})
	r.compare.inline = true
	r.compare.compare(r.page.workspace, item.Before, item.After)
}

func (r *nacosReplace) view(batch *replaceBatch) {
	r.batch, r.sent, r.picked, r.failure = batch, true, nil, ""
	r.look(0)
}

// chosen are how many of the items are to be replaced, and how often in them.
func (r *nacosReplace) chosen() (items, count int) {
	for i := range r.batch.Items {
		if item := &r.batch.Items[i]; r.sent || r.picked[item.identity()] {
			items++
			count += item.Count
		}
	}
	return items, count
}

func (r *nacosReplace) declare() {
	if !r.open {
		return
	}
	page := ui.PageBounds()
	left := false
	var act func()
	button := func(label string, kind buttonKind, icon *gfx.Icon, on bool, do func()) {
		if enabled(textButton(tr(label), kind, icon), on).Clicked() {
			act = do
		}
	}
	readOnly := r.page.readOnly()
	dismissed, closed := dialog{title: tr("Replace content across Nacos configs"), width: min(page.Width*0.96, 1440), height: min(page.Height*0.88, 860)}.declare(func() {
		ui.Column().Fill().Gap(12).Children(func() {
			ui.Wrap(tr("Preview an exact, case-sensitive replacement across every matching Data ID before publishing it.")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			r.declareTabs()
			switch {
			case r.past && r.batch == nil:
				r.declareFailure()
				r.declareHistory()
				return
			case r.past:
				r.declarePast()
			default:
				r.declareForm()
			}
			r.declareFailure()
			if r.batch != nil {
				r.declareBatch()
			}
		})
	}, func() {
		ui.Spacer()
		if !r.past && !r.sent {
			button("Preview replacements", outlineButton, &lucide.Eye, r.search != "" && r.search != r.replacement && !r.busy() && !readOnly, r.preview)
			if r.previewing != nil {
				button("Cancel", outlineButton, &lucide.Square, true, r.cancel)
			}
			if r.batch != nil && len(r.batch.Items) > 0 {
				items, _ := r.chosen()
				button(trf("Replace in %d selected configs", items), primaryButton, nil, items > 0 && !r.busy() && !readOnly, r.apply)
			}
		}
		if r.batch != nil && r.sent {
			button("Rollback replaced configs", outlineButton, &lucide.RotateCcw, r.batch.undoes() && !r.busy() && !readOnly, r.askUndo)
		}
		left = enabled(textButton(tr("Close"), outlineButton, nil), !r.busy()).Clicked()
	})
	if act != nil {
		ui.After(act)
	} else if (left || dismissed || closed) && !r.busy() {
		r.open = false
		r.runs++
		r.reads++
	}
}

func (r *nacosReplace) declareTabs() {
	ui.Row().Shrink(0).Children(func() {
		ui.Row().Height(32).Shrink(0).Pad(3).Gap(2).Radius(8).Background(muted).Children(func() {
			for _, tab := range []struct {
				name string
				past bool
			}{{"Replace", false}, {"History", true}} {
				button := ui.ButtonBase(tr(tab.name)).FillHeight().PadX(12).Radius(6).Items(ui.Center).Focus(focusLook())
				tint := mutedInk
				if r.past == tab.past {
					button.Background(paper)
					tint = ink
				}
				button.Children(func() { ui.Text(tr(tab.name)).FontSize(13).Weight(gfx.WeightMedium).Color(tint) })
				if enabled(button, !r.busy()).Clicked() {
					ui.After(func() {
						r.past = tab.past
						r.forget()
						if r.past {
							r.readHistory()
						}
					})
				}
			}
		})
	})
}

func (r *nacosReplace) declareFailure() {
	if r.failure != "" {
		ui.Wrap(r.failure).FontSize(13).LineHeight(18).Color(danger).FillWidth().Shrink(0).PadX(12).PadY(8).Radius(6).Border(1, danger.WithAlpha(0.4)).Background(danger.WithAlpha(0.1))
	}
}

func (r *nacosReplace) declareForm() {
	before := [5]string{r.search, r.replacement, r.scope, r.group, r.dataID}
	free := !r.busy() && !r.sent
	ui.Column().FillWidth().Shrink(0).Gap(12).Children(func() {
		inColumns(2, 2, func(i int) {
			if i == 0 {
				formField(&r.search, "Find value", "", free).AutoFocus()
			} else {
				formField(&r.replacement, "Replace with", "", free)
			}
		})
		inColumns(3, 3, func(i int) {
			switch i {
			case 0:
				ui.Column().FillWidth().Gap(6).Children(func() {
					ui.Text(tr("Scope")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
					names := map[string]string{scanCurrent: "Current namespace", scanAll: "All namespaces in this connection"}
					choice("Scope", "", &r.scope, []string{scanCurrent, scanAll}, func(scope string) string { return tr(names[scope]) }).FontSize(14).Disabled(!free)
				})
			case 1:
				formField(&r.group, "Group", "All groups", free)
			case 2:
				formField(&r.dataID, "Data ID", "All Data IDs", free)
			}
		})
		if r.scope == scanAll {
			warningLine(tr("This scans and may publish every matching config in every namespace on this connection. Review the full plan before applying."))
		}
		if r.previewing != nil {
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				ui.Spinner().Size(14, 14)
				ui.Text(trf("Scanning %d configs, %d matches found", r.scanned, r.matched)).FontSize(14).Color(mutedInk)
			})
		}
	})
	if before != [5]string{r.search, r.replacement, r.scope, r.group, r.dataID} && (r.batch != nil || r.failure != "") {
		r.forget()
		ui.Canvas().RequestFrame()
	}
}

var batchStates = map[string]string{
	batchApplying: "Unfinished replacement", batchApplied: "Replacement completed", batchUndoing: "Unfinished rollback", batchUndone: "Rollback processed",
}

func (b *replaceBatch) heading() string {
	return b.Created.Local().Format(time.DateTime)
}

func (r *nacosReplace) declareHistory() {
	ui.Row().FillWidth().Shrink(0).Items(ui.Center).Children(func() {
		ui.Text(trf("%d batches", len(r.batches))).FontSize(14).Color(mutedInk)
		ui.Spacer()
		if enabled(glyphButton("Refresh history", 28, lucide.RefreshCw, 16), !r.reading && !r.working).Clicked() {
			ui.After(r.readHistory)
		}
	})
	if len(r.batches) == 0 {
		declareNotice(tr(map[bool]string{false: "No replacement batches recorded yet.", true: "Loading..."}[r.reading]), mutedInk, r.reading)
		return
	}
	r.history.Passive = true
	ui.List(&r.history, len(r.batches), func(listed ui.ListRow) {
		batch := r.batches[listed.Index]
		listed.Element.FillWidth().PadY(12).Gap(8).Items(ui.Start).DrawOver(drawLowerEdge).Children(func() {
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
				ui.Row().Gap(8).Items(ui.Center).Children(func() {
					ui.Text(batch.heading()).FontSize(14).Color(ink)
					nacosBadge(tr(batchStates[batch.State]), ink, hairline)
				})
				line := func(text string, tint gfx.Color) {
					ui.Wrap(text).FontSize(12).LineHeight(16).Color(tint).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
				}
				ui.Wrap(batch.Search + " → " + batch.Replacement).FontSize(12).LineHeight(16).Mono().Color(ink).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
				place := batch.Namespace
				if batch.Scope == scanAll {
					place = tr("All namespaces in this connection")
				}
				line(place+" / "+cmp.Or(batch.Group, tr("All groups"))+" / "+cmp.Or(batch.DataID, tr("All Data IDs")), mutedInk)
				line(batch.report(), ink)
				if undone := batch.undone(); undone != "" {
					line(undone, mutedInk)
				}
			})
			if enabled(glyphButton("View batch details", 32, lucide.Eye, 16), !r.working).Clicked() {
				ui.After(func() { r.view(batch) })
			}
			if enabled(glyphButton("Delete record", 32, lucide.Trash2, 16), !r.working).Clicked() {
				ui.After(func() { r.askDelete(batch) })
			}
		})
	}).FillWidth().Basis(0).Grow(1)
}

func (r *nacosReplace) declarePast() {
	batch := r.batch
	ui.Column().FillWidth().Shrink(0).Gap(6).Children(func() {
		back := ui.ButtonBase(tr("History")).Height(28).PadX(8).Gap(6).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
		back.Children(func() {
			ui.Icon(lucide.ArrowLeft).Size(16, 16).Color(ink)
			ui.Text(tr("History")).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
		})
		if enabled(back, !r.working).Clicked() {
			ui.After(r.forget)
		}
		ui.Text(batch.heading() + " · " + tr(batchStates[batch.State])).FontSize(14).Color(ink)
		ui.Wrap(batch.Search + " → " + batch.Replacement).FontSize(14).Mono().Color(ink).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
		if batch.uncertain() || batch.State == batchApplying {
			warningLine(tr("Some writes were interrupted before their results could be saved. Uncertain items are excluded from automatic rollback. Check their individual Nacos config history."))
		}
	})
}

// declareBatch lists the configurations beside what changes in the one that is chosen.
func (r *nacosReplace) declareBatch() {
	items, count := r.chosen()
	ui.Flow().FillWidth().Shrink(0).Gap(8).Children(func() {
		nacosBadge(trf("%d configs", len(r.batch.Items)), ink, muted).Background(muted)
		if !r.sent {
			nacosBadge(trf("%d of %d configs selected", items, len(r.batch.Items)), ink, hairline)
		}
		nacosBadge(trf("%d replacements", count), ink, hairline)
	})
	if len(r.batch.Items) == 0 {
		declareNotice(tr("No published config contains this exact value."), mutedInk, false)
		return
	}
	ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).Radius(6).Border(1, hairline).Clip().Children(func() {
		ui.Column().Width(360).Shrink(0).FillHeight().DrawOver(func(d *ui.DrawContext) {
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X + d.Rect.Width - 1, Y: d.Rect.Y, Width: 1, Height: d.Rect.Height}, hairline)
		}).Children(func() { r.declareItems(items) })
		ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(func() {
			if r.at >= len(r.batch.Items) {
				return
			}
			item := &r.batch.Items[r.at]
			ui.Column().FillWidth().Shrink(0).PadX(16).PadY(10).Children(func() {
				ui.Text(tr("View replacement diff")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
				ui.Text(publicNamespace(item.Namespace) + " / " + item.Group + " / " + item.DataID).FontSize(12).Color(mutedInk).Ellipsis()
			})
			r.compare.declareRows()
		})
	})
	if r.sent {
		ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(8).Items(ui.Center).Radius(6).Border(1, successLine).Background(successFill).Children(func() {
			ui.Icon(lucide.CircleCheck).Size(16, 16).Color(successInk)
			ui.Text(r.batch.report()).FontSize(14).Color(successInk)
		})
		if undone := r.batch.undone(); undone != "" {
			ui.Text(undone).FontSize(14).Color(mutedInk).Shrink(0)
		}
	}
}

func (r *nacosReplace) declareItems(chosen int) {
	free := !r.busy() && !r.page.readOnly()
	if !r.sent {
		ui.Row().FillWidth().Height(41).Shrink(0).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
			all := chosen == len(r.batch.Items)
			if ui.Checkbox(&all, tr("Select all configs")).FontSize(14).Gap(8).Disabled(!free).Changed() {
				for i := range r.batch.Items {
					r.picked[r.batch.Items[i].identity()] = all
				}
			}
			ui.Spacer()
			ui.Text(fmt.Sprintf("%d / %d", chosen, len(r.batch.Items))).FontSize(12).Color(mutedInk)
		})
	}
	r.items.Label = func(i int) string { return r.batch.Items[i].DataID }
	ui.List(&r.items, len(r.batch.Items), func(listed ui.ListRow) {
		at := listed.Index
		item := &r.batch.Items[at]
		row := listed.Element.FillWidth().PadX(8).PadY(6).Gap(8).Items(ui.Center).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.5))).DrawOver(drawLowerEdge)
		if at == r.at {
			row.Background(muted.WithAlpha(muted.Alpha * 0.6))
		}
		row.Children(func() {
			if !r.sent {
				on := r.picked[item.identity()]
				if ui.Checkbox(&on, "").Label(trf("Select %s", item.DataID)).Size(16, 16).Disabled(!free).Changed() {
					r.picked[item.identity()] = on
				}
			}
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
				ui.Wrap(item.DataID).FontSize(13).LineHeight(18).Mono().Weight(gfx.WeightMedium).Color(ink).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
				ui.Wrap(publicNamespace(item.Namespace) + " / " + item.Group + " · " + trf("%d replacements", item.Count)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
				if item.Message != "" {
					ui.Wrap(item.Message).FontSize(12).LineHeight(16).Color(danger).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
				}
			})
			if r.sent {
				text, tint := item.outcome()
				nacosBadge(text, tint, tint.WithAlpha(0.4))
			}
		})
		if row.Clicked() {
			ui.After(func() { r.look(at) })
		}
	}).Label(tr("Configs")).FillWidth().Basis(0).Grow(1)
}

// outcome is what came of an item, in a word.
func (i *replaceItem) outcome() (string, gfx.Color) {
	switch {
	case i.Uncertain:
		return tr("Uncertain"), amberStrong
	case i.Undone == itemRestored:
		return tr("Restored"), successInk
	case i.Undone == itemConflict:
		return tr("Rollback conflict"), amberStrong
	case i.Undone == itemFailed:
		return tr("Rollback failed"), danger
	case i.Status == itemReplaced:
		return tr("Replaced"), successInk
	case i.Status == itemConflict:
		return tr("Conflict"), amberStrong
	case i.Status == itemFailed:
		return tr("Failed"), danger
	}
	return tr("Not executed"), mutedInk
}
