package main

import (
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// workDialog is the web client's DialogScrollContent: a large dialog for work in several
// steps, which stays open while the user looks elsewhere. It is as high as its content and
// at most the window's height without 96.
type workDialog struct {
	title   string
	icon    gfx.Icon
	width   float32
	hide    string // what the button that puts it aside is called, when it has one
	busy    bool   // it cannot be closed now
	focus   gfx.ID
	page    int     // another page starts at its top
	follow  bool    // its end is in view until the user scrolls away from it
	tall    float32 // how much of the window it is high, or 0 for as high as its content
	compact bool    // it has the web client's smaller head and foot
}

// declare shows the dialog. The body scrolls; it is 38 narrower than the dialog.
func (d workDialog) declare(body, footer func()) (hidden, closed bool) {
	scope, closeID := dialogPart(d.title, "scope"), dialogPart(d.title, "close")
	head, below, edge, foot := float32(28), float32(12), float32(49), float32(66)
	if d.compact {
		head, below, edge, foot = 16, 16, 13, workFoot
	}
	most, least := ui.PageBounds().Height-96, float32(0)
	if d.tall > 0 {
		most = ui.PageBounds().Height * d.tall
		least = most
	}
	around := 17 + head + below + 16 + foot
	box := ui.Dialog(ui.DialogSpec{Title: d.title, Bare: true, Width: d.width, Scope: scope, CloseID: closeID, InitialFocusID: d.focus, Backdrop: scrim})
	box.Body(func() {
		ui.Column().FillWidth().Children(func() {
			ui.Row().FillWidth().Height(head).MarginTop(17).PadSides(0, edge, 0, 17).Gap(8).Items(ui.Center).Children(func() {
				ui.Icon(d.icon).Size(16, 16).Color(ink)
				ui.Text(tr(d.title)).FontSize(16).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Basis(0).Grow(1)
				if d.hide != "" {
					hidden = headButton(d.hide, lucide.Minimize2).Clicked()
				}
				if !d.busy {
					headButton("Close", lucide.X).Hit(closeID, tr("Close"))
				}
			})
			ui.KeyInt(d.page)
			ui.Scroll().FillWidth().MarginTop(below).MinHeight(least - around).MaxHeight(most - around).Follow(d.follow).Children(func() {
				ui.Column().FillWidth().PadSides(12, 21, 8, 17).Gap(16).Children(body)
			})
			ui.Row().FillWidth().MarginTop(16).PadX(17).Height(foot).Shrink(0).Gap(8).Items(ui.Center).Draw(drawDialogFooter).Children(footer)
		})
	})
	return hidden, !d.busy && ui.Canvas().Clicked(closeID)
}

func headButton(label string, icon gfx.Icon) ui.Box {
	button := ui.ButtonBase(tr(label)).Size(28, 28).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(label))
	return button.Children(func() { ui.Icon(icon).Size(16, 16).Color(ink) })
}

// wizardButton is a button with an icon at the default size of the web client, which
// keeps ten pixels between the two.
func wizardButton(label string, kind buttonKind, icon gfx.Icon) ui.Box {
	return textButton(tr(label), kind, &icon).Gap(12)
}

// panel is a framed part of a dialog.
func panel() ui.Box {
	return ui.Column().FillWidth().Radius(6).Border(1, hairline).Pad(12)
}

// fact is something the dialog knows under its name, in a frame.
func fact(name, value string) {
	ui.Column().Basis(0).Grow(1).MinWidth(0).Height(50).PadX(12).PadY(8).Radius(6).Border(1, hairline).Children(func() {
		smallText(tr(name))
		ui.Text(value).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
	})
}

// shownValue is a field of a form that cannot be changed here.
func shownValue(value string) ui.Box {
	return ui.Row().FillWidth().Height(32).PadX(8).Radius(6).Border(1, hairline).Items(ui.Center).Children(func() {
		ui.Text(value).FontSize(12).Color(ink).Ellipsis()
	})
}

// optionCard is one of a few choices, with a line about it.
func optionCard(label, about string, icon *gfx.Icon, chosen bool) ui.Box {
	card := ui.ButtonBase(tr(label)).Column().Basis(0).Grow(1).PadX(12).PadY(8).Radius(6).Border(1, hairline).Items(ui.Start).Justify(ui.Center).Focus(focusLook())
	if chosen {
		card.Border(1, primaryInk).Background(primaryInk.WithAlpha(0.05))
	} else {
		card.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.3)))
	}
	return card.Children(func() {
		if icon != nil {
			ui.Icon(*icon).Size(16, 16).Color(mutedInk).MarginBottom(8)
		}
		ui.Text(tr(label)).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink)
		ui.Wrap(about).FontSize(11).LineHeight(15.125).Color(mutedInk).FillWidth().MarginTop(4)
	})
}

// warningLine is a line in the colors of a warning.
func warningLine(text string) {
	ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Start).Radius(6).Border(1, cancelledFill.WithAlpha(0.4)).Background(cancelledFill.WithAlpha(0.1)).Children(func() {
		ui.Icon(lucide.TriangleAlert).Size(14, 14).Shrink(0).Color(warnInk).MarginTop(1)
		ui.Wrap(text).FontSize(12).LineHeight(16).Color(warnInk).Basis(0).Grow(1)
	})
}

// failureLine is what went wrong. It can be selected and copied.
func failureLine(text string, selection *ui.TextSelectionState) {
	ui.TextSelectionArea(selection).FillWidth().PadX(12).PadY(8).Radius(6).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.1)).Children(func() {
		ui.Wrap(said(text)).FontSize(12).LineHeight(16).Color(danger).FillWidth()
	})
}

// steps shows how far a dialog has come, and goes back to a step that was.
func steps(names []string, current int, usable func(int) bool) (chosen int, ok bool) {
	ui.Row().FillWidth().Height(70).Shrink(0).PadX(12).PadY(12).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		for i, name := range names {
			ui.KeyInt(i)
			ui.Column().Basis(0).Grow(1).Items(ui.Center).Draw(func(d *ui.DrawContext) {
				r, y := d.Rect, d.Rect.Y+11
				line := func(from, to float32, done bool) {
					color := hairline
					if done {
						color = ink.WithAlpha(0.7)
					}
					d.Canvas.Fill(gfx.Rect{X: from, Y: y, Width: to - from, Height: 1}, color)
				}
				middle := r.X + r.Width/2
				if i > 0 {
					line(r.X, middle-12, i <= current)
				}
				if i < len(names)-1 {
					line(middle+12, r.X+r.Width, i < current)
				}
			}).Children(func() {
				button := ui.ButtonBase(tr(name)).Column().Gap(4).PadX(8).Radius(6).Items(ui.Center).Focus(focusLook()).Disabled(!usable(i))
				button.Children(func() {
					disc := ui.Row().Size(24, 24).Radius(12).Border(1, hairline).Background(paper).Center()
					text := mutedInk
					switch {
					case i == current:
						disc.Background(primaryInk).Border(1, primaryInk)
						text = ink
					case i < current:
						disc.Border(1, ink)
						text = ink
					}
					disc.Children(func() {
						if i < current {
							ui.Icon(lucide.Check).Size(14, 14).Color(ink)
							return
						}
						number := mutedInk
						if i == current {
							number = onPrimary
						}
						ui.Textf("%d", i+1).FontSize(11).Weight(gfx.WeightSemibold).Color(number)
					})
					ui.Text(tr(name)).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(text)
				})
				if button.Clicked() {
					chosen, ok = i, true
				}
			})
		}
	})
	return chosen, ok
}
