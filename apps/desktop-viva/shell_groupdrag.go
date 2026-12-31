package main

import (
	"maps"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// tabGroupDrag is a tab group on its way to another place in its row.
type tabGroupDrag struct {
	state ui.DragState
	// Where it goes when it is dropped, as it was last marked.
	source, target string // of orderGroup; no target is nowhere
	after          bool
}

// ordersGroups reports whether the user orders the groups, as the web client allows it with
// the tabs in manual order.
func (w *workspace) ordersGroups() bool {
	return w.panes.layout.TabSort == manualOrder && w.panes.layout.TabGrouping != noGrouping
}

// groupRank is the place a group was dragged to. The others follow by their names.
func (w *workspace) groupRank(key string) int {
	order := w.panes.layout.TabGroupOrders[w.panes.layout.TabGrouping]
	if rank := slices.Index(order, key); rank >= 0 && w.ordersGroups() {
		return rank
	}
	return len(order)
}

// dragged is the group that is dragged, and the pane it is in.
func (w *workspace) dragged() (*editorGroup, *tabGroup) {
	for _, pane := range w.groups {
		if group := pane.strip.headings[w.groupDrag.state.Source()]; group != nil {
			return pane, group
		}
	}
	return nil, nil
}

// groupDropPlace is the group under the pointer that the dragged one goes beside, in its
// own row, and where that is.
func (w *workspace) groupDropPlace() (target *tabGroup, area gfx.Rect, after bool) {
	pane, source := w.dragged()
	if source == nil {
		return nil, area, false
	}
	at := w.groupDrag.state.At()
	for heading, group := range pane.strip.headings {
		if group.pinned != source.pinned || group == source {
			continue
		}
		area, _ = ui.Canvas().HitBounds(heading)
		for _, tab := range group.tabs {
			if r, shown := ui.Canvas().HitBounds(tab.head().hit); shown {
				area.Width = max(area.X+area.Width, r.X+r.Width) - area.X
			}
		}
		if at.X >= area.X && at.X < area.X+area.Width && at.Y >= area.Y && at.Y < area.Y+area.Height {
			return group, area, at.X >= area.X+area.Width/2
		}
	}
	return nil, area, false
}

// drawGroupDrop marks where the dragged group would go.
func (w *workspace) drawGroupDrop(d *ui.DrawContext, pane *editorGroup, pinned bool) {
	if !w.groupDrag.state.Dragging() {
		return
	}
	owner, source := w.dragged()
	if owner != pane || source.pinned != pinned {
		return
	}
	drag := &w.groupDrag
	target, area, after := w.groupDropPlace()
	if drag.target = ""; target == nil {
		return
	}
	drag.source, drag.target, drag.after = groupOrderKey(source), groupOrderKey(target), after
	edge := gfx.Rect{X: area.X, Y: area.Y, Width: 2, Height: area.Height}
	if after {
		edge.X += area.Width - 2
	}
	d.Canvas.Fill(edge, ring)
}

func (w *workspace) dropTabGroup(_, _ gfx.ID) {
	if drag := &w.groupDrag; drag.target != "" {
		w.orderGroup(drag.source, drag.target, drag.after)
	}
}

// groupOrderKey is what groupKey says of the tabs of a group.
func groupOrderKey(group *tabGroup) string {
	_, key, _ := strings.Cut(strings.TrimPrefix(group.id, "pinned "), ":")
	return key
}

// orderGroup puts the tab groups with the key source before or after those of target.
func (w *workspace) orderGroup(source, target string, after bool) {
	grouping := w.panes.layout.TabGrouping
	order := slices.Clone(w.panes.layout.TabGroupOrders[grouping])
	for _, tab := range w.sortTabs(w.tabs) {
		if key := w.groupKey(tab); !slices.Contains(order, key) {
			order = append(order, key)
		}
	}
	order = slices.DeleteFunc(order, func(key string) bool { return key == source })
	at := slices.Index(order, target)
	if at < 0 {
		return
	}
	if after {
		at++
	}
	w.keepLayout(func(l *layout) {
		orders := maps.Clone(l.TabGroupOrders) // the one before may be on its way to the file
		if orders == nil {
			orders = map[tabGrouping][]string{}
		}
		orders[grouping] = slices.Insert(order, at, source)
		l.TabGroupOrders = orders
	})
}
