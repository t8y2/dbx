package main

import (
	"fmt"
	"slices"
	"strconv"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// diffPart is a part of a line, which can be what changed in it.
type diffPart struct {
	Text    string `json:"value"`
	Changed bool   `json:"changed"`
}

// diffRow is a line of two versions beside each other, as buildNacosSideBySideDiff makes
// them. A side that has no such line is padding.
type diffRow struct {
	Left       *int       `json:"leftLineNumber"`
	Right      *int       `json:"rightLineNumber"`
	LeftText   string     `json:"leftContent"`
	RightText  string     `json:"rightContent"`
	LeftKind   string     `json:"leftType"`
	RightKind  string     `json:"rightType"`
	LeftParts  []diffPart `json:"leftInline"`
	RightParts []diffPart `json:"rightInline"`
}

func (r *diffRow) changed() bool { return r.LeftKind != "equal" || r.RightKind != "equal" }

// diffDialog compares two versions of a configuration.
type diffDialog struct {
	open          bool
	title         string
	before, after string // what each side is
	action        string // "" for a dialog that only shows
	destructive   bool
	merges        bool // lines of the right side can be taken over into a draft
	busy          bool // what was agreed to goes on, or the versions are being read
	proceed       func()

	old, new string
	compares int
	rows     []diffRow
	changes  []int // the rows that changed
	at       int   // in changes
	failure  string
	widest   float32 // of the lines, or 0 until it was measured
	room     float32 // of the list

	inline bool
	lines  []inlineLine
	list   ui.ListState
	taken  map[int]bool
	draft  string
}

// inlineLine is a line of the comparison in one column.
type inlineLine struct {
	number *int
	kind   string
	text   string
	parts  []diffPart
}

// show opens the dialog, which has the texts once compare was called.
func (d *diffDialog) show(shown diffDialog) {
	shown.open, shown.compares, shown.inline = true, d.compares+1, d.inline
	shown.list.Passive = true
	*d = shown
}

func (d *diffDialog) compare(w *workspace, before, after string) {
	d.old, d.new = before, after
	d.compares++
	compares := d.compares
	w.background.run(func() func() {
		var rows []diffRow
		err := w.core.call("nacos.diff", map[string]string{"before": before, "after": after}, &rows)
		return func() {
			if d.compares != compares {
				return
			}
			if err != nil {
				d.failure = err.Error()
				return
			}
			d.take(rows)
		}
	})
}

func (d *diffDialog) take(rows []diffRow) {
	d.rows, d.changes, d.lines, d.at, d.widest, d.taken = rows, nil, nil, 0, 0, map[int]bool{}
	for i := range rows {
		r := &rows[i]
		if r.changed() {
			d.changes = append(d.changes, i)
		}
		if r.LeftKind != "padding" {
			kind := r.LeftKind
			if kind == "modify" {
				kind = "delete"
			}
			d.lines = append(d.lines, inlineLine{r.Left, kind, r.LeftText, r.LeftParts})
		}
		if r.changed() && r.RightKind != "padding" {
			d.lines = append(d.lines, inlineLine{r.Right, "insert", r.RightText, r.RightParts})
		}
	}
	d.reveal()
}

// counts are how many lines were added, removed and changed.
func (d *diffDialog) counts() (added, removed, modified int) {
	for _, i := range d.changes {
		switch r := &d.rows[i]; {
		case r.LeftKind == "padding":
			added++
		case r.RightKind == "padding":
			removed++
		default:
			modified++
		}
	}
	return added, removed, modified
}

func (d *diffDialog) step(by int) {
	d.at = (d.at + by + len(d.changes)) % len(d.changes)
	d.reveal()
}

// reveal scrolls to the change that is looked at, and in one column to the first.
func (d *diffDialog) reveal() {
	switch {
	case len(d.changes) == 0:
	case d.inline:
		d.list.ScrollTo(slices.IndexFunc(d.lines, func(line inlineLine) bool { return line.kind != "equal" }), ui.ListCenter)
	default:
		d.list.ScrollTo(d.changes[d.at], ui.ListCenter)
	}
}

// takeRow takes the line of the right side over into the draft, or gives it back.
func (d *diffDialog) takeRow(w *workspace, row int, take bool) {
	if d.taken[row] = take; !take {
		delete(d.taken, row)
	}
	rows := []int{}
	for row := range d.taken {
		rows = append(rows, row)
	}
	slices.Sort(rows)
	compares := d.compares
	w.background.run(func() func() {
		var draft string
		err := w.core.call("nacos.draft", map[string]any{"before": d.old, "after": d.new, "rows": rows}, &draft)
		return func() {
			if d.compares != compares {
				return
			}
			w.report(err)
			d.draft = draft
		}
	})
}

// The colors of what was taken away and what was added (NacosConfigDiffPane.vue).
var diffRemoved, diffAdded, diffRemovedInk, diffAddedInk, diffRemovedPart, diffAddedPart, diffPadding gfx.Color

var _ = themed(func(pick shades) {
	diffRemoved, diffAdded = gfx.RGBA(251, 44, 54, 0.2), gfx.RGBA(0, 188, 125, 0.18)
	diffRemovedInk, diffAddedInk = pick(gfx.RGB(193, 0, 7), gfx.RGB(254, 242, 242)), pick(gfx.RGB(0, 122, 85), gfx.RGB(236, 253, 245))
	diffRemovedPart, diffAddedPart = gfx.RGBA(251, 44, 54, 0.8), gfx.RGBA(0, 188, 125, 0.75)
	diffPadding = muted.WithAlpha(muted.Alpha * 0.5)
})

const (
	diffRowHeight = 24
	diffGutter    = 52
	diffFont      = 13
)

func (d *diffDialog) declare(w *workspace) {
	if !d.open {
		return
	}
	page := ui.PageBounds()
	cancelled, agreed := false, false
	dismissed, closed := dialog{title: tr(firstText(d.title, "Config Content Compare")), width: min(page.Width*0.96, 1440), height: min(page.Height*0.88, 900)}.declare(func() {
		ui.Column().Fill().Gap(12).Children(func() {
			d.declareTools(w)
			d.declareRows()
			if d.merges && len(d.taken) > 0 {
				ui.Column().FillWidth().Shrink(0).Gap(4).Children(func() {
					ui.Wrap(trf("Merge draft with %d changes selected. Copy only. No changes to the batch plan and no publishing.", len(d.taken))).FontSize(12).Color(mutedInk).FillWidth()
					ui.Scroll().FillWidth().MaxHeight(page.Height*0.2).Radius(4).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
						ui.Wrap(d.draft).FontSize(12).FontFace(gridFace).Color(ink).Pad(8).FillWidth()
					})
				})
			}
		})
	}, func() {
		ui.Spacer()
		if d.merges {
			if len(d.taken) > 0 && textButton(tr("Clear"), outlineButton, nil).Clicked() {
				clear(d.taken)
			}
			if enabled(textButton(tr("Copy merge draft"), primaryButton, nil), len(d.taken) > 0).Clicked() {
				w.report(app.SetClipboardText(d.draft))
				w.toast("Copied")
			}
		}
		if d.action != "" {
			kind := primaryButton
			if d.destructive {
				kind = dangerButton
			}
			agreed = enabled(textButton(tr(d.action), kind, nil), !d.busy && d.rows != nil).Clicked()
		}
		cancelled = enabled(textButton(tr("Cancel"), outlineButton, nil), !d.busy).Clicked()
	})
	switch {
	case agreed:
		ui.After(d.proceed)
	case d.busy && d.rows != nil:
	case cancelled || dismissed || closed:
		d.open = false
		d.compares++
	}
}

