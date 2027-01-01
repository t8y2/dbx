package main

import (
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// lists are the lists behind the buttons of a form, of which one is open at a time.
type lists struct {
	open  string // the name of its button
	query ui.Field
	font  float32
	drag  ui.DragState // of the rules of a sort
}

// declareList has button open and close the list called name.
func (l *lists) declareList(button ui.Box, name string, spec ui.PopoverSpec, body func()) {
	open := l.open == name
	if button.Clicked() {
		l.query.SetText("")
		if open = !open; open {
			l.open = name
		}
	}
	spec.Instant, spec.Radius, spec.Offset = true, 6, 4
	ui.Popover(button, &open, spec, func() {
		ui.Column().FillWidth().Children(body) // closer together than a popover sets its content
	})
	if !open && l.open == name {
		l.open = ""
	}
}

// listItem is a row of a list. It reports that it was chosen, which closes the list.
func (l *lists) listItem(text string, color gfx.Color, chosen bool) bool {
	item := ui.ButtonBase(text).FillWidth().Height(28).Shrink(0).PadX(8).Gap(8).Radius(4).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(accent))
	item.Children(func() {
		ui.Row().Size(14, 14).Shrink(0).Children(func() {
			if chosen {
				ui.Icon(lucide.Check).Size(14, 14).Color(ink)
			}
		})
		ui.Text(text).FontSize(l.font).Color(color).Ellipsis()
	})
	if item.Clicked() {
		l.open = ""
		return true
	}
	return false
}
