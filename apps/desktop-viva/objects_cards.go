package main

import (
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The least width of a card and the gap around it, in the two views of cards.
const (
	cardWidth, cardGap       = 160, 12
	compactWidth, compactGap = 180, 4
)

// browserCard is what a card shows of a row.
type browserCard struct {
	icon          nodeIcon
	name          string
	details       func() // the line below the name
	time, comment string
}

// cardGrid shows cards in lines of equal ones, as many as fit.
type cardGrid struct {
	list  ui.ListState
	width float32
	// timed and noted keep the room of a line on every card when some have one.
	timed, noted bool
}

// declare shows n cards. declareCard gets the box of a card to fill and to act on.
func (g *cardGrid) declare(n int, declareCard func(i int, box ui.Box)) {
	least, gap, pad := float32(cardWidth), float32(cardGap), float32(8)
	height := float32(112 + 6)
	if g.timed {
		height += 19
	}
	if g.noted {
		height += 19
	}
	if prefs.ObjectView == compactView {
		least, gap, height = compactWidth, compactGap, 28
	}
	g.list.Passive = true
	area := ui.Column().FillWidth().Basis(0).Grow(1).Pad(pad)
	area.Draw(func(d *ui.DrawContext) {
		if width := d.Rect.Width - 2*pad; width != g.width {
			g.width = width
			d.Canvas.RequestFrame()
		}
	})
	across := max(int((g.width+gap)/(least+gap)), 1)
	area.Children(func() {
		ui.List(&g.list, (n+across-1)/across, func(line ui.ListRow) {
			line.Element.FillWidth().Height(height + gap).Gap(gap).Children(func() {
				for i := line.Index * across; i < (line.Index+1)*across; i++ {
					if i >= n {
						ui.Slot().Basis(0).Grow(1)
						continue
					}
					ui.KeyInt(i)
					declareCard(i, ui.ButtonBase(tr("Card")).Basis(0).Grow(1).MinWidth(0).Height(height))
				}
			})
		}).Fill()
	})
}

// fill draws a card into its box.
func (g *cardGrid) fill(box ui.Box, card browserCard, chosen bool) {
	back, line := cardFill, hairline
	if chosen {
		back, line = accent, primaryInk
	}
	edge := ui.Look{}.Border(primaryInk.WithAlpha(0.4))
	box.Label(card.name).Border(1, line).Background(back).Focus(ui.Look{}.Border(primaryInk))
	if prefs.ObjectView == compactView {
		box.Radius(4).PadX(6).Gap(4).Items(ui.Center).Justify(ui.Start).Hover(edge.Background(accent.WithAlpha(accent.Alpha * 0.4).Over(cardFill))).Children(func() {
			ui.Icon(*card.icon.icon).Size(14, 14).Shrink(0).Color(card.icon.color)
			ui.Text(card.name).FontSize(11).Weight(gfx.WeightMedium).Color(ink).Ellipsis().EllipsisTooltip(true)
		})
		return
	}
	write := func(text string, color gfx.Color) {
		ui.Text(text).FontSize(10).LineHeight(15).Color(color).Ellipsis().FillWidth().TextCenter()
	}
	box.Column().Radius(10).Pad(12).Gap(4).Items(ui.Center).Justify(ui.Start).Hover(edge.Shadow(ui.ShadowSM)).Children(func() {
		ui.Row().Size(44, 44).Shrink(0).Radius(22).Center().Background(card.icon.color.WithAlpha(0.1)).Children(func() {
			ui.Icon(*card.icon.icon).Size(24, 24).Color(card.icon.color)
		})
		ui.Text(card.name).FontSize(14).LineHeight(18).Weight(gfx.WeightMedium).Color(ink).Ellipsis().EllipsisTooltip(true).FillWidth().TextCenter()
		ui.Row().Height(19).Gap(6).Items(ui.Center).Children(card.details)
		if g.timed {
			write(card.time, mutedInk.WithAlpha(0.7))
		}
		if g.noted {
			write(card.comment, mutedInk.WithAlpha(0.6))
		}
	})
}

func cardBadge(text string, color, back gfx.Color) {
	ui.Row().Height(20).PadX(6).Radius(10).Background(back).Items(ui.Center).Children(func() {
		ui.Text(text).FontSize(10).Weight(gfx.WeightMedium).Color(color)
	})
}

func (p *objectsPage) declareCards() {
	p.cards.timed, p.cards.noted = false, false
	for _, row := range p.rows {
		p.cards.timed = p.cards.timed || row.UpdatedAt != "" || row.CreatedAt != ""
		p.cards.noted = p.cards.noted || row.Comment != ""
	}
	p.cards.declare(len(p.shown), func(i int, box ui.Box) {
		row := p.shown[i]
		details := func() {
			ui.Text(row.text(objectTypeColumn)).FontSize(12).Color(mutedInk)
			if row.rows != nil && *row.rows > 0 {
				cardBadge(formatCount(row.rows), primaryInk, primaryInk.WithAlpha(0.1))
			}
			if row.bytes != nil && *row.bytes > 0 {
				cardBadge(formatSize(row.bytes), mutedInk, muted)
			}
		}
		time := row.UpdatedAt
		if time == "" {
			time = row.CreatedAt
		}
		chosen := p.selected == row.id || p.batch[row.id] || p.menu == row.id
		p.cards.fill(box, browserCard{icon: objectIcon(row), name: row.label, details: details, time: shortTime(time), comment: row.Comment}, chosen)
		p.declareMenu(box, row)
		if box.Clicked() {
			p.clicked(row, box.ClickModifiers(), box.DoubleClicked())
		}
	})
}

func (p *databasesPage) declareCards() {
	p.cards.noted = false
	for i := range p.rows {
		p.cards.noted = p.cards.noted || p.rows[i].Comment != ""
	}
	p.cards.declare(len(p.shown), func(i int, box ui.Box) {
		database := &p.shown[i]
		details := formatSize(database.Bytes)
		if created := shortTime(database.CreatedAt); created != "" {
			if details != "" {
				details += " · "
			}
			details += created
		}
		p.cards.fill(box, browserCard{icon: nodeIcon{&lucide.Database, databaseInk}, name: database.Name, details: func() { ui.Text(details).FontSize(10).Color(mutedInk) }, comment: database.Comment}, false)
		p.declareMenu(box, database.Name)
		if box.DoubleClicked() {
			name := database.Name
			ui.After(func() { p.open(name) })
		}
	})
}
