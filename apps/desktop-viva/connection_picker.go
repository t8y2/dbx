package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// kindPicker chooses the type of a new connection.
type kindPicker struct {
	list     bool // rows instead of tiles
	search   string
	category kindCategory
	plugins  []*pluginProvider
}

func (p *kindPicker) begin() { p.search, p.category = "", relational }

// show opens the picker on the category of a kind.
func (p *kindPicker) show(kind *connectionKind) { p.search, p.category = "", kind.category }

// kinds are those of a category that the search finds. Some are one entry, whose form has
// the modes.
func (p *kindPicker) kinds(category kindCategory) []*connectionKind {
	query := strings.ToLower(strings.TrimSpace(p.search))
	if query == "" && category != p.category {
		return nil
	}
	var found []*connectionKind
	if category == pluginKinds {
		for _, provider := range p.plugins {
			if strings.Contains(strings.ToLower(provider.label+" "+provider.profile+" "+provider.of.DatabaseType+" "+string(category)), query) {
				found = append(found, &provider.connectionKind)
			}
		}
	}
	for i := range connectionKinds {
		kind := &connectionKinds[i]
		text := strings.ToLower(kind.label + " " + kind.profile + " " + kind.databaseType + " " + string(category))
		if kind.category == category && kind.entry() == kind && strings.Contains(text, query) {
			found = append(found, kind)
		}
	}
	return found
}

// first is the first kind that shows, or nil when the search finds none.
func (p *kindPicker) first() *connectionKind {
	for _, category := range kindCategories {
		if kinds := p.kinds(category); len(kinds) > 0 {
			return kinds[0]
		}
	}
	return nil
}

func (p *kindPicker) offers(kind *connectionKind) bool {
	kind = kind.entry()
	return slices.ContainsFunc(p.kinds(kind.category), func(k *connectionKind) bool { return k.profile == kind.profile })
}

func (w *workspace) declarePicker() (dismissed, closed bool) {
	d := &w.dialog
	p := &d.picker
	p.plugins = w.plugins.providers
	return dialog{title: tr("New Connection"), width: 880, height: 720}.declare(func() {
		ui.Row().FillWidth().Height(36).Shrink(0).Gap(8).Items(ui.Center).MarginSides(0, 0, 0, 2).Children(func() {
			ui.Row().Height(36).PadX(3).Items(ui.Center).Radius(8).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
				if viewButton("Icon view", lucide.Grid3x3, !p.list).Clicked() {
					p.list = false
				}
				if viewButton("List view", lucide.List, p.list).Clicked() {
					p.list = true
				}
			})
			search := ui.TextField(&p.search, tr("Search database types"), tr("Search database types")).Icon(lucide.Search).Width(256).Height(36).AutoFocus()
			if first := p.first(); search.Submitted() && first != nil {
				ui.After(func() {
					if !p.offers(d.kind) || strings.TrimSpace(p.search) != "" {
						d.choose(first)
					}
					d.picking = false
				})
			}
		})
		ui.Row().FillWidth().Basis(0).Grow(1).MarginTop(18).Children(func() {
			ui.Column().Width(158).FillHeight().Shrink(0).Gap(4).PadSides(2, 14, 0, 2).Children(func() { p.declareCategories() })
			ui.Slot().Width(1).FillHeight().Shrink(0).Background(hairline)
			ui.Key("kinds of " + string(p.category))
			ui.Scroll().Basis(0).Grow(1).FillHeight().MarginLeft(16).Children(func() {
				ui.Column().FillWidth().PadSides(2, 10, 2, 2).Gap(20).Children(func() { w.declareKinds() })
			})
		})
	}, func() {
		w.kindMark(d.kind, 16)
		ui.Text(trf("Selected: %s", d.kind.label)).FontSize(14).Color(mutedInk)
		ui.Spacer()
		next := ui.ButtonBase(tr("Next")).Height(32).PadX(10).Gap(8).Items(ui.Center).Radius(6).Background(primaryInk).Focus(focusLook()).Children(func() {
			ui.Text(tr("Next")).FontSize(14).Weight(gfx.WeightMedium).Color(onPrimary)
			ui.Icon(lucide.ChevronRight).Size(16, 16).Color(onPrimary)
		})
		if enabled(next, p.offers(d.kind)).Clicked() {
			d.picking = false
		}
	})
}

