package main

import (
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// keysMode and the others are what the page of etcd shows.
const (
	keysMode   = ""
	findMode   = "search"
	watchMode  = "watch"
	leasesMode = "lease"
	upkeepMode = "maintenance"
)

// shownMode is the chosen mode, or the keys when the user may not see it.
func (p *keysPage) shownMode() string {
	if !p.server().marks || (p.mode == leasesMode || p.mode == upkeepMode) && !p.managesLeases() {
		return keysMode
	}
	return p.mode
}

func (p *keysPage) managesLeases() bool { return p.server().leases && p.isAdmin() }

// declareBar is above everything of etcd: what to show, and what to do with the keys.
func (p *keysPage) declareBar() {
	mode := p.shownMode()
	ui.Flow().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(6).DrawOver(drawLowerEdge).Children(func() {
		choice := func(to, label string, icon gfx.Icon) {
			if keysModeButton(label, icon, mode == to).Clicked() && mode != to {
				ui.After(func() { p.turnTo(to) })
			}
		}
		choice(keysMode, "Key", lucide.KeyRound)
		choice(findMode, "Global search", lucide.Search)
		if p.managesLeases() {
			choice(upkeepMode, "Maintenance", lucide.Wrench)
		}
		if p.server().watches {
			choice(watchMode, "Watch", lucide.Activity)
		}
		if p.managesLeases() {
			choice(leasesMode, "Lease", lucide.Timer)
		}
		ui.Spacer()
		if p.readOnly() {
			ui.Row().Height(28).Items(ui.Center).Children(func() { pill(tr("Read-only"), mutedInk) })
		}
		p.declareExport("Export", &p.exporting, true, func(menu *ui.MenuItems) {
			for i, label := range []string{"Export all (JSON, importable)", "Export all (CSV)", "Export all (Markdown)"} {
				if menu.Item(tr(label)).Clicked() {
					ui.After(func() { p.saveAll(keyFileFormats[i]) })
				}
			}
			if len(p.picked) == 0 {
				return
			}
			menu.Separator()
			for i, label := range []string{"Export selection (JSON)", "Export selection (CSV)", "Export selection (Markdown)"} {
				if menu.Item(tr(label)).Clicked() {
					ui.After(func() { p.savePicked(keyFileFormats[i]) })
				}
			}
		})
		if mode == keysMode && enabled(compactButton("Batch delete", &lucide.Trash2), p.canDeletePicked()).Clicked() {
			ui.After(p.askDeletePicked)
		}
		if enabled(compactButton("Import", &lucide.Upload), !p.readOnly()).Clicked() {
			ui.After(p.importKeys)
		}
		if enabled(compactButton("Sync", &lucide.ArrowRightLeft), len(p.etcdTargets(true)) > 0).Clicked() {
			ui.After(p.syncKeys)
		}
	})
}

func (p *keysPage) turnTo(mode string) {
	p.mode = mode
	switch mode {
	case findMode:
		p.finder.seeking = true
	case leasesMode:
		p.readLeases()
	case upkeepMode:
		p.readUpkeep()
	}
}

// declareExport is a button with a list of files.
func (p *keysPage) declareExport(label string, open *bool, on bool, items func(menu *ui.MenuItems)) {
	button := enabled(compactButton(label, &lucide.Download), on && !p.writing)
	if button.Clicked() {
		*open = !*open
	}
	ui.Menu(button, open, func(menu *ui.MenuItems) {
		smallMenu(menu)
		items(menu)
	})
}

// keysModeButton is one of the buttons that choose what a page shows.
func keysModeButton(label string, icon gfx.Icon, chosen bool) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(28).Shrink(0).PadX(10).Gap(6).Items(ui.Center).Radius(6).Focus(focusLook())
	if chosen {
		button.Background(accent)
	} else {
		button.Hover(ui.Look{}.Background(muted))
	}
	return button.Children(func() {
		ui.Icon(icon).Size(14, 14).Color(ink)
		ui.Text(tr(label)).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
	})
}

// keysButton is a small button without a border.
func keysButton(label string, icon *gfx.Icon) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(28).Shrink(0).PadX(8).Gap(6).Items(ui.Center).Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	return button.Children(func() {
		if icon != nil {
			ui.Icon(*icon).Size(14, 14).Color(ink)
		}
		ui.Text(tr(label)).FontSize(12).Color(ink)
	})
}

// pill is a short fact in a rounded frame. The text is translated already.
func pill(text string, color gfx.Color) {
	// One with a long address is cut where its card ends.
	ui.Row().Height(20).MinWidth(0).MaxWidthPercent(100).PadX(8).Items(ui.Center).Radius(10).Border(1, hairline).Children(func() {
		ui.Text(text).FontSize(11).Color(color).MinWidth(0).Ellipsis()
	})
}
