package main

import (
	"cmp"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// dialog is the web client's DialogContent: a title with a close button, the body, and
// the buttons on a band along the bottom.
type dialog struct {
	name   string // its identity where another dialog has the same title
	title  string
	about  string     // what it is for, below the title
	icon   *gfx.Icon  // before the title
	danger bool       // the title and its icon are red
	calm   bool       // its icon has the color of the title and does not warn
	asks   bool       // it needs an answer: only its buttons close it
	marker *gfx.Color // a bar before the title
	tint   gfx.Color  // of the icon, instead of that of a warning
	width  float32
	height float32 // of all of it, for a body that scrolls; the body's own when zero
	// focus is the button that has the keyboard as the dialog opens.
	focus   gfx.ID
	fills   bool    // the first field has the keyboard instead
	compact bool    // the title has a small icon of its color, or none
	foot    float32 // the height of the band with the buttons, 66 when zero
	stays   bool    // a press beside it does not close it
	// flush has the body reach the sides, and the bottom when it has a height. Else it
	// follows the title closely.
	flush bool
}

// dialogPart is the identity of a part of a dialog. It has the dialog's name in it,
// because one can be open over another.
func dialogPart(dialog, part string) gfx.ID {
	ui.Key(dialog + "/" + part)
	return ui.ID()
}

// declare shows the dialog over the page. It reports how the user left it: with Escape
// or a press beside it, or with the close button. footer is nil for a dialog without
// buttons.
func (d dialog) declare(body, footer func()) (dismissed, closed bool) {
	iconInk, titleInk := warning, ink
	switch {
	case d.danger:
		iconInk, titleInk = danger, danger
	case d.asks, d.calm:
		iconInk = ink
	}
	head := float32(16)
	switch {
	case d.compact:
		iconInk = ink
	case d.tint != (gfx.Color{}):
		iconInk = d.tint
	case d.icon != nil:
		head = 20
	}
	name := cmp.Or(d.name, d.title)
	scope, dismissID, closeID := dialogPart(name, "scope"), dialogPart(name, "dismiss"), dialogPart(name, "close")
	beside := dismissID
	if d.stays {
		beside = gfx.ID{}
	}
	if d.focus.IsZero() && !d.fills { // the keyboard has to be somewhere in the dialog
		d.focus = closeID
	}
	box := ui.Dialog(ui.DialogSpec{
		Title: d.title, Bare: true, Width: d.width, Scope: scope, DismissID: beside, CloseID: closeID, InitialFocusID: d.focus,
		Backdrop: scrim, Height: d.height,
	})
	box.Body(func() {
		// Without a key of its own the button that confirms would take over the keyboard
		// from the one with the same label in the dialog it follows, and Enter would confirm.
		ui.Key(name)
		page, top, inset := ui.Column().FillWidth(), float32(17), float32(16)
		if d.height > 0 {
			page.FillHeight()
			head, top, inset = 20, 14, 15
		}
		sides := float32(17)
		if d.flush {
			sides = 0
			if d.height == 0 {
				inset = 8
			}
		}
		page.Children(func() {
			ui.Row().Height(head).Shrink(0).MarginSides(top, 48, 0, 17).Gap(8).Items(ui.Center).Children(func() {
				if d.marker != nil {
					ui.Slot().Size(4, 16).Shrink(0).Radius(2).Background(*d.marker)
				}
				if d.icon != nil {
					ui.Icon(*d.icon).Size(head, head).Color(iconInk)
				}
				ui.Text(d.title).FontSize(16).Weight(gfx.WeightMedium).Color(titleInk).Ellipsis()
			})
			if d.about != "" {
				ui.Column().FillWidth().PadX(17).MarginTop(7).Shrink(0).Children(func() { paragraph(d.about) })
				top += 47
			}
			if d.height > 0 {
				ui.Column().FillWidth().PadX(sides).MarginTop(inset).Basis(0).Grow(1).MinHeight(0).Children(body)
			} else {
				// What is taller than the window scrolls, so that the buttons stay in it.
				room := ui.PageBounds().Height - 32 - top - head - inset
				if footer != nil {
					room -= 16 + cmp.Or(d.foot, 66)
				}
				ui.Scroll().FillWidth().MarginTop(inset).MaxHeight(max(room, 80)).Children(func() {
					ui.Column().FillWidth().PadX(sides).Children(body)
				})
			}
			if footer != nil {
				ui.Row().FillWidth().MarginTop(16).PadX(17).Height(cmp.Or(d.foot, 66)).Shrink(0).Gap(8).Items(ui.Center).
					Draw(drawDialogFooter).Children(footer)
			}
		})
		if d.asks {
			return
		}
		closing := ui.ButtonBase(tr("Close")).Hit(closeID, tr("Close")).Absolute().Top(9).Right(9).Size(28, 28).Radius(6).
			Hover(ui.Look{}.Background(muted)).Focus(focusLook())
		closing.Children(func() { ui.Icon(lucide.X).Size(16, 16).Color(ink) })
	})
	canvas := ui.Canvas()
	if d.asks {
		return false, false
	}
	return canvas.Clicked(dismissID), canvas.Clicked(closeID)
}

var scrim gfx.Color

var _ = themed(func(pick shades) { scrim = pick(gfx.RGBA(0, 0, 0, 0.25), paper.WithAlpha(0.7)) })

func drawDialogFooter(d *ui.DrawContext) {
	r := d.Rect
	// The band ends in the dialog's rounded corners, inside its border.
	d.Canvas.Rounded(gfx.Rect{X: r.X + 1, Y: r.Y, Width: r.Width - 2, Height: r.Height - 1}, 9, muted.WithAlpha(muted.Alpha*0.5).Over(raised))
	d.Canvas.Fill(gfx.Rect{X: r.X + 1, Y: r.Y, Width: r.Width - 2, Height: 10}, muted.WithAlpha(muted.Alpha*0.5).Over(raised))
	d.Canvas.Fill(gfx.Rect{X: r.X + 1, Y: r.Y, Width: r.Width - 2, Height: 1}, hairline)
}

// focusLook is the ring of a control the keyboard is on.
func focusLook() ui.Look { return ui.Look{}.Ring(3, ring.WithAlpha(0.5)).Border(ring) }

type buttonKind uint8

const (
	primaryButton buttonKind = iota
	outlineButton
	quietButton
	dangerButton
	ghostButton // the web client's ghost: a text that is not muted, and no border
)

// textButton is the web client's Button at its default size, with an optional icon
// before its label.
func textButton(label string, kind buttonKind, icon *gfx.Icon) ui.Box {
	return sizedButton(label, kind, icon, 32, 14)
}

// messageButton is the Button at the size it has in a message of the assistant.
func messageButton(label string, kind buttonKind, icon *gfx.Icon) ui.Box {
	return sizedButton(label, kind, icon, 26, 11)
}

func sizedButton(label string, kind buttonKind, icon *gfx.Icon, height, font float32) ui.Box {
	return wordedButton(tr(label), kind, icon, height, font)
}

// wordedButton is a button with a text that is not one of the client.
func wordedButton(label string, kind buttonKind, icon *gfx.Icon, height, font float32) ui.Box {
	look, tint := ui.Look{}.Background(muted), ink
	button := ui.ButtonBase(label).Height(height).Shrink(0).PadX(10).Gap(font/2 + 1).Items(ui.Center).Radius(6).Focus(focusLook())
	switch kind {
	case primaryButton:
		tint, look = onPrimary, ui.Look{}
		button.Background(primaryInk).Border(1, primaryInk)
	case outlineButton:
		button.Background(raised).Border(1, hairline)
	case quietButton:
		tint = mutedInk
		button.Border(1, gfx.Color{})
	case ghostButton:
		button.Border(1, gfx.Color{})
	case dangerButton:
		tint, look = danger, ui.Look{}.Background(danger.WithAlpha(0.2))
		button.Background(danger.WithAlpha(0.1)).Border(1, gfx.Color{})
	}
	return button.Hover(look).Children(func() {
		if icon != nil {
			ui.Icon(*icon).Size(font+2, font+2).Color(tint)
		}
		ui.Text(label).FontSize(font).Weight(gfx.WeightMedium).Color(tint)
	})
}

// enabled dims a button that cannot be used now.
func enabled(button ui.Box, on bool) ui.Box {
	if !on {
		button.Opacity(0.5)
	}
	return button.Disabled(!on)
}

// declareCloseQuestion asks about tabs that are closing with something to lose.
func (w *workspace) declareCloseQuestion() {
	unsaved := w.unsavedClosing()
	if len(unsaved) == 0 {
		return
	}
	tab := unsaved[0]
	message := trf("%q has unsaved changes that will be lost if closed.", fullTitle(tab))
	if len(unsaved) > 1 {
		message = trf("%d SQL tabs you are closing have unsaved changes. DBX is currently showing %q.", len(unsaved), fullTitle(tab))
	}
	ui.Key("close question")
	ui.Part("cancel")
	cancelID := ui.ID()
	cancel := false
	dismissed, closed := dialog{title: tr("Unsaved changes"), icon: &lucide.TriangleAlert, width: 448, focus: cancelID}.declare(func() {
		ui.Wrap(tr(message)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		cancel = textButton(tr("Cancel"), quietButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		ui.Spacer()
		if textButton(tr("Discard"), dangerButton, nil).Clicked() {
			w.discardClosing(tab)
		}
		if len(unsaved) > 1 && textButton(tr("Discard all"), dangerButton, nil).Clicked() {
			for _, tab := range unsaved {
				w.discardClosing(tab)
			}
		}
		if textButton(tr("Save"), primaryButton, nil).Clicked() {
			w.saveClosing(tab)
		}
	})
	if cancel || dismissed || closed {
		w.closing, w.quit = nil, quitting{}
	}
}
