package main

import (
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// tabSwitcher is the list of tabs that Ctrl+Tab steps through, from the last used on.
// Letting go of Control shows the one it is at.
type tabSwitcher struct {
	tabs   []tabPage // none while it is closed
	at     int
	reveal bool
}

// step opens the list at the tab used before the one shown, or moves on in it.
func (s *tabSwitcher) step(w *workspace, by int) {
	if len(s.tabs) == 0 {
		*s = tabSwitcher{tabs: w.recentOrder()}
	}
	if count := len(s.tabs); count > 0 {
		s.at, s.reveal = (s.at+by+count)%count, true
	}
}

// modifierOf is what a modifier key holds.
func modifierOf(key gfx.Key) gfx.Modifiers {
	switch key {
	case gfx.KeyControlLeft, gfx.KeyControlRight:
		return control
	case gfx.KeyAltLeft, gfx.KeyAltRight:
		return alt
	case gfx.KeyShiftLeft, gfx.KeyShiftRight:
		return shift
	case gfx.KeyMetaLeft, gfx.KeyMetaRight:
		return gfx.ModifierMeta
	}
	return 0
}

func (s *tabSwitcher) close() { *s = tabSwitcher{} }

func (s *tabSwitcher) choose(w *workspace) {
	if len(s.tabs) > 0 {
		w.activate(s.tabs[s.at])
	}
	s.close()
}

// modifierReleased is told of every modifier that goes up in the window.
func (w *workspace) modifierReleased(event gfx.ModifierReleaseEvent) gfx.EventResult {
	if len(w.switcher.tabs) == 0 || boundChords["tabSwitcher"].modifiers&modifierOf(event.Key) == 0 {
		return gfx.EventResult{}
	}
	w.switcher.choose(w)
	return gfx.EventResult{Handled: true, Repaint: true}
}

// focusLost closes the list: the key that would is let go somewhere else.
func (w *workspace) focusLost() gfx.EventResult {
	open := len(w.switcher.tabs) > 0
	w.switcher.close()
	return gfx.EventResult{Repaint: open}
}

func (s *tabSwitcher) shortcuts(w *workspace) {
	if len(w.tabs) == 0 {
		return
	}
	keys, bound := boundChords["tabSwitcher"]
	if bound && ui.Shortcut(keys.modifiers, keys.key) {
		s.step(w, 1)
		if keys.modifiers == 0 { // there is nothing to let go of
			s.choose(w)
		}
	}
	if bound && keys.modifiers&^shift != 0 && ui.Shortcut(keys.modifiers^shift, keys.key) {
		s.step(w, -1)
	}
	if len(s.tabs) == 0 {
		return
	}
	for _, held := range []gfx.Modifiers{keys.modifiers, 0} {
		switch {
		case ui.Shortcut(held, "down"):
			s.step(w, 1)
		case ui.Shortcut(held, "up"):
			s.step(w, -1)
		case ui.Shortcut(held, "enter"):
			s.choose(w)
		case ui.Shortcut(held, "escape"):
			s.close()
		}
	}
}

func (s *tabSwitcher) declare(w *workspace) {
	if len(s.tabs) == 0 {
		return
	}
	page := ui.PageBounds()
	ui.Key("tab switcher")
	outside := ui.ID()
	picked := -1
	ui.Overlay(ui.OverlaySpec{Band: ui.LayerPaneChrome, Bounds: gfx.Rect{Width: page.Width, Height: page.Height}}).Children(func() {
		ui.Column().Fill().Items(ui.Center).PadTop(page.Height*0.18).Hit(outside, tr("Close")).TabStop(false).Children(func() {
			box := ui.Column().Width(420).Radius(10).Border(1, hairline).Background(raised).Shadow(ui.ShadowLG)
			box.HitWith(ui.ID(), "Switch Tab", gfx.HitOptions{Role: gfx.RoleListBox})
			box.Children(func() {
				ui.Row().FillWidth().Height(33).PadX(12).PadBottom(1).Items(ui.Center).Draw(drawLineBelow).Children(func() {
					ui.Text(tr("Switch Tab")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
				})
				list := ui.Scroll().MaxHeight(page.Height * 0.6).FillWidth()
				list.Children(func() {
					ui.Column().FillWidth().Pad(4).Children(func() {
						for i := range s.tabs {
							ui.KeyInt(i)
							if s.declareTab(w, i, list) {
								picked = i
							}
						}
					})
				})
				s.declareHints()
			})
		})
	})
	if picked >= 0 {
		s.at = picked
		s.choose(w)
	} else if ui.Canvas().Clicked(outside) {
		s.close()
	}
}

func (s *tabSwitcher) declareTab(w *workspace, i int, list ui.Box) bool {
	tab, id := s.tabs[i], ui.ID()
	row := ui.Row().FillWidth().Height(48).Shrink(0).PadX(8).Gap(8).Items(ui.Center).Radius(8).
		HitWith(id, fullTitle(tab), gfx.HitOptions{Role: gfx.RoleOption, Selected: i == s.at})
	if event, ok := ui.Canvas().PointerOn(id); ok && event.Kind == gfx.PointerMove {
		s.at = i
	}
	connection := w.connection(tab.place().ConnectionID)
	color, colored := gfx.Color{}, false
	if connection != nil {
		color, colored = parseColor(connection.Color)
	}
	chosen := i == s.at
	row.Draw(func(d *ui.DrawContext) {
		fill := gfx.Color{}
		if chosen {
			fill = accent
		}
		if colored {
			fill = color.WithAlpha(0.07)
			if chosen {
				fill = color.WithAlpha(0.28)
			}
		}
		d.Canvas.Rounded(d.Rect, 8, fill)
		if colored {
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 3, Height: d.Rect.Height}, color)
		}
	})
	if chosen && s.reveal {
		reveal(list, row, func() { s.reveal = false })
	}
	row.Children(func() {
		icon, _ := tab.icon()
		ui.Icon(icon).Size(16, 16).Shrink(0).Color(ink)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
			ui.Text(fullTitle(tab)).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			where := w.connectionName(tab.place().ConnectionID)
			if database := tab.place().Database; database != "" {
				where += " · " + database
			}
			ui.Text(where).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
		})
		ui.Row().Height(19).PadX(6).Shrink(0).Items(ui.Center).Radius(4).Background(muted).Children(func() {
			ui.Text(tr(kindLabel(tab.kind()))).FontSize(10).Color(mutedInk)
		})
	})
	return row.Clicked()
}

