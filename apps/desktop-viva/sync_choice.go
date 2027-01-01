package main

import (
	"fmt"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// syncChoice asks what to put into a snapshot, or what to take from one. A snapshot that was
// read tells of each thing in it what it does to what is here.
type syncChoice struct {
	method  syncMethod
	catalog syncCatalog
	fetched *fetchedSnapshot // nil for an upload
	secrets bool             // there is a password for what is encrypted
	groups  []*syncGroup
}

func (c *syncChoice) dropSecrets() {
	for i, group := range c.groups {
		if group.secret {
			c.groups = append(c.groups[:i:i], c.groups[i+1:]...)
			return
		}
	}
}

// effects counts what the ticked lines do.
func (c *syncChoice) effects() (added, replaced, intact int) {
	for _, group := range c.groups {
		for _, line := range group.lines {
			if line.on {
				added, replaced, intact = added+line.added, replaced+line.replaced, intact+line.intact
			}
		}
	}
	return added, replaced, intact
}

func (w *workspace) declareSyncChoice() {
	p := &w.settings.sync
	c := p.choice
	if c == nil {
		return
	}
	title, act := "Select backup content", "Back up selected"
	if c.fetched != nil {
		title, act = "Select restore content", "Restore selected"
	}
	ticked := 0
	for _, group := range c.groups {
		ticked += group.ticked()
	}
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: tr(title), width: 620, height: 560, calm: true, stays: true}.declare(func() {
		ui.Column().FillWidth().Gap(4).Children(func() {
			if c.fetched == nil {
				formNote("Sensitive credentials and plugin data are stored only in encrypted snapshots.")
				return
			}
			if at, err := time.Parse(time.RFC3339, c.catalog.ExportedAt); err == nil {
				ui.Text(trf("Snapshot of %s, made with DBX %s", at.Local().Format(time.DateTime), c.catalog.AppVersion)).FontSize(12).Color(mutedInk)
			}
			added, replaced, intact := c.effects()
			ui.Text(trf("Selected: %d new, %d replaced, %d unchanged", added, replaced, intact)).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
			formNote("Nothing is deleted, and unchecked local content is kept. Before anything is replaced, DBX keeps a copy of the data as it is now.")
		})
		ui.Scroll().Basis(0).Grow(1).FillWidth().MarginTop(10).Radius(6).Border(1, hairline).Children(func() {
			for i, group := range c.groups {
				ui.Key(group.title)
				c.declareGroup(group, i == 0)
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(trIn("settings.syncSelectionCancel", "Cancel"), outlineButton, nil).Clicked()
		confirmed = enabled(textButton(tr(act), primaryButton, nil), ticked > 0).Clicked()
	})
	switch {
	case dismissed || closed || cancel:
		p.choice = nil
	case confirmed && c.fetched == nil:
		ui.After(func() { w.uploadSnapshot(selected(c.groups)) })
	case confirmed:
		ui.After(func() { w.applySnapshot(selected(c.groups)) })
	}
}

func (c *syncChoice) declareGroup(group *syncGroup, first bool) {
	locked := group.secret && !c.secrets
	head := ui.Row().FillWidth().Height(36).PadX(10).Gap(8).Items(ui.Center).Background(barFill)
	if !first {
		head.DrawOver(drawUpperEdge)
	}
	head.Children(func() {
		on := group.ticked()
		if tickMark(tr(group.title), on, len(group.lines), !locked) {
			group.tick(on < len(group.lines))
		}
		icon := lucide.ChevronRight
		if group.open {
			icon = lucide.ChevronDown
		}
		ui.DisclosureBase(&group.open, tr(group.title)).Basis(0).Grow(1).FillHeight().Gap(6).Items(ui.Center).Justify(ui.Start).Radius(4).Focus(focusLook()).Children(func() {
			ui.Icon(icon).Size(14, 14).Color(mutedInk)
			ui.Text(tr(group.title)).FontSize(13).Weight(gfx.WeightMedium).Color(ink)
			ui.Text(fmt.Sprintf("%d/%d", on, len(group.lines))).FontSize(12).Color(mutedInk)
			ui.Spacer()
			if c.fetched != nil && !locked {
				sum := syncLine{}
				for _, line := range group.lines {
					sum.added, sum.replaced, sum.intact = sum.added+line.added, sum.replaced+line.replaced, sum.intact+line.intact
				}
				sum.declareEffect()
			}
		})
	})
	if locked {
		ui.Column().FillWidth().PadX(34).PadY(8).Children(func() {
			formNote("Enter the data sync password before selecting encrypted sensitive information.")
		})
		return
	}
	if !group.open {
		return
	}
	for i, line := range group.lines {
		ui.KeyInt(i)
		ui.Column().FillWidth().PadSides(6, 10, 6, 34).Gap(4).Children(func() {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Checkbox(&line.on, line.label).FontSize(12).Weight(gfx.WeightRegular).Gap(8).Basis(0).Grow(1).MinWidth(0)
				if c.fetched != nil {
					line.declareEffect()
				}
			})
			if isSetting := strings.HasSuffix(line.list, "Settings"); isSetting && len(line.changed) > 0 {
				ui.Wrap(strings.Join(line.changed, ", ")).FontSize(11).LineHeight(16).Mono().Color(mutedInk).FillWidth()
			}
		})
	}
}

// declareEffect tells what taking the line does. One thing needs no number.
func (l *syncLine) declareEffect() {
	single := l.added+l.replaced+l.intact == 1
	tag := func(count int, one, many string, tint gfx.Color) {
		if count == 0 {
			return
		}
		text := tr(one)
		if !single {
			text = trf(many, count)
		}
		ui.Text(text).FontSize(11).Color(tint)
	}
	ui.Row().Gap(10).Shrink(0).Children(func() {
		tag(l.added, "New", "%d new", success)
		tag(l.replaced, "Replaced", "%d replaced", warning)
		tag(l.intact, "Unchanged", "%d unchanged", mutedInk)
	})
}
