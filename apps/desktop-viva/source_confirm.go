package main

import (
	"strings"

	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// sourceQuestion shows what is about to change in the source of an object before it is
// saved. It follows ObjectSourceSaveConfirmDialog.vue.
type sourceQuestion struct {
	open    bool
	subject string
	proceed func()
	refuse  func() // may be nil

	after                    string
	diff                     components.CodeDiffResult
	added, modified, removed int
	preview                  bool
	view                     components.CodeDiff
	handlers                 ui.Handlers
}

func (q *sourceQuestion) ask(object objectRequest, before, after string, proceed func()) {
	*q = sourceQuestion{open: true, subject: strings.ReplaceAll(string(object.Kind), "_", " ") + " " + object.name(), proceed: proceed, after: after, diff: components.DiffCodeLines(before, after)}
	q.added, q.modified, q.removed = changedLines(q.diff)
	q.handlers = ui.Handlers{Pointer: q.view.Pointer, Scroll: q.view.Scroll}
}

// changedLines tells lines that took the place of others from those that are new or gone.
func changedLines(diff components.CodeDiffResult) (new, changed, gone int) {
	for _, hunk := range diff.Hunks(nil) {
		added, removed := 0, 0
		for _, row := range diff.Rows[hunk.Start:hunk.End] {
			if row.RightLine >= 0 {
				added++
			}
			if row.LeftLine >= 0 {
				removed++
			}
		}
		modified := min(added, removed)
		changed += modified
		new += added - modified
		gone += removed - modified
	}
	return new, changed, gone
}

func (q *sourceQuestion) declare() {
	if !q.open {
		return
	}
	cancelID := dialogPart("source question", "cancel")
	cancel, agreed := false, false
	box := dialog{title: tr("Confirm Object Source Changes"), width: 512, focus: cancelID}
	if q.preview {
		box.width = 1024
	}
	dismissed, closed := box.declare(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			ui.Wrap(trf("Submit changes to %s in the database?", q.subject)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			counts := ui.Flow()
			if q.preview {
				counts = ui.Row()
			}
			counts.FillWidth().PadX(12).PadY(8).Gap(8).Radius(8).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Items(ui.Center).Children(func() {
				ui.Text(tr("Changes:")).FontSize(12).Color(mutedInk)
				countBadge(trf("+%d added", q.added), emerald, newLineInk)
				countBadge(trf("~%d modified", q.modified), amber500, changedLineInk)
				countBadge(trf("-%d deleted", q.removed), rose, goneLineInk)
				label, icon := "Preview Changes", lucide.ChevronDown
				if q.preview {
					ui.Spacer()
					label, icon = "Hide Diff", lucide.ChevronUp
				}
				toggle := ui.ButtonBase(tr(label)).Height(28).PadX(10).Gap(6).Radius(6).Border(1, hairline).Background(raised).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
				toggle.Children(func() {
					ui.Icon(lucide.FileText).Size(14, 14).Color(ink)
					ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
					ui.Icon(icon).Size(14, 14).Color(ink)
				})
				if toggle.Clicked() {
					q.preview = !q.preview
				}
			})
			if q.preview {
				ui.Column().FillWidth().Radius(8).Border(1, hairline).Clip().Children(func() {
					ui.Row().FillWidth().Height(28).Background(muted.WithAlpha(muted.Alpha * 0.4)).DrawOver(drawLowerEdge).Children(func() {
						for _, side := range []string{"Original Source", "Modified Source"} {
							ui.Row().Basis(0).Grow(1).FillHeight().PadX(12).Items(ui.Center).Children(func() {
								ui.Text(tr(side)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
							})
						}
					})
					ui.Control("Changes", &q.handlers).FillWidth().Height(380).Draw(func(d *ui.DrawContext) {
						parts := q.handlers.Parts()
						q.view.Paint(d.Canvas, controls, d.Rect, components.CodeDiffSnapshot{
							Result: q.diff, Value: q.after, FontSize: 12, ReadOnly: true, VerticalScrollbarID: parts.At(0), HorizontalScrollbarID: parts.At(1),
						})
					})
				})
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		agreed = textButton(tr("Confirm & Save"), primaryButton, nil).Clicked()
	})
	if cancel || agreed || dismissed || closed {
		q.open = false
	}
	if agreed {
		ui.After(q.proceed)
	} else if !q.open && q.refuse != nil {
		q.refuse()
	}
}

// countBadge is a number of lines in the color of what happened to them.
func countBadge(text string, color, ink gfx.Color) {
	ui.Row().Height(20).PadX(8).Radius(10).Border(1, color.WithAlpha(0.4)).Background(color.WithAlpha(0.1)).Items(ui.Center).Children(func() {
		ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
	})
}

var rose = gfx.RGB(255, 32, 86)

// The inks of lines that are new, changed or gone.
var newLineInk, changedLineInk, goneLineInk gfx.Color

var _ = themed(func(pick shades) {
	newLineInk = pick(gfx.RGB(0, 122, 85), gfx.RGB(94, 233, 181))
	changedLineInk = pick(gfx.RGB(187, 77, 0), gfx.RGB(255, 210, 48))
	goneLineInk = pick(gfx.RGB(199, 0, 54), gfx.RGB(255, 161, 173))
})