func (s *tabSwitcher) declareHints() {
	key := func(label string) {
		ui.Row().Height(20).PadX(6).Shrink(0).Items(ui.Center).Radius(4).Background(muted).Children(func() {
			ui.Text(label).FontSize(12).Mono().Color(mutedInk)
		})
	}
	hint := func(text string) { ui.Text(tr(text)).FontSize(12).LineHeight(16).Color(mutedInk) }
	ui.Row().FillWidth().Height(53).PadX(12).PadTop(1).Items(ui.Center).Draw(func(d *ui.DrawContext) {
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: d.Rect.Width, Height: 1}, hairline)
	}).Children(func() {
		ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
			ui.Row().Gap(4).Items(ui.Center).Children(func() {
				key(keyHint(boundKeys["tabSwitcher"]))
				hint("/")
				key(keyHint(strings.Replace("+"+boundKeys["tabSwitcher"], "+", "+Shift+", 1)[1:]))
			})
			hint("keep pressing to move, release to switch")
		})
		ui.Row().Gap(4).Items(ui.Center).Self(ui.End).MarginBottom(5).Children(func() {
			key(tr("Esc"))
			hint("Close")
		})
	})
}

func drawLineBelow(d *ui.DrawContext) {
	d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + d.Rect.Height - 1, Width: d.Rect.Width, Height: 1}, hairline)
}