func (d *diffDialog) declareTools(w *workspace) {
	ui.Row().FillWidth().Height(28).Shrink(0).Gap(12).Items(ui.Center).Children(func() {
		if ui.Checkbox(&d.inline, tr("Inline compare")).FontSize(14).Gap(8).Changed() {
			ui.After(d.reveal)
		}
		ui.Spacer()
		if d.merges && !d.inline && len(d.changes) > 0 {
			row := d.changes[d.at]
			take := d.taken[row]
			if ui.Checkbox(&take, tr("Use the change on the right for this line")).FontSize(14).Gap(8).Changed() {
				ui.After(func() { d.takeRow(w, row, take) })
			}
		}
		if d.rows == nil {
			return
		}
		added, removed, modified := d.counts()
		ui.Text(trf("+%d / -%d / ~%d lines", added, removed, modified)).FontSize(12).Color(mutedInk)
		if len(d.changes) == 0 || d.inline {
			return
		}
		if iconButton("Previous difference", lucide.ChevronUp).Clicked() {
			ui.After(func() { d.step(-1) })
		}
		ui.Text(fmt.Sprintf("%d / %d", d.at+1, len(d.changes))).FontSize(12).Color(mutedInk)
		if iconButton("Next difference", lucide.ChevronDown).Clicked() {
			ui.After(func() { d.step(1) })
		}
	})
}

func (d *diffDialog) declareRows() {
	if !d.inline {
		ui.Row().FillWidth().Shrink(0).Gap(16).Children(func() {
			for _, name := range []string{firstText(d.before, "Current official version:"), firstText(d.after, "This release content:")} {
				ui.Text(tr(name)).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Basis(0).Grow(1).Ellipsis()
			}
		})
	}
	area := ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Radius(2).Border(1, hairline).Background(codePaper).Clip()
	area.Children(func() {
		switch {
		case d.failure != "":
			ui.Wrap(d.failure).FontSize(14).Color(danger).Margin(12)
			return
		case d.rows == nil:
			declareNotice(tr("Loading..."), mutedInk, true)
			return
		}
		count := len(d.rows)
		if d.inline {
			count = len(d.lines)
		}
		d.measure()
		ui.List(&d.list, count, func(row ui.ListRow) {
			row.Element.FillWidth().Height(diffRowHeight).Draw(func(draw *ui.DrawContext) { d.draw(draw, row.Index) })
		}).Fill()
	})
	area.Draw(func(draw *ui.DrawContext) {
		if d.room != draw.Rect.Width-2 {
			d.room = draw.Rect.Width - 2
			draw.Canvas.RequestFrame()
		}
	})
}

