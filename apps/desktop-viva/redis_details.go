package main

import (
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// redisDetails are the keys that stay open beside the one that is chosen in the list.
type redisDetails struct {
	tabs     []redisDetail
	active   string // the key of a tab, or "" for the chosen key
	followed string // the choice in the list that was followed last
}

type redisDetail struct {
	Raw     string `json:"key_raw"`
	Display string `json:"key_display"`
}

func (d *redisDetails) has(raw string) bool {
	return slices.ContainsFunc(d.tabs, func(tab redisDetail) bool { return tab.Raw == raw })
}

// follow returns the key to show. A key that is chosen in the list goes before the tab
// that shows; what has a tab shows there.
func (d *redisDetails) follow(selected string) string {
	if selected != d.followed {
		if d.followed = selected; selected != "" {
			if d.active = ""; d.has(selected) {
				d.active = selected
			}
		}
	}
	if d.active != "" {
		return d.active
	}
	return selected
}

func (d *redisDetails) open(raw, display string) {
	if !d.has(raw) {
		d.tabs = append(d.tabs, redisDetail{raw, display})
	}
	d.active = raw
}

// close closes tabs. When the one that shows is among them the last of the others does.
func (d *redisDetails) close(gone func(tab redisDetail) bool) {
	d.tabs = slices.DeleteFunc(slices.Clone(d.tabs), gone)
	if d.active == "" || d.has(d.active) {
		return
	}
	d.active = ""
	if n := len(d.tabs); n > 0 {
		d.active = d.tabs[n-1].Raw
	}
}

func (d *redisDetails) rename(from, to string) {
	if !d.has(from) {
		return
	}
	d.tabs = slices.DeleteFunc(slices.Clone(d.tabs), func(tab redisDetail) bool { return tab.Raw == to })
	for i := range d.tabs {
		if d.tabs[i].Raw == from {
			d.tabs[i] = redisDetail{to, displayName(nameOfRaw(to))}
		}
	}
	if d.active == from {
		d.active = to
	}
}

// showKey shows a key in its tab, or as the one that is chosen.
func (p *redisPage) showKey(raw string) {
	if d := &p.details; d.has(raw) {
		d.active, d.followed = raw, p.keys.selected
		return
	}
	p.keys.selected = raw
	p.details.active, p.details.followed = "", raw
}

func (p *redisPage) openDetail(key *redisKey) {
	p.details.open(key.Raw, key.Display)
	p.details.followed = p.keys.selected
	p.showSide(detailSide)
}

func (p *redisPage) declareDetailTabs() {
	d := &p.details
	if len(d.tabs) == 0 {
		return
	}
	look := func(box ui.Box, on bool) {
		if on {
			box.Background(accent)
		}
	}
	ui.Flow().FillWidth().Shrink(0).PadX(8).PadY(4).PadBottom(5).Gap(4).Items(ui.Center).DrawOver(drawLowerEdge).Label(tr("Key detail")).Children(func() {
		preview := ui.ButtonBase(tr("Preview")).Height(28).PadX(12).Center().Radius(6).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
		look(preview, d.active == "")
		preview.Children(func() { ui.Text(tr("Preview")).FontSize(12).Weight(gfx.WeightMedium).Color(ink) })
		if preview.Clicked() {
			d.active = ""
			ui.Canvas().RequestFrame()
		}
		for _, tab := range d.tabs {
			ui.Key(tab.Raw)
			box := ui.Row().Height(28).Items(ui.Center).Radius(6).Border(1, hairline)
			look(box, d.active == tab.Raw)
			box.Children(func() {
				name := onOneLine(tab.Display)
				choose := ui.ButtonBase(name).Height(26).MaxWidth(192).PadX(8).Center().Radius(6).Tooltip(name).Focus(focusLook())
				choose.Children(func() { ui.Text(name).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis() })
				if choose.Clicked() {
					d.active = tab.Raw
					ui.Canvas().RequestFrame()
				}
				if toolIcon(trf("Close %s tab", name), lucide.X, ink).Clicked() {
					ui.After(func() { d.close(func(other redisDetail) bool { return other.Raw == tab.Raw }) })
				}
			})
		}
	})
}
