package main

import (
	"cmp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// menuCustomizer is the dialog to choose what the grouped menu of a kind of row shows in
// its first level, and in which order (SidebarMenuPreferencesDialog.vue).
type menuCustomizer struct {
	open    bool
	scope   menuScope
	actions []rowAction // of the menu it was opened from
	menuChoices
	groups bool // the tab of the order of the groups is shown
	drag   ui.DragState
	hits   map[gfx.ID]int // the places of the rows
}

func (d *menuCustomizer) start(scope menuScope, actions []rowAction) {
	chosen := menuChoicesOf(prefs, scope)
	*d = menuCustomizer{open: true, scope: scope, menuChoices: menuChoices{slices.Clone(chosen.pinned), slices.Clone(chosen.hidden), slices.Clone(chosen.order)}}
	seen := map[string]bool{}
	for _, a := range actions {
		if a.id != "" && a.group != "danger" && !seen[a.id] {
			seen[a.id] = true
			d.actions = append(d.actions, a)
		}
	}
	// The web client lists the actions as the full menu has them.
	layout := strings.Fields(fullMenus[scope])
	place := func(a rowAction) int {
		if i := slices.IndexFunc(layout, func(token string) bool { return hasAction([]string{token}, a.id) }); i >= 0 {
			return i
		}
		if hasAction(moreMenuActions, a.id) {
			return slices.Index(layout, "more")
		}
		return slices.Index(layout, "*")
	}
	slices.SortStableFunc(d.actions, func(a, b rowAction) int { return cmp.Compare(place(a), place(b)) })
}

func (d *menuCustomizer) primary(a rowAction) bool {
	return hasAction(coreMenuActions[d.scope], a.id) || slices.Contains(d.pinned, a.id) ||
		hasAction(recommendedMenuActions[d.scope], a.id) && !slices.Contains(d.hidden, a.id)
}

// chosenRows are the actions of the first level, in the order they would have.
func (d *menuCustomizer) chosenRows() (rows []rowAction) {
	for _, a := range d.actions {
		if d.primary(a) {
			rows = append(rows, a)
		}
	}
	// As the grouped menu has them: the core ones, the recommended ones, then the others.
	core, recommended := coreMenuActions[d.scope], recommendedMenuActions[d.scope]
	rank := func(a rowAction) int {
		for i, token := range slices.Concat(core, recommended) {
			if hasAction([]string{token}, a.id) {
				return i
			}
		}
		return len(core) + len(recommended) + slices.Index(d.pinned, a.id)
	}
	slices.SortStableFunc(rows, func(a, b rowAction) int { return cmp.Compare(rank(a), rank(b)) })
	inSavedOrder(rows, d.order)
	return rows
}

// groupRows are the groups that would have something in them.
func (d *menuCustomizer) groupRows() (rows []rowAction) {
	var listed []string
	for _, a := range d.actions {
		if a.group != "" && a.group != "danger" && !d.primary(a) && !slices.Contains(d.hidden, a.id) && !slices.Contains(listed, a.group) {
			listed = append(listed, a.group)
		}
	}
	for _, group := range menuGroups {
		if i := slices.Index(listed, group.id); i >= 0 {
			listed = slices.Delete(listed, i, i+1) // "organize" has a title for each kind of row
			rows = append(rows, rowAction{id: "group." + group.id, entry: ui.MenuEntry{Label: tr(d.groupTitle(group.id, group.title)), Icon: menuGroupIcons[group.id]}})
		}
	}
	inSavedOrder(rows, d.order)
	return rows
}

// groupTitle is that of a group in the menu of the scope.
func (d *menuCustomizer) groupTitle(group, title string) string {
	if group != "organize" {
		return title
	}
	switch d.scope {
	case databaseMenu:
		return "Database settings"
	case schemaMenu:
		return "Schema settings"
	case tableMenu:
		return "Table management"
	case viewMenu:
		return "View management"
	}
	return "Connection management"
}

var menuGroupIcons = map[string]gfx.Icon{
	"structure": lucide.FolderTree, "copy": lucide.Clipboard, "data": lucide.ArrowRightLeft,
	"sql": lucide.CodeXml, "organize": lucide.Settings2, "manage": lucide.Wrench,
}

// toggle puts an action into the first level or takes it out of the menu.
func (d *menuCustomizer) toggle(id string, on bool) {
	has := func(other string) bool { return other == id }
	d.pinned, d.hidden = slices.DeleteFunc(slices.Clone(d.pinned), has), slices.DeleteFunc(slices.Clone(d.hidden), has)
	if on {
		d.pinned = append(d.pinned, id)
	} else {
		d.hidden = append(d.hidden, id)
	}
}

// move puts the entry at from at to, among those shown. What is not shown keeps its place
// in the saved order.
func (d *menuCustomizer) move(rows []rowAction, from, to int) {
	if from < 0 || to < 0 || from >= len(rows) || to >= len(rows) || from == to {
		return
	}
	keys := make([]string, len(rows))
	for i, a := range rows {
		keys[i] = orderKey(a.id)
	}
	d.order = reorderShown(d.order, keys, from, to)
}

// reorderShown is reorderSidebarMenuEntries of the web client.
func reorderShown(saved, shown []string, from, to int) []string {
	moved := slices.Clone(shown)
	entry := moved[from]
	moved = slices.Insert(slices.Delete(moved, from, from+1), to, entry)
	next := 0
	out := make([]string, 0, len(saved)+len(shown))
	for _, id := range saved {
		if slices.Contains(shown, id) {
			id, next = moved[next], next+1
		}
		out = append(out, id)
	}
	return append(out, moved[next:]...)
}

// kept is a setting with the choice for one scope changed.
func kept(setting rawSetting, scope menuScope, ids []string) rawSetting {
	fields := setting.fields()
	if len(ids) == 0 {
		delete(fields, string(scope))
	} else {
		fields[string(scope)] = ids
	}
	return rawOf(fields)
}

func (d *menuCustomizer) declare(w *workspace) {
	if !d.open {
		return
	}
	cancel, save := false, false
	ui.Key("sidebar menu customizer")
	scope := d.scope.name()
	about := trf("Choose primary actions and arrange groups in the %s grouped menu. Changes apply only to %s menus.", scope, scope)
	dismissed, closed := dialog{title: trf("Customize %s menu", scope), about: about, width: 576}.declare(func() {
		ui.Row().FillWidth().Shrink(0).Items(ui.Center).Children(func() {
			ui.Text(trf("Primary actions · %s", scope)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			ui.Spacer()
			if textButton("Reset actions and order", ghostButton, nil).Clicked() {
				ui.After(func() { d.menuChoices = menuChoices{} })
			}
		})
		ui.Row().FillWidth().Shrink(0).MarginTop(8).Children(func() {
			ui.Row().Shrink(0).Pad(3).Radius(8).Background(muted).Children(func() {
				for i, name := range []string{"Primary actions", "Group order"} {
					ui.Key(name)
					shown := d.groups == (i == 1)
					tab := ui.ButtonBase(tr(name)).Height(26).PadX(10).Items(ui.Center).Radius(6).Focus(focusLook())
					if shown {
						tab.Background(raised)
					}
					tab.Children(func() {
						color := mutedInk
						if shown {
							color = ink
						}
						ui.Text(tr(name)).FontSize(14).Weight(gfx.WeightMedium).Color(color)
					})
					if tab.Clicked() {
						ui.After(func() { d.groups = i == 1 })
					}
				}
			})
		})
		hint := "Core actions stay visible. Recommended actions can be unchecked. Drag or use the arrows to reorder primary actions."
		if d.groups {
			hint = "Drag the handle or use the arrows to reorder grouped menus. Actions and groups are ordered separately; dangerous operations stay last. Full menus keep their original layout."
		}
		ui.Wrap(tr(hint)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth().MarginTop(8)
		ui.Scroll().FillWidth().MaxHeight(min(ui.PageBounds().Height*0.45, 360)).MarginTop(12).Children(d.declareRows)
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		save = textButton("Save", primaryButton, nil).Clicked()
	})
	if save {
		chosen, at := d.menuChoices, d.scope
		w.keepPreferences(func(p *preferences) {
			p.MenuPinned, p.MenuHidden, p.MenuOrder = kept(p.MenuPinned, at, chosen.pinned), kept(p.MenuHidden, at, chosen.hidden), kept(p.MenuOrder, at, chosen.order)
		})
	}
	if save || cancel || dismissed || closed {
		d.open = false
	}
}

func (d *menuCustomizer) declareRows() {
	d.hits = map[gfx.ID]int{}
	rows := d.chosenRows()
	if d.groups {
		rows = d.groupRows()
	}
	for i, a := range rows {
		d.declareRow(rows, i, a)
	}
	if d.groups {
		ui.Row().FillWidth().Shrink(0).Height(36).PadX(8).Gap(8).Items(ui.Center).Children(func() {
			ui.Icon(lucide.TriangleAlert).Size(16, 16).Color(danger)
			ui.Text(tr("Dangerous operations")).FontSize(14).Color(danger).Basis(0).Grow(1)
			ui.Text(tr("Always last")).FontSize(12).Color(danger)
		})
		return
	}
	first := true
	for _, a := range d.actions {
		if d.primary(a) {
			continue
		}
		if first {
			first = false
			ui.Text(tr("More actions")).FontSize(12).Color(mutedInk).MarginLeft(8).MarginTop(12).MarginBottom(4)
		}
		d.declareOther(a)
	}
}

// declareRow is a row that can be moved: a primary action or a group.
func (d *menuCustomizer) declareRow(rows []rowAction, i int, a rowAction) {
	ui.Key(a.id)
	hit := ui.ID()
	d.hits[hit] = i
	row := ui.Row().FillWidth().Shrink(0).Height(36).MarginBottom(4).PadX(4).Gap(8).Items(ui.Center).Radius(6).
		HitWith(hit, "", gfx.HitOptions{Presentational: true})
	row.DragSource(&d.drag).DropTarget(&d.drag, nil, func(source, target gfx.ID) {
		from, known := d.hits[source]
		if to, ok := d.hits[target]; ok && known {
			d.move(rows, from, to)
		}
	})
	if d.drag.Dragging() && d.drag.Target() == hit {
		row.Background(accent)
	}
	row.Children(func() {
		ui.Row().Size(28, 28).Shrink(0).Center().Children(func() { ui.Icon(lucide.GripVertical).Size(16, 16).Color(ink) })
		if !d.groups {
			d.declareCheck(a, true)
		}
		if a.entry.Icon.HasContent() {
			ui.Icon(a.entry.Icon).Size(16, 16).Color(mutedInk)
		}
		ui.Text(a.entry.Label).FontSize(14).Color(ink).Ellipsis().Basis(0).Grow(1)
		switch {
		case d.groups:
		case hasAction(coreMenuActions[d.scope], a.id):
			ui.Text(tr("Core")).FontSize(12).Color(mutedInk)
		case hasAction(recommendedMenuActions[d.scope], a.id):
			ui.Text(tr("Recommended")).FontSize(12).Color(mutedInk)
		}
		ui.Row().Shrink(0).Children(func() {
			if menuArrow(trf("Move %s up", a.entry.Label), lucide.ArrowUp, i > 0) {
				ui.After(func() { d.move(rows, i, i-1) })
			}
			if menuArrow(trf("Move %s down", a.entry.Label), lucide.ArrowDown, i < len(rows)-1) {
				ui.After(func() { d.move(rows, i, i+1) })
			}
		})
	})
}

// declareOther is an action that is not in the first level.
func (d *menuCustomizer) declareOther(a rowAction) {
	ui.Key(a.id)
	ui.Row().FillWidth().Shrink(0).Height(36).MarginBottom(4).PadX(8).Gap(12).Items(ui.Center).Radius(6).Children(func() {
		d.declareCheck(a, false)
		if a.entry.Icon.HasContent() {
			ui.Icon(a.entry.Icon).Size(16, 16).Color(mutedInk)
		}
		ui.Text(a.entry.Label).FontSize(14).Color(ink).Ellipsis().Basis(0).Grow(1)
		if hasAction(recommendedMenuActions[d.scope], a.id) {
			ui.Text(tr("Recommended")).FontSize(12).Color(mutedInk)
		}
	})
}

func (d *menuCustomizer) declareCheck(a rowAction, on bool) {
	checked := on
	box := ui.Checkbox(&checked, "").Label(a.entry.Label).Size(16, 16).Shrink(0).Disabled(hasAction(coreMenuActions[d.scope], a.id))
	if box.Changed() {
		ui.After(func() { d.toggle(a.id, checked) })
	}
}