// measure lets the list scroll as far sideways as the longest line needs.
func (d *diffDialog) measure() {
	if d.widest == 0 {
		canvas, font := ui.Canvas(), gfx.TextStyle{Size: diffFont, Mono: true}
		d.widest = 1
		for i := range d.rows {
			d.widest = max(d.widest, canvas.TextWidthStyle(d.rows[i].LeftText, font), canvas.TextWidthStyle(d.rows[i].RightText, font))
		}
	}
	inside := d.room/2 - diffGutter - 12
	if d.inline {
		inside = d.room - diffGutter - 28
	}
	d.list.RowWidth = d.room + max(d.widest-inside, 0)
}

// draw paints a line. Both sides scroll sideways together, each within its own half.
func (d *diffDialog) draw(draw *ui.DrawContext, i int) {
	canvas, x, room := draw.Canvas, draw.Rect.X+d.list.ScrollX(), d.room
	if d.inline {
		if i >= len(d.lines) {
			return
		}
		line := &d.lines[i]
		sign := map[string]string{"delete": "-", "insert": "+"}[line.kind]
		d.drawSide(canvas, gfx.Rect{X: x, Y: draw.Rect.Y, Width: room, Height: diffRowHeight}, line.number, sign, line.kind, line.kind, line.text, line.parts)
		return
	}
	if i >= len(d.rows) {
		return
	}
	r, half := &d.rows[i], room/2
	left, right := gfx.Rect{X: x, Y: draw.Rect.Y, Width: half, Height: diffRowHeight}, gfx.Rect{X: x + half, Y: draw.Rect.Y, Width: room - half, Height: diffRowHeight}
	d.drawSide(canvas, left, r.Left, "", r.LeftKind, "delete", r.LeftText, r.LeftParts)
	d.drawSide(canvas, right, r.Right, "", r.RightKind, "insert", r.RightText, r.RightParts)
	canvas.Fill(gfx.Rect{X: right.X, Y: right.Y, Width: 1, Height: right.Height}, hairline)
	if len(d.changes) > 0 && i == d.changes[d.at] {
		canvas.Fill(gfx.Rect{X: left.X, Y: left.Y, Width: 3, Height: left.Height}, blue500)
		canvas.Fill(gfx.Rect{X: right.X, Y: right.Y, Width: 3, Height: right.Height}, blue500)
	}
}

// drawSide paints a line of one version. change is what it means there when it changed.
func (d *diffDialog) drawSide(canvas *gfx.Canvas, r gfx.Rect, number *int, sign, kind, change, text string, parts []diffPart) {
	tint, strong := ink, gfx.Color{}
	switch {
	case kind == "padding":
		canvas.Fill(r, diffPadding)
		return
	case kind == "equal":
	case change == "delete":
		canvas.Fill(r, diffRemoved)
		tint, strong = diffRemovedInk, diffRemovedPart
	default:
		canvas.Fill(r, diffAdded)
		tint, strong = diffAddedInk, diffAddedPart
	}
	font := gfx.TextStyle{Size: diffFont, Mono: true, Color: tint}
	if number != nil {
		digits := font
		digits.Color = mutedInk
		label := strconv.Itoa(*number)
		width := canvas.TextWidthStyle(label, digits)
		canvas.Label(label, gfx.Rect{X: r.X + diffGutter - 8 - width, Y: r.Y, Width: width + 1, Height: r.Height}, digits)
	}
	start := r.X + diffGutter + 6
	if sign != "" || d.inline {
		canvas.Label(sign, gfx.Rect{X: start, Y: r.Y, Width: 16, Height: r.Height}, font)
		start += 16
	}
	inside := gfx.Rect{X: start, Y: r.Y, Width: r.X + r.Width - start, Height: r.Height}
	if len(parts) == 0 {
		parts = []diffPart{{Text: text}}
	}
	canvas.Clip(inside)
	x := start - d.list.ScrollX()
	for _, part := range parts {
		width := canvas.TextWidthStyle(part.Text, font)
		style := font
		if part.Changed {
			canvas.Rounded(gfx.Rect{X: x, Y: r.Y + 3, Width: width, Height: r.Height - 6}, 2, strong)
			style.Color = gfx.RGB(255, 255, 255)
		}
		canvas.Label(part.Text, gfx.Rect{X: x, Y: r.Y, Width: width + 2, Height: r.Height}, style)
		x += width
	}
	canvas.Unclip()
}