func viewButton(name string, icon gfx.Icon, pressed bool) ui.Box {
	tint := ink
	button := ui.ButtonBase(tr(name)).Size(28, 28).Radius(6).Tooltip(tr(name)).Focus(focusLook())
	if pressed {
		tint = onPrimary
		button.Background(primaryInk)
	} else {
		button.Hover(ui.Look{}.Background(muted))
	}
	return button.Children(func() { ui.Icon(icon).Size(14, 14).Color(tint) })
}

func (p *kindPicker) declareCategories() {
	searching := strings.TrimSpace(p.search) != ""
	for _, category := range kindCategories {
		if category == pluginKinds && len(p.plugins) == 0 {
			continue
		}
		tint := mutedInk
		button := ui.ButtonBase(tr(string(category))).FillWidth().Height(36).PadLeft(12).Items(ui.Center).Justify(ui.Start).Radius(4).Focus(focusLook())
		weight := float32(gfx.WeightRegular)
		if !searching && p.category == category {
			tint, weight = primaryInk, gfx.WeightMedium
			button.Background(primaryInk.WithAlpha(0.1))
		} else {
			button.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.7)))
		}
		button.Children(func() { ui.Text(tr(string(category))).FontSize(14).Weight(weight).Color(tint) })
		if button.Clicked() {
			p.category, p.search = category, ""
		}
	}
}

func (w *workspace) declareKinds() {
	p, none := &w.dialog.picker, true
	searching := strings.TrimSpace(p.search) != ""
	if searching {
		ui.Text(tr("Search results")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
	}
	for _, category := range kindCategories {
		kinds := p.kinds(category)
		if len(kinds) == 0 {
			continue
		}
		none = false
		ui.Column().FillWidth().Gap(8).Children(func() {
			if searching {
				ui.Text(tr(string(category))).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			}
			if p.list {
				for _, kind := range kinds {
					w.declareKind(kind, searching)
				}
				return
			}
			ui.Grid(120).FillWidth().Gap(8).Children(func() {
				for _, kind := range kinds {
					w.declareKind(kind, false)
				}
			})
		})
	}
	if none {
		ui.Row().FillWidth().Height(118).Items(ui.Center).Justify(ui.Center).Radius(12).Children(func() {
			ui.Text(tr("No matching databases")).FontSize(14).Color(mutedInk)
		}).Draw(func(d *ui.DrawContext) { d.DashedBorder(d.Rect, 12, 1, hairline) })
	}
}

func (w *workspace) declareKind(kind *connectionKind, categorized bool) {
	ui.Key(kind.profile)
	d := &w.dialog
	chosen := d.kind.entry().profile == kind.profile
	card := ui.ButtonBase(kind.label).Radius(4).Background(raised).Border(1, hairline).
		Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)).Border(primaryInk.WithAlpha(0.4))).Focus(focusLook())
	if chosen {
		card.Background(primaryInk.WithAlpha(0.1)).Border(1, primaryInk)
	}
	if d.picker.list {
		card.FillWidth().Height(38).PadX(12).Gap(12).Items(ui.Center).Justify(ui.Start).Children(func() {
			w.kindMark(kind, 20)
			ui.Text(kind.label).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Basis(0).Grow(1)
			if categorized {
				ui.Text(tr(string(kind.category))).FontSize(12).Color(mutedInk)
			}
		})
	} else {
		card.Height(106).Column().Gap(8).PadX(8).Items(ui.Center).Justify(ui.Center).Children(func() {
			ui.Stack().Size(40, 40).Shrink(0).Radius(12).Background(muted.WithAlpha(muted.Alpha * 0.6)).Items(ui.Center).Justify(ui.Center).
				Children(func() { w.kindMark(kind, 24) })
			ui.Row().FillWidth().Height(32).Items(ui.Center).Justify(ui.Center).Children(func() {
				ui.Paragraph(kind.label, 2).FontSize(14).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).TextCenter()
			})
		})
	}
	if card.Clicked() {
		again := card.DoubleClicked()
		d.choose(kind)
		if again {
			d.picking = false
		}
	}
}
