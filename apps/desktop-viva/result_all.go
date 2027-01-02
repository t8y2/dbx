package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// resultList is the list of every result of the script, beside their tabs, where one is
// found by its number, name or statement. It follows ResultSetNavigator.vue.
type resultList struct {
	open   bool
	search ui.Field
	picked int // among the found ones, for the arrow keys and Enter
}

// declareAll is the button of the list, which a script with several results has.
func (p *resultPane) declareAll() {
	places, list := p.tabular(), &p.list
	if len(places) < 2 {
		return
	}
	label := trf("All results (%d)", len(places))
	button := ui.ButtonBase(label).Height(24).Shrink(0).PadX(8).Gap(4).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Children(func() {
		ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		ui.Icon(ChevronDown).Size(14, 14).Color(ink)
	})
	if button.Clicked() {
		list.open, list.picked = !list.open, 0
		list.search.SetText("")
	}
	ui.Popover(button, &list.open, ui.PopoverSpec{Width: 384, Align: ui.End, Padding: 4}, func() {
		ui.Column().FillWidth().Gap(4).Children(func() { p.declareResultList(places) })
	})
}

// found are those of places that query is in. A number is that of a result.
func (p *resultPane) found(places []int, query string) []int {
	query = strings.ToLower(strings.TrimSpace(query))
	number, err := strconv.Atoi(query)
	return slices.DeleteFunc(slices.Clone(places), func(i int) bool {
		if err == nil {
			return i+1 != number
		}
		result := p.results[i]
		return !strings.Contains(strings.ToLower(result.title(i)+"\n"+trf("Result %s", strconv.Itoa(i+1))+"\n"+result.SQL), query)
	})
}

func (p *resultPane) declareResultList(places []int) {
	list := &p.list
	found := p.found(places, list.search.Text())
	list.picked = max(min(list.picked, len(found)-1), 0)
	choose := func(index int) {
		p.open(index)
		p.view, list.open = tableData, false
	}
	box := ui.Row().HitWith(ui.ID(), "", gfx.HitOptions{Presentational: true}).FillWidth().Height(34).Shrink(0).PadX(8).Items(ui.Center).
		Radius(6).Border(1, fieldLine).Focused(ui.Look{}.Ring(2, ring.WithAlpha(0.5)))
	box.StateFrom(box).Children(func() {
		ui.TextFieldBase(&list.search, tr("Search number, name or SQL"), tr("Search number, name or SQL")).Basis(0).Grow(1).FontSize(14).AutoFocus().
			OnKey(func(event gfx.KeyEvent) gfx.EventResult {
				if event.Release || len(found) == 0 {
					return gfx.EventResult{}
				}
				switch event.Key {
				case gfx.KeyUp:
					list.picked--
				case gfx.KeyDown:
					list.picked++
				case gfx.KeyEnter:
					choose(found[list.picked])
				default:
					return gfx.EventResult{}
				}
				return gfx.EventResult{Handled: true, Repaint: true}
			})
	})
	ui.Scroll().FillWidth().MaxHeight(288).Children(func() {
		for at, i := range found {
			ui.KeyInt(i)
			result := p.results[i]
			name := trf("Result %s", strconv.Itoa(i+1))
			about := result.sourceName()
			if about == "" {
				about = strings.Join(strings.Fields(result.SQL), " ")
			} else {
				name += " · " + about
			}
			row := ui.ButtonBase(name).FillWidth().Height(44).Shrink(0).PadX(8).Gap(8).Radius(4).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
			if at == list.picked && list.search.Text() != "" {
				row.Background(accent)
			}
			row.Children(func() {
				mark := ui.Icon(lucide.Check).Size(14, 14).Shrink(0).Color(ink)
				if i != p.shown || p.view != tableData {
					mark.Color(gfx.Color{})
				}
				ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
					ui.Text(name).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
					ui.Text(about).FontSize(12).Color(mutedInk).Ellipsis()
				})
			})
			if row.Clicked() {
				choose(i)
			}
		}
		if len(found) == 0 {
			ui.Text(tr("No matching results")).FontSize(12).Color(mutedInk).Pad(16)
		}
	})
}
