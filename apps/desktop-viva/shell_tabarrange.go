package main

import (
	"maps"
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// tabAction names an entry of the tab menu, as tabMenuPreferences.ts does.
type tabAction string

const (
	renameAction           tabAction = "rename"
	duplicateAction        tabAction = "duplicate"
	suffixAction           tabAction = "suffix"
	copyNameAction         tabAction = "copyName"
	splitRightAction       tabAction = "splitRight"
	splitDownAction        tabAction = "splitDown"
	directionAction        tabAction = "changeOrientation"
	unsplitAction          tabAction = "unsplit"
	pinAction              tabAction = "pin"
	saveAllAction          tabAction = "saveAll"
	reopenAction           tabAction = "reopen"
	recentTabsAction       tabAction = "recentTabs"
	recentTablesAction     tabAction = "recentTables"
	closeAction            tabAction = "close"
	closeOthersAction      tabAction = "closeOthers"
	closeLeftAction        tabAction = "closeBefore"
	closeRightAction       tabAction = "closeAfter"
	closeAllAction         tabAction = "closeAll"
	closeGroupOthersAction tabAction = "closeGroupOthers"
	closeGroupAction       tabAction = "closeGroup"
	titlesAction           tabAction = "compactTitle"
	locateAction           tabAction = "locateObject"
	locateFileAction       tabAction = "locateLibraryFile"
)

// menuPlacement is where an action of the menu is.
type menuPlacement string

const (
	inMenu    menuPlacement = "top"
	inSubmenu menuPlacement = "group"
	notInMenu menuPlacement = "hidden"
)

var menuPlacements = map[menuPlacement]string{inMenu: "Primary actions", inSubmenu: "In submenu", notInMenu: "Hidden"}

// tabActions are the actions with their names, and where they are at first.
var tabActions = []struct {
	id        tabAction
	name      string
	placement menuPlacement
}{
	{renameAction, "Rename Tab", inMenu}, {duplicateAction, "Duplicate Tab", inMenu}, {suffixAction, "Set Tab Suffix", inMenu},
	{copyNameAction, "Copy Tab Name", inMenu}, {splitRightAction, "Split Right", inSubmenu}, {splitDownAction, "Split Down", inSubmenu},
	{directionAction, "Change Split Direction", inSubmenu}, {unsplitAction, "Unsplit", inSubmenu}, {pinAction, "Pin Tab", inMenu},
	{saveAllAction, "Save All Tabs", inMenu}, {reopenAction, "Reopen Closed Tab", inMenu}, {recentTabsAction, "Recent Tabs", inMenu},
	{recentTablesAction, "Recent Tables", inMenu}, {closeAction, "Close Tab", inMenu}, {closeOthersAction, "Close Other Tabs", inSubmenu},
	{closeLeftAction, "Close Tabs to the Left", inSubmenu}, {closeRightAction, "Close Tabs to the Right", inSubmenu},
	{closeAllAction, "Close All Tabs", inSubmenu}, {closeGroupOthersAction, "Close Other Tabs in Group", inSubmenu},
	{closeGroupAction, "Close Tab Group", inSubmenu}, {titlesAction, "Shorten Tab Titles", inMenu},
	{locateAction, "Locate in sidebar", inMenu}, {locateFileAction, "Locate current file", inMenu},
}

// menuEntry is an action, a submenu or a line between them.
type menuEntry struct {
	id        tabAction
	label     string
	icon      *gfx.Icon
	disabled  bool
	act       func()
	entries   []menuEntry // of a submenu
	separator bool
}

// menuArrangement is what the user changed in the menu: where actions are, and the order
// of the ones in the menu itself.
type menuArrangement struct {
	Placements map[tabAction]menuPlacement `json:"placements,omitempty"`
	Order      []tabAction                 `json:"order,omitempty"`
}

func (a menuArrangement) placement(id tabAction) menuPlacement {
	if placement := a.Placements[id]; menuPlacements[placement] != "" && id != closeAction {
		return placement
	}
	for _, action := range tabActions {
		if action.id == id {
			return action.placement
		}
	}
	return notInMenu
}

// order is the actions in the menu itself.
func (a menuArrangement) order() []tabAction {
	order := slices.Clone(a.Order)
	for _, action := range tabActions {
		if !slices.Contains(order, action.id) {
			order = append(order, action.id)
		}
	}
	return slices.DeleteFunc(order, func(id tabAction) bool { return a.placement(id) != inMenu })
}

func (a *menuArrangement) place(id tabAction, placement menuPlacement) {
	order := slices.DeleteFunc(a.order(), func(other tabAction) bool { return other == id })
	placements := maps.Clone(a.Placements) // the one before is what the window uses
	if placements == nil {
		placements = map[tabAction]menuPlacement{}
	}
	placements[id] = placement
	if placement == inMenu {
		order = append(order, id)
	}
	a.Placements, a.Order = placements, order
}

func (a *menuArrangement) move(from, to int) {
	order := a.order()
	if from < 0 || to < 0 || to >= len(order) {
		return
	}
	id := order[from]
	a.Order = slices.Insert(slices.Delete(order, from, from+1), to, id)
}

// arrange puts entries in the user's order. The submenus and the lines stay where they are,
// and what was in the menu and is not to be there goes into more.
func (a menuArrangement) arrange(entries []menuEntry, more menuEntry) []menuEntry {
	top := map[tabAction]menuEntry{}
	var kept []menuEntry
	last := -1 // of the places for actions
	for _, entry := range entries {
		switch {
		case entry.id != "" && a.placement(entry.id) == inMenu:
			top[entry.id] = entry
			last = len(kept)
		case entry.id != "":
			if a.placement(entry.id) == inSubmenu {
				more.entries = append(more.entries, entry)
			}
			continue
		case entry.entries != nil:
			var inside []menuEntry
			for _, child := range entry.entries {
				switch a.placement(child.id) {
				case inMenu:
					top[child.id] = child
				case inSubmenu:
					inside = append(inside, child)
				}
			}
			if len(inside) == 0 {
				continue
			}
			entry.entries = inside
		}
		kept = append(kept, entry)
	}
	var ordered []menuEntry
	for _, id := range a.order() {
		if entry, ok := top[id]; ok {
			ordered = append(ordered, entry)
		}
	}
	var arranged []menuEntry
	if last < 0 {
		arranged = ordered
	}
	for i, entry := range kept {
		switch {
		case entry.id == "":
			arranged = append(arranged, entry)
		case i == last:
			arranged = append(arranged, ordered...)
		default:
			arranged, ordered = append(arranged, ordered[0]), ordered[1:]
		}
	}
	if len(more.entries) > 0 {
		arranged = append(arranged, more)
	}
	return withoutIdleLines(arranged)
}

// withoutIdleLines drops the lines that have nothing on one of their sides.
func withoutIdleLines(entries []menuEntry) (left []menuEntry) {
	for i, entry := range entries {
		if entry.separator && (len(left) == 0 || left[len(left)-1].separator || i == len(entries)-1) {
			continue
		}
		left = append(left, entry)
	}
	return left
}

// menuEditor is the dialog to arrange the menu in.
type menuEditor struct {
	open  bool
	draft menuArrangement
	drag  ui.DragState
	hits  map[gfx.ID]int // the places of the rows
}

func (e *menuEditor) start(arrangement menuArrangement) {
	*e = menuEditor{open: true, draft: arrangement}
}

func (e *menuEditor) declare(w *workspace) {
	if !e.open {
		return
	}
	cancel, save := false, false
	ui.Key("tab menu editor")
	dismissed, closed := dialog{title: tr("Customize Tab Menu"), width: 560}.declare(func() {
		ui.Wrap(tr("Choose where actions appear. Drag or use the arrows to reorder first-level actions.")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth().MarginTop(-6)
		ui.Scroll().FillWidth().MaxHeight(min(ui.PageBounds().Height*0.52, 440)).MarginTop(16).Children(func() {
			e.declareRows()
		})
	}, func() {
		if textButton(tr("Reset actions and order"), quietButton, nil).Clicked() {
			e.draft = menuArrangement{}
		}
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		save = textButton(tr("Save"), primaryButton, nil).Clicked()
	})
	if save {
		w.keepLayout(func(l *layout) { l.TabMenu = e.draft })
	}
	if save || cancel || dismissed || closed {
		e.open = false
	}
}

func (e *menuEditor) declareRows() {
	order := e.draft.order()
	e.hits = map[gfx.ID]int{}
	menuHeading("Primary actions")
	for i, id := range order {
		e.declareRow(id, i, len(order))
	}
	menuHeading("Grouped or hidden actions")
	for _, action := range tabActions {
		if e.draft.placement(action.id) != inMenu {
			e.declareRow(action.id, -1, 0)
		}
	}
}

func menuHeading(text string) {
	ui.Text(tr(text)).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk).MarginLeft(8).PadY(6)
}

// declareRow is an action, which can be moved when it is one of count in the menu.
func (e *menuEditor) declareRow(id tabAction, index, count int) {
	name := ""
	for _, action := range tabActions {
		if action.id == id {
			name = action.name
		}
	}
	ui.Key(string(id))
	hit := ui.ID()
	row := ui.Row().FillWidth().Height(36).Shrink(0).PadX(4).Gap(8).Items(ui.Center).Radius(6).
		HitWith(hit, "", gfx.HitOptions{Presentational: true})
	if index >= 0 {
		e.hits[hit] = index
		row.DragSource(&e.drag).DropTarget(&e.drag, nil, e.drop)
		if e.drag.Dragging() && e.drag.Target() == hit {
			row.Background(accent)
		}
	}
	row.Children(func() {
		grip := ui.Row().Size(28, 28).Shrink(0).Center()
		if index >= 0 {
			grip.Children(func() { ui.Icon(lucide.GripVertical).Size(16, 16).Color(ink) })
		}
		ui.Text(tr(name)).FontSize(14).Color(ink).Ellipsis().Basis(0).Grow(1)
		if index >= 0 {
			if menuArrow(trf("Move %s up", tr(name)), lucide.ArrowUp, index > 0) {
				ui.After(func() { e.draft.move(index, index-1) })
			}
			if menuArrow(trf("Move %s down", tr(name)), lucide.ArrowDown, index < count-1) {
				ui.After(func() { e.draft.move(index, index+1) })
			}
		}
		if id == closeAction { // no way to close a tab would be left without it
			ui.Text(tr(menuPlacements[inMenu])).FontSize(12).Color(mutedInk).Width(112).PadX(8).Shrink(0)
			return
		}
		placement := e.draft.placement(id)
		if ui.Select(&placement, []menuPlacement{inMenu, inSubmenu, notInMenu}, func(p menuPlacement) string { return tr(menuPlacements[p]) }).
			Label(tr(name)).Width(112).Height(28).FontSize(12).Shrink(0).Changed() {
			ui.After(func() { e.draft.place(id, placement) })
		}
	})
}

func menuArrow(label string, icon gfx.Icon, on bool) bool {
	return enabled(ui.ButtonBase(tr(label)).Size(24, 24).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()), on).
		Children(func() { ui.Icon(icon).Size(14, 14).Color(ink) }).Clicked()
}

func (e *menuEditor) drop(source, target gfx.ID) {
	from, known := e.hits[source]
	if to, ok := e.hits[target]; ok && known {
		e.draft.move(from, to)
	}
}
