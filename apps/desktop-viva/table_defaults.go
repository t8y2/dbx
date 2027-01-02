package main

import (
	"maps"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The buttons beside ORDER BY: the SQL of the rows, and the conditions a table opens with.
// They follow DataGrid.vue and tableDataQueryDefaults.ts.

// useDefaults takes up the conditions saved for the table. A column of theirs may be gone
// since, so a first read that fails with them is tried again without.
func (t *tablePage) useDefaults() {
	saved, ok := t.tab.workspace.panes.layout.TableDefaults[rowKeyOf(t.object)]
	if ok {
		t.where.set(saved.Where)
		t.order.set(saved.OrderBy)
		t.trying = true
	}
}

// dropDefaults forgets the saved conditions that did not work and reads without them.
func (t *tablePage) dropDefaults() {
	t.trying = false
	t.keepDefaults(tableQuery{})
	t.where.set("")
	t.order.set("")
	t.open()
}

// keepDefaults saves the conditions the table opens with, or none.
func (t *tablePage) keepDefaults(query tableQuery) {
	t.tab.workspace.keepLayout(func(l *layout) {
		all := maps.Clone(l.TableDefaults) // the one before may be on its way to the file
		if all == nil {
			all = map[string]tableQuery{}
		}
		if all[rowKeyOf(t.object)] = query; query == (tableQuery{}) {
			delete(all, rowKeyOf(t.object))
		}
		l.TableDefaults = all
	})
}

// canKeepDefaults reports whether the rows on screen were read with conditions that can be
// saved: ones that worked, and that were not typed over since.
func (t *tablePage) canKeepDefaults() bool {
	pane := &t.tab.results
	current := pane.current()
	return !pane.loading && pane.err == "" && current != nil && current.Error == "" &&
		t.query != (tableQuery{}) && t.query == (tableQuery{t.where.text(), t.order.text()})
}

func (t *tablePage) declareQueryButtons() {
	pane := &t.tab.results
	current := pane.current()
	button := func(label string, icon gfx.Icon, tint gfx.Color) ui.Box {
		return ui.ButtonBase(tr(label)).Size(20, 20).Shrink(0).Radius(6).Center().Tooltip(tr(label)).Hover(ui.Look{}.Background(accent)).
			Children(func() { ui.Icon(icon).Size(12, 12).Color(tint) })
	}
	ui.Row().FillHeight().Shrink(0).PadX(4).Items(ui.Center).Children(func() {
		ready := !pane.loading && pane.err == "" && current != nil && current.Error == ""
		page := ui.CurrentPage()
		if button("Copy SQL", lucide.Copy, faint(ink, ready)).Disabled(!ready).Clicked() {
			_ = page.WriteClipboardText(current.ExecutedSQL)
			pane.say(tr("Copied"))
		}
		_, saved := t.tab.workspace.panes.layout.TableDefaults[rowKeyOf(t.object)]
		icon, tint := lucide.Bookmark, ink
		if saved {
			tint = primaryInk
			icon.Layers = []gfx.IconLayer{{Fill: tint, Commands: icon.Commands}}
		}
		trigger := button("Table filter and sort defaults", icon, tint)
		if trigger.Clicked() {
			t.bookmarking = !t.bookmarking
		}
		ui.Menu(trigger, &t.bookmarking, func(menu *ui.MenuItems) {
			smallMenu(menu)
			menu.Align(ui.End)
			if menu.Item(tr("Save current filters and sort")).Disabled(!t.canKeepDefaults()).Clicked() {
				t.keepDefaults(t.query)
			}
			if menu.Item(tr("Clear saved defaults")).Disabled(!saved).Clicked() {
				t.keepDefaults(tableQuery{})
			}
		})
	})
}
