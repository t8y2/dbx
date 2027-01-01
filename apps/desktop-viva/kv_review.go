package main

import (
	"fmt"

	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// valueReview shows a value beside the one that takes its place, before that is done
// (NacosConfigDiffDialog.vue).
type valueReview struct {
	open    bool
	title   string
	action  string
	proceed func()
	busy    bool

	after                    string
	diff                     components.CodeDiffResult
	hunks                    []components.CodeDiffHunk
	at                       int // among the hunks
	added, modified, removed int
	inline                   bool
	view                     components.CodeDiff
	handlers                 ui.Handlers
}

func (r *valueReview) show(title, action, before, after string, proceed func()) {
	*r = valueReview{open: true, title: title, action: action, proceed: proceed, after: after, diff: components.DiffCodeLines(before, after)}
	r.hunks = r.diff.Hunks(nil)
	r.added, r.modified, r.removed = changedLines(r.diff)
	r.handlers = ui.Handlers{Pointer: r.view.Pointer, Scroll: r.view.Scroll}
}

func (r *valueReview) move(by int) {
	r.at = (r.at + by + len(r.hunks)) % len(r.hunks)
	r.view.RevealRow(r.hunks[r.at].Start)
}

func (r *valueReview) declare() {
	if !r.open {
		return
	}
	cancel, agreed := false, false
	room := ui.PageBounds()
	box := dialog{title: tr(r.title), width: min(room.Width*0.96, 1100), height: float32(int(min(room.Height*0.88, 760)))}
	dismissed, closed := box.declare(func() {
		ui.Column().Fill().Gap(10).Children(func() {
			ui.Row().FillWidth().Height(28).Shrink(0).Gap(12).Items(ui.Center).Children(func() {
				checkRow(&r.inline, "Inline compare", "Inline compare").Shrink(0)
				ui.Text(trf("+%d / -%d / ~%d lines", r.added, r.removed, r.modified)).FontSize(12).Color(mutedInk).Shrink(0)
				if len(r.hunks) > 0 {
					if glyphButton("Previous difference", 24, lucide.ChevronUp, 14).Clicked() {
						r.move(-1)
					}
					ui.Text(fmt.Sprintf("%d / %d", r.at+1, len(r.hunks))).FontSize(12).Color(mutedInk).Shrink(0)
					if glyphButton("Next difference", 24, lucide.ChevronDown, 14).Clicked() {
						r.move(1)
					}
				}
			})
			ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Radius(6).Border(1, hairline).Clip().Children(func() {
				layout := components.CodeDiffUnified
				if !r.inline {
					layout = components.CodeDiffSideBySide
					ui.Row().FillWidth().Height(28).Shrink(0).Background(muted.WithAlpha(muted.Alpha * 0.4)).DrawOver(drawLowerEdge).Children(func() {
						for _, side := range []string{"Current official version:", "This release content:"} {
							ui.Row().Basis(0).Grow(1).FillHeight().PadX(12).Items(ui.Center).Children(func() {
								ui.Text(tr(side)).FontSize(12).Color(mutedInk)
							})
						}
					})
				}
				ui.Control(tr("Compare"), &r.handlers).FillWidth().Basis(0).Grow(1).MinHeight(0).Draw(func(d *ui.DrawContext) {
					parts := r.handlers.Parts()
					r.view.Paint(d.Canvas, controls, d.Rect, components.CodeDiffSnapshot{
						Result: r.diff, Layout: layout, Value: r.after, FontSize: 12, ReadOnly: true, VerticalScrollbarID: parts.At(0), HorizontalScrollbarID: parts.At(1),
					})
				})
			})
		})
	}, func() {
		ui.Spacer()
		cancel = enabled(textButton("Cancel", outlineButton, nil), !r.busy).Clicked()
		agreed = enabled(textButton(r.action, primaryButton, nil), !r.busy).Clicked()
	})
	switch {
	case agreed:
		r.busy = true
		ui.After(r.proceed)
	case (cancel || dismissed || closed) && !r.busy:
		r.open = false
	}
}
