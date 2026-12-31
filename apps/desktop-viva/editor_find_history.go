package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// findHistory is what the user looked for in the editors, the latest first. It can have
// parts of SQL in it and is not stored.
var findHistory []string

const maxFindHistory, maxFindLength = 12, 500

func rememberFind(query string) {
	if strings.TrimSpace(query) == "" || len([]rune(query)) > maxFindLength {
		return
	}
	others := slices.DeleteFunc(slices.Clone(findHistory), func(past string) bool { return past == query })
	findHistory = slices.Insert(others, 0, query)[:min(len(others)+1, maxFindHistory)]
}

// findRecent is the list of them under the field.
type findRecent struct {
	open   bool
	active int // the row the keyboard is on, or -1
	field  gfx.ID
	under  gfx.Rect
	area   gfx.Rect
}

func (r *findRecent) show() {
	if !r.open && len(findHistory) > 0 {
		r.open, r.active = true, -1
	}
}

// key takes the keys of the list while it is open, and the one that opens it.
func (r *findRecent) key(bar *findBar, event gfx.KeyEvent) bool {
	if event.Modifiers != 0 {
		return false
	}
	if event.Key == gfx.KeyDown {
		r.show()
	}
	switch {
	case !r.open:
		return false
	case event.Key == gfx.KeyDown:
		r.active = min(r.active+1, len(findHistory))
	case event.Key == gfx.KeyUp:
		r.active = max(r.active-1, -1)
	case event.Key == gfx.KeyEscape:
		r.open = false
	case event.Key == gfx.KeyEnter && r.active >= 0:
		r.choose(bar, r.active)
	default:
		r.open = false
		return false
	}
	return true
}

// choose looks for one of the list again. The row after the last forgets them all.
func (r *findRecent) choose(bar *findBar, row int) {
	r.open, bar.focus = false, true
	if row == len(findHistory) {
		findHistory = nil
		return
	}
	bar.query.SetText(findHistory[row])
	rememberFind(findHistory[row])
}

const recentRow, recentHeight = 28, 140

func (r *findRecent) declare(bar *findBar) {
	if event, pressed := ui.Canvas().PointerOn(r.field); pressed && event.Kind == gfx.PointerDown && bar.query.Text() == "" {
		r.show()
	}
	if !r.open {
		return
	}
	if ui.Canvas().Focused() != r.field && !ui.CurrentPage().PointerOver(r.area) {
		r.open = false
		return
	}
	width := min(max(r.under.Width, 160), 320)
	height := min(float32(len(findHistory)+1)*recentRow, recentHeight) + 10
	overlay := ui.Overlay(ui.OverlaySpec{Band: ui.LayerPaneChrome, Bounds: gfx.Rect{Width: width, Height: height}})
	overlay.Below(r.under, 4, ui.Start).Children(func() {
		ui.Column().Fill().Pad(5).Background(raised).Radius(6).Border(1, popupBorder).Shadow(gfx.ShadowMD).Draw(func(d *ui.DrawContext) { r.area = d.Rect }).Children(func() {
			ui.Scroll().Fill().Children(func() {
				for i, query := range append(slices.Clone(findHistory), "Clear search history") {
					icon, color := lucide.History, ink
					if i == len(findHistory) {
						icon, color = lucide.Trash2, mutedInk
					}
					ui.KeyInt(i)
					row := ui.ButtonBase(query).FillWidth().Height(recentRow).Shrink(0).PadX(8).Gap(8).Items(ui.Center).Justify(ui.Start).Radius(4).Hover(ui.Look{}.Background(accent))
					if i == r.active {
						row.Background(accent)
					}
					row.Children(func() {
						ui.Icon(icon).Size(12, 12).Color(mutedInk)
						ui.Text(query).FontSize(12).Color(color).Ellipsis()
					})
					if row.Clicked() {
						r.choose(bar, i)
						return
					}
				}
			})
		})
	})
}
