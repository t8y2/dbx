package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// What a collection is opened with: the filter, the sort and the page size its user saved.

// defaultsScope is where they are among the conditions, which are stored by collection.
func (p *documentsPage) defaultsScope() string {
	return strings.Join([]string{"mongo defaults", p.object.ConnectionID, p.object.Database, p.object.Name}, "\x01")
}

func (p *documentsPage) hasDefaults() bool {
	return len(p.workspace.conditions.entries[p.defaultsScope()]) == 3
}

// useDefaults opens the page with what was saved for its collection.
func (p *documentsPage) useDefaults() {
	if p.elastic() || !p.hasDefaults() {
		return
	}
	saved := p.workspace.conditions.entries[p.defaultsScope()]
	p.find.set(firstText(saved[0], "{}"))
	p.order.set(firstText(saved[1], "{}"))
	if size, err := strconv.Atoi(saved[2]); err == nil && size >= minPageSize {
		p.rows.results.size = min(size, maxPageSize)
	}
}

// declareDefaults saves what is on screen as that, and forgets it again. The web client has
// it for MongoDB only.
func (p *documentsPage) declareDefaults() {
	if p.elastic() {
		return
	}
	icon, tint := lucide.Bookmark, ink
	if p.hasDefaults() {
		icon.Stroke, tint = 0, primaryInk // filled
	}
	button := ui.ButtonBase(tr("Collection query defaults")).Size(20, 20).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr("Collection query defaults"))
	if button.Children(func() { ui.Icon(icon).Size(12, 12).Color(tint) }).Clicked() {
		p.defaulting = !p.defaulting
	}
	ui.Menu(button, &p.defaulting, func(menu *ui.MenuItems) {
		pane := &p.rows.results
		shown := !pane.loading && pane.err == "" && p.shown != nil && p.typed() == p.query
		if menu.Item(tr("Save current filter, sort and page size")).Disabled(!shown).Clicked() {
			filter := ""
			if p.shown.Filter != nil {
				filter = *p.shown.Filter
			}
			p.keepDefaults([]string{filter, p.query.Sort, strconv.Itoa(p.page.Size)})
		}
		if menu.Item(tr("Clear saved defaults")).Disabled(!p.hasDefaults()).Clicked() {
			p.keepDefaults(nil)
		}
	})
}

func (p *documentsPage) keepDefaults(saved []string) {
	p.workspace.keepCondition(func(h *conditionHistory) {
		if saved == nil {
			delete(h.entries, p.defaultsScope())
			return
		}
		h.entries[p.defaultsScope()] = slices.Clone(saved)
	})
}
