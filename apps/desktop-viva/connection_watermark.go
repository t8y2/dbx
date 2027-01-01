package main

import (
	"encoding/json"
	"regexp"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
)

// watermark is what is written over the results of a connection, so that nobody takes
// production for something else. Without one it is on production databases.
type watermark struct {
	Mode  string `json:"mode"` // auto, custom or off
	Text  string `json:"text,omitempty"`
	Size  int    `json:"font_size,omitempty"`
	Color string `json:"color,omitempty"`
}

const (
	autoMark   = "auto"
	customMark = "custom"
	offMark    = "off"

	usualMarkColor             = "#6366f1"
	usualMarkSize              = 36
	leastMarkSize              = 12
	mostMarkSize               = 72
	longestMark                = 48
	tallMark, wideMark         = 440, 280 // less height has fewer of them
	markStrength       float32 = 0.16
)

var markColor = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

// shownMark is a watermark as it is drawn. Size is 0 for one that follows the room.
type shownMark struct {
	text string
	size float32
	tint gfx.Color
}

func (m *watermark) shown(connection string, production bool) *shownMark {
	switch {
	case m != nil && m.Mode == offMark, (m == nil || m.Mode != customMark) && !production:
		return nil
	case m == nil || m.Mode != customMark:
		word := "PROD"
		if strings.HasPrefix(language.Code(), "zh") { // as in the web client
			word = tr("Production environment")
		}
		return &shownMark{text: word, tint: markInk}
	}
	text := []rune(firstText(strings.TrimSpace(m.Text), strings.TrimSpace(connection)))
	if text = text[:min(len(text), longestMark)]; len(text) == 0 {
		return nil
	}
	size := m.Size
	if size == 0 {
		size = usualMarkSize
	}
	color := m.Color
	if !markColor.MatchString(color) {
		color = usualMarkColor
	}
	tint, _ := parseColor(color)
	return &shownMark{string(text), float32(min(max(size, leastMarkSize), mostMarkSize)), tint.WithAlpha(markStrength)}
}

var markInk gfx.Color

var _ = themed(func(pick shades) {
	markInk = pick(gfx.RGB(193, 0, 7).WithAlpha(0.12), gfx.RGB(255, 201, 201).WithAlpha(0.1))
})

// watermark is what is over the results of a database of the connection.
func (c *connection) watermark(database string) *shownMark {
	var stored *watermark
	_ = json.Unmarshal([]byte(c.Watermark), &stored) // most have none
	production, _ := c.production(database)
	return stored.shown(c.Name, production)
}

// declare draws the mark over what was declared before it in a stack. It takes no clicks.
func (m *shownMark) declare() {
	if m == nil {
		return
	}
	ui.Slot().Fill().Draw(func(d *ui.DrawContext) {
		r := d.Rect
		columns, rows, size := 2, 2, min(max(min(r.Height*0.06, r.Width*0.05), 32), 60)
		switch {
		case r.Height <= wideMark:
			columns, rows, size = 1, 1, min(max(r.Height*0.12, 20), 32)
		case r.Height <= tallMark:
			rows, size = 1, min(max(r.Height*0.1, 24), 44)
		}
		if r.Width < 700 {
			columns = 1
		}
		if m.size > 0 {
			size = min(m.size, r.Height*0.45)
		}
		style := gfx.TextStyle{Size: size, Weight: gfx.WeightBold, Mono: true, Color: m.tint}
		cell := gfx.Rect{Width: r.Width / float32(columns), Height: r.Height / float32(rows)}
		for i := range columns * rows {
			at := gfx.Rect{X: r.X + float32(i%columns)*cell.Width, Y: r.Y + float32(i/columns)*cell.Height, Width: cell.Width, Height: cell.Height}
			d.Canvas.LabelAligned(m.text, at, style, gfx.AlignCenter)
		}
	})
}

func (d *connectionDialog) declareWatermark() {
	config, grid := &d.config, advancedGrid
	mark := watermark{Mode: autoMark}
	if config.Watermark != nil {
		mark = *config.Watermark
	}
	before := mark
	grid.tall(trIn("connection.watermarkMode", "Mode"), func() {
		chosen, box := choose("Mode", mark.Mode, options{
			{autoMark, trIn("connection.watermarkAuto", "Automatic")}, {customMark, trIn("connection.watermarkCustom", "Custom")}, {offMark, trIn("connection.watermarkOff", "Off")},
		})
		box.FillWidth()
		if mark.Mode = chosen; chosen == autoMark {
			hint("Automatic shows the default watermark for production databases.")
		}
	})
	if mark.Mode == customMark {
		grid.row(trIn("connection.watermarkText", "Text"), func() {
			lineField(&mark.Text, "Text", firstText(strings.TrimSpace(config.Name), tr("Name")))
		})
		grid.row(trIn("connection.watermarkFontSize", "Font size"), func() {
			if mark.Size == 0 {
				mark.Size = usualMarkSize
			}
			ui.Row().FillWidth().Children(func() { d.number("watermark size", "Font size", &mark.Size).Width(96) })
		})
		grid.row(tr("Color"), func() { declareColors(&mark.Color, d.markCustom) })
		if shown := mark.shown(config.Name, false); shown != nil {
			grid.tall(trIn("connection.watermarkPreview", "Preview"), func() {
				ui.Stack().FillWidth().Height(176).Radius(6).Border(1, hairline).Background(paper).Clip().Children(shown.declare)
			})
		}
	}
	if mark != before {
		if config.Watermark = &mark; mark == (watermark{Mode: autoMark}) {
			config.Watermark = nil
		}
	}
}
