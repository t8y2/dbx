package main

import (
	"encoding/json"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// The colors of the bars around the grid.
var (
	barFill                 gfx.Color // bg-muted/20
	skyInk                  gfx.Color
	pendingFill, pendingInk gfx.Color
)

var _ = themed(func(pick shades) {
	barFill = muted.WithAlpha(muted.Alpha * 0.2).Over(paper)
	skyInk = gfx.RGB(0, 132, 209)
	pendingFill, pendingInk = pick(gfx.RGB(255, 210, 48), gfx.RGB(255, 185, 0)), gfx.RGB(70, 25, 1)
})

// resultButton is a button of the bars: an icon and a word, 20 high, without a frame.
func resultButton(label string, icon gfx.Icon, ink gfx.Color) ui.Box {
	hover := accent
	switch ink {
	case danger:
		hover = danger.WithAlpha(0.1)
	case skyInk:
		hover = skyInk.WithAlpha(0.1)
	}
	return ui.ButtonBase(tr(label)).Height(20).Shrink(0).PadX(6).Gap(4).Radius(6).Items(ui.Center).
		Hover(ui.Look{}.Background(hover)).Children(func() {
		ui.Icon(icon).Size(12, 12).Color(ink)
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
	})
}

// outlined frames a button that stands on its own, and makes it 28 high.
func outlined(button ui.Box) ui.Box {
	return button.Height(28).PadX(8).Border(1, hairline).Background(raised)
}

// iconButton is a button of the bars with an icon alone.
func iconButton(label string, icon gfx.Icon) ui.Box {
	return ui.ButtonBase(tr(label)).Size(20, 20).Shrink(0).Radius(6).Items(ui.Center).Justify(ui.Center).
		Hover(ui.Look{}.Background(accent)).Tooltip(tr(label)).Children(func() {
		ui.Icon(icon).Size(12, 12).Color(ink)
	})
}

// smallMenu gives a menu the size of the bars' text.
func smallMenu(menu *ui.MenuItems) {
	menu.FontSize(12)
	menu.RowHeight(24)
}

// rule is a hairline across what it is in.
func rule() { ui.Row().FillWidth().Height(1).Shrink(0).Background(hairline) }

// quoteJSON is text as a JSON string.
func quoteJSON(text string) string {
	var quoted strings.Builder
	encoder := json.NewEncoder(&quoted)
	encoder.SetEscapeHTML(false) // it is read by people
	_ = encoder.Encode(text)
	return strings.TrimSpace(quoted.String())
}
