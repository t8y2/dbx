package main

import (
	"cmp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// recentsKind is what the dialog of recent tabs lists.
type recentsKind uint8

const (
	noRecents    recentsKind = iota // it is closed
	recentTabs                      // the open tabs, and those that can be opened again
	recentTables                    // the tables among them
	closedTabs                      // those that can be opened again
)

// recents is the dialog that lists tabs from the last used on.
type recents struct {
	kind   recentsKind
	search ui.Field
	query  string // the search that chosen is for
	chosen int
	reveal bool
}

func (r *recents) start(kind recentsKind) { *r = recents{kind: kind} }

// recentTab is a line of the dialog.
type recentTab struct {
	savedTab
	open  tabPage // nil when it is closed
	index int     // among the closed ones
	name  string
}

// recentOrder is the open tabs from the last used on. Those not used in this run follow as
// the tab bar has them.
func (w *workspace) recentOrder() []tabPage {
	order := slices.Clone(w.recent)
	slices.Reverse(order)
	for _, tab := range w.tabs {
		if !slices.Contains(order, tab) {
			order = append(order, tab)
		}
	}
	return order
}

// recentTabs are the lines of the dialog that match what is searched for.
func (w *workspace) recentTabs(kind recentsKind, search string) []recentTab {
	var found []recentTab
	for _, tab := range w.recentOrder() {
		found = append(found, recentTab{savedTab: saveTab(tab), open: tab, name: tab.baseTitle()})
	}
	for i := len(w.closed) - 1; i >= 0; i-- {
		saved := w.closed[i].savedTab
		found = append(found, recentTab{savedTab: saved, index: i, name: cmp.Or(saved.Title, w.connectionName(saved.ConnectionID))})
	}
	search = strings.ToLower(strings.TrimSpace(search))
	tables := map[[4]string]bool{}
	return slices.DeleteFunc(found, func(tab recentTab) bool {
		if kind == closedTabs && tab.open != nil {
			return true
		}
		if kind == recentTables {
			table := [4]string{tab.ConnectionID, tab.Database, tab.Schema, tab.name}
			if tab.Kind != dataKind || tables[table] {
				return true
			}
			tables[table] = true
		}
		text := strings.Join([]string{tab.name, w.connectionName(tab.ConnectionID), tab.Database, tab.sample(kind)}, "\n")
		return !strings.Contains(strings.ToLower(text), search)
	})
}

// scope is where the tab works, inside its connection.
func (tab *recentTab) scope(kind recentsKind) string {
	if kind == recentTables && tab.Schema != "" && tab.Schema != tab.Database {
		return tab.Database + " / " + tab.Schema
	}
	return tab.Database
}

// sample is the start of the SQL on one line.
func (tab *recentTab) sample(kind recentsKind) string {
	if kind == recentTables {
		return ""
	}
	start := tab.SQL
	for i := range start {
		if i >= 200 {
			start = start[:i]
			break
		}
	}
	return strings.Join(strings.Fields(start), " ")
}

func (r *recents) declare(w *workspace) {
	if r.kind == noRecents {
		return
	}
	title, hint := "Recent Tabs", "Search title, connection, database or SQL preview"
	if r.kind == recentTables {
		title, hint = "Recent Tables", "Search recent tables"
	} else if r.kind == closedTabs {
		title = "Recently Closed Tabs"
	}
	var picked *recentTab
	var split tabPage
	ui.Key("recent tabs")
	dismissed, closed := dialog{title: tr(title), width: 512}.declare(func() {
		field := ui.TextField(&r.search, tr(hint), tr(hint)).FillWidth().Height(32).Focus(focusLook()).AutoFocus()
		tabs := w.recentTabs(r.kind, r.search.Text())
		if r.query != r.search.Text() {
			r.query, r.chosen = r.search.Text(), 0
		}
		field.OnKey(listKeys(func(step int) {
			if len(tabs) > 0 {
				r.chosen, r.reveal = (r.chosen+step+len(tabs))%len(tabs), true
			}
		}))
		r.chosen = min(r.chosen, max(len(tabs)-1, 0))
		if field.Submitted() && len(tabs) > 0 {
			picked = &tabs[r.chosen]
		}
		if len(tabs) == 0 {
			ui.Text(tr("No matching tabs")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth().TextCenter().MarginTop(16).PadY(16)
			return
		}
		list := ui.Scroll().MaxHeight(390).FillWidth().MarginTop(16).MarginBottom(17)
		list.Children(func() {
			for i := range tabs {
				ui.KeyInt(i)
				if r.declareTab(w, &tabs[i], i, list) {
					picked = &tabs[i]
				}
			}
		})
		if r.kind == recentTabs {
			open := tabs[r.chosen].open
			ui.Row().FillWidth().Justify(ui.End).MarginBottom(17).Children(func() {
				if enabled(textButton(tr("Split Right"), outlineButton, nil).Height(28), open != nil && w.canSplit()).Clicked() {
					split = open
				}
			})
		}
	}, nil)
	switch {
	case split != nil:
		w.splitTab(split, false)
		r.kind = noRecents
	case picked != nil && picked.open != nil:
		w.activate(picked.open)
		r.kind = noRecents
	case picked != nil:
		w.reopenTab(picked.index)
		r.kind = noRecents
	case dismissed || closed:
		r.kind = noRecents
	}
}

// listKeys gives the arrow keys of the field over a list to the list.
func listKeys(move func(step int)) func(gfx.KeyEvent) gfx.EventResult {
	return func(event gfx.KeyEvent) gfx.EventResult {
		switch {
		case event.Modifiers == 0 && event.Key == gfx.KeyDown:
			move(1)
		case event.Modifiers == 0 && event.Key == gfx.KeyUp:
			move(-1)
		default:
			return gfx.EventResult{}
		}
		return gfx.EventResult{Handled: true, Repaint: true}
	}
}

func (r *recents) declareTab(w *workspace, tab *recentTab, i int, list ui.Box) bool {
	id := ui.ID()
	row := ui.Row().FillWidth().Shrink(0).PadX(8).PadY(8).Gap(8).Items(ui.Center).Radius(6).
		HitWith(id, tab.name, gfx.HitOptions{Role: gfx.RoleOption, Selected: i == r.chosen})
	if event, ok := ui.Canvas().PointerOn(id); ok && event.Kind == gfx.PointerMove {
		r.chosen = i
	}
	if i == r.chosen {
		row.Background(accent)
		if r.reveal {
			reveal(list, row, func() { r.reveal = false })
		}
	}
	row.Children(func() {
		ui.Icon(kindIcon(tab.Kind)).Size(16, 16).Shrink(0).Color(ink)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
			ui.Text(tab.name).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			where := w.connectionName(tab.ConnectionID)
			if scope := tab.scope(r.kind); scope != "" {
				where += " · " + scope
			}
			ui.Text(where).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
			if sample := tab.sample(r.kind); sample != "" {
				ui.Text(sample).FontSize(12).LineHeight(16).Mono().Color(mutedInk).Ellipsis()
			}
		})
		state := "Open"
		if tab.open == nil {
			state = "Recently closed"
		}
		ui.Text(tr(state)).FontSize(12).LineHeight(16).Color(mutedInk).Shrink(0)
	})
	return row.Clicked()
}

// reveal scrolls an area as little as shows all of a part inside it, and then calls done.
// The area does it, because a part that is out of sight is not painted.
func reveal(area, part ui.Box, done func()) {
	area.DrawOver(func(d *ui.DrawContext) {
		done()
		view, r, scroll := d.Rect, part.Rect(), area.ScrollState()
		x, y := scroll.OffsetX, scroll.Offset
		scroll.ScrollToX(x + max(r.X+r.Width-view.X-view.Width, 0) + min(r.X-view.X, 0))
		scroll.ScrollTo(y + max(r.Y+r.Height-view.Y-view.Height, 0) + min(r.Y-view.Y, 0))
		if scroll.OffsetX != x || scroll.Offset != y {
			d.Canvas.RequestFrame()
		}
	})
}
