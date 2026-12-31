package main

import (
	"fmt"
	"math"
	"slices"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// refreshTimer reads the result again from time to time while its tab is on screen.
type refreshTimer struct {
	open    bool // the list of times
	on      bool
	every   int // seconds
	started time.Duration
	seen    time.Duration // the last paint of the tab
}

// refreshTimes are the choices, in seconds.
var refreshTimes = []int{5, 10, 30, 60, 300}

func (t *refreshTimer) start(every int, now time.Duration) {
	t.on, t.every, t.started, t.seen = true, every, now, now
}

// repeatable reports whether everything the refresh would run only reads. What writes
// does not run by itself, whatever the settings say about questions.
func (p *resultPane) repeatable() bool {
	return len(p.results) > 0 && !p.imported && !slices.ContainsFunc(p.results, func(r *statementResult) bool { return r.Writes })
}

// tick refreshes the result when it is time. It has to be called in every paint of the
// tab, and asks for the next one.
func (p *resultPane) tick(now time.Duration) {
	t := &p.timer
	if !t.on {
		return
	}
	if !p.repeatable() {
		t.on = false
		return
	}
	if now-t.seen > 2*time.Second { // the tab was not on screen
		t.started = now
	}
	t.seen = now
	if left := t.started + time.Duration(t.every)*time.Second - now; left > 0 {
		// The hand of the clock moves with the seconds.
		ui.Canvas().RequestFrameIn(min(left, time.Second))
		return
	}
	t.started = now
	ui.Canvas().RequestFrameIn(time.Second)
	current := p.current()
	if _, editing := current.grid.grid.Editing(); !editing && p.pending() == 0 && !p.loading && !p.saving && !p.tab.busy && !p.typing() {
		p.refresh()
	}
}

// typing reports conditions of a table that were not applied yet. A refresh would.
func (p *resultPane) typing() bool {
	if documents := p.tab.documents; documents != nil {
		return documents.query != documents.typed()
	}
	table := p.tab.table
	return table != nil && table.query != tableQuery{table.where.text(), table.order.text()}
}

func (p *resultPane) declareTimer() {
	t := &p.timer
	if t.every == 0 {
		t.every = 10
	}
	now := ui.Canvas().Now()
	if !p.repeatable() {
		t.on = false
		return
	}
	label, hint, tint := "Auto", "Auto-refresh results", mutedInk
	if t.on {
		label, hint, tint = fmt.Sprintf("%ds", t.every), fmt.Sprintf("Refresh every %ds", t.every), primaryInk
	}
	button := ui.ButtonBase(hint).Height(20).Shrink(0).PadX(6).Gap(4).Radius(6).Items(ui.Center).Tooltip(hint)
	if t.on {
		button.Background(primaryInk.WithAlpha(0.1)).Hover(ui.Look{}.Background(primaryInk.WithAlpha(0.15)))
	} else {
		button.Hover(ui.Look{}.Background(accent))
	}
	turn := 0.0
	if t.on {
		turn = float64(now-t.started) / float64(time.Duration(t.every)*time.Second)
	}
	button.Children(func() {
		ui.Icon(clockIcon(turn)).Size(12, 12).Color(tint)
		if t.on || !p.tight {
			ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(tint)
		}
	})
	if button.Clicked() {
		t.open = !t.open
	}
	ui.Menu(button, &t.open, func(menu *ui.MenuItems) {
		menu.Align(ui.End)
		menu.WidthRange(160, 0)
		word := "Start auto-refresh"
		if t.on {
			word = "Stop auto-refresh"
		}
		if menu.Item(word).Clicked() {
			if t.on {
				t.on = false
			} else {
				t.start(t.every, now)
			}
		}
		for _, every := range refreshTimes {
			if menu.Item(fmt.Sprintf("Refresh every %ds", every)).Chosen(t.on && t.every == every).Clicked() {
				t.start(every, now)
			}
		}
	})
	p.tick(now)
}

// clockIcon is lucide's timer with its hand turned by a share of the circle.
func clockIcon(turn float64) gfx.Icon {
	sin, cos := math.Sincos(turn * 2 * math.Pi)
	const reach = 8 * 0.5523 // of the control points of a quarter of the circle
	return gfx.Icon{ViewBox: 24, Stroke: 2, Cap: gfx.CapRound, Join: gfx.JoinRound, Commands: []gfx.PathCommand{
		gfx.MoveTo(10, 2), gfx.LineTo(14, 2),
		gfx.MoveTo(12, 6), gfx.CubicTo(12+reach, 6, 20, 14-reach, 20, 14), gfx.CubicTo(20, 14+reach, 12+reach, 22, 12, 22),
		gfx.CubicTo(12-reach, 22, 4, 14+reach, 4, 14), gfx.CubicTo(4, 14-reach, 12-reach, 6, 12, 6),
		gfx.MoveTo(12, 14), gfx.LineTo(12+6*float32(sin), 14-6*float32(cos)),
	}}
}
