package main

import (
	"cmp"
	"encoding/json"
	"maps"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// tabGrouping is what the tab bar puts tabs together by, under the web client's names.
type tabGrouping string

const (
	noGrouping     tabGrouping = "none"
	byDatabaseType tabGrouping = "database-type"
	byDatabase     tabGrouping = "database"
	byConnection   tabGrouping = "connection"
	byTree         tabGrouping = "sidebar" // the databases of each connection
)

// tabGroupLook is what the user gave a tab group instead of its own name and color.
type tabGroupLook struct {
	Name  string `json:"name,omitempty"`
	Color string `json:"color,omitempty"`
}

// tabGroup is tabs beside each other under a common heading. The pinned ones and the
// others are groups of their own.
type tabGroup struct {
	id     string
	key    string // of its look
	parent *tabGroup
	name   string // its own
	look   tabGroupLook
	color  gfx.Color
	tabs   []tabPage
	pinned bool
}

func (g *tabGroup) label() string { return cmp.Or(g.look.Name, g.name) }

// tabEntry is a place in a row of the tab bar: the heading of a group, or a tab, which is
// in a group or not.
type tabEntry struct {
	group *tabGroup
	tab   tabPage // nil for the heading
}

// tabRow is a row of the tab bar. Pinned tabs have one of their own.
type tabRow struct {
	pinned  bool
	entries []tabEntry
}

// tabGroupColors are the colors groups get from their IDs.
var tabGroupColors = []string{"#2563eb", "#d97706", "#7c3aed", "#059669", "#dc2626", "#0891b2", "#db2777", "#475569"}

func tabGroupColor(id string) gfx.Color {
	hash := int32(0)
	for _, r := range id {
		hash = hash*31 + r
	}
	index := int64(hash)
	color, _ := parseColor(tabGroupColors[max(index, -index)%int64(len(tabGroupColors))])
	return color
}

// databaseKey tells the databases of all connections apart. The web client keeps the looks
// of groups under it. The one in the middle is a catalog, which no tab here has.
func databaseKey(at target) string {
	key, _ := json.Marshal([]string{at.ConnectionID, "", at.Database})
	return string(key)
}

// groupKey is what tabs of the same group have in common.
func (w *workspace) groupKey(tab tabPage) string {
	at := tab.place()
	switch w.panes.layout.TabGrouping {
	case byConnection, byTree:
		return at.ConnectionID
	case byDatabase:
		return databaseKey(at)
	}
	if connection := w.connection(at.ConnectionID); connection != nil {
		return cmp.Or(connection.DriverProfile, connection.DatabaseType)
	}
	return cmp.Or(at.ConnectionID, "unknown")
}

// newTabGroup is the group of tab as the user made it look.
func (w *workspace) newTabGroup(tab tabPage) *tabGroup {
	key, grouping := w.groupKey(tab), w.panes.layout.TabGrouping
	g := &tabGroup{id: string(grouping) + ":" + key, key: string(grouping) + ":" + key, pinned: tab.head().pinned}
	name := w.connectionName(tab.place().ConnectionID)
	g.color = tabGroupColor(key)
	switch grouping {
	case byTree:
		g.key = string(byConnection) + ":" + key
	case byConnection:
		g.color = tabColor(w.connection(key), key)
	case byDatabase:
		if database := tab.place().Database; database != "" {
			// Databases of the same name are told apart by their connections.
			for _, other := range w.tabs {
				if at := other.place(); at.Database == database && at.ConnectionID != tab.place().ConnectionID {
					database += " · " + name
					break
				}
			}
			name = database
		}
	default:
		name = key
		if connection := w.connection(tab.place().ConnectionID); connection != nil {
			name = cmp.Or(connection.DriverLabel, key)
		}
	}
	g.name, g.look = name, w.panes.layout.TabGroups[g.key]
	if color, ok := parseColor(g.look.Color); ok {
		g.color = color
	}
	if g.pinned {
		g.id = "pinned " + g.id
	}
	return g
}

// tabRows are the rows of the tab bar of a group of the editor.
func (w *workspace) tabRows(group *editorGroup) []tabRow {
	var pinned, regular []tabPage
	for _, tab := range w.sortTabs(w.tabsOf(group)) {
		if tab.head().pinned {
			pinned = append(pinned, tab)
		} else {
			regular = append(regular, tab)
		}
	}
	rows := []tabRow{{false, w.tabEntries(regular)}, {true, w.tabEntries(pinned)}}
	switch {
	case len(pinned) == 0:
		return rows[:1]
	case len(regular) == 0 && !((w.settings.open || w.drivers.open) && group == w.group()):
		return rows[1:]
	case w.panes.layout.TabsAtBottom:
		slices.Reverse(rows)
	}
	return rows
}

func (w *workspace) tabEntries(tabs []tabPage) (entries []tabEntry) {
	grouping := w.panes.layout.TabGrouping
	if grouping == noGrouping {
		for _, tab := range tabs {
			entries = append(entries, tabEntry{tab: tab})
		}
		return entries
	}
	var groups []*tabGroup
	found := map[string]*tabGroup{}
	for _, tab := range tabs {
		key := w.groupKey(tab)
		if found[key] == nil {
			found[key] = w.newTabGroup(tab)
			groups = append(groups, found[key])
		}
		found[key].tabs = append(found[key].tabs, tab)
	}
	for _, group := range groups {
		entries = append(entries, tabEntry{group: group})
		if grouping != byTree {
			for _, tab := range group.tabs {
				entries = append(entries, tabEntry{group, tab})
			}
			continue
		}
		databases := map[string]*tabGroup{}
		var order []*tabGroup
		for _, tab := range group.tabs {
			key := databaseKey(tab.place())
			if databases[key] == nil {
				id := "regular:sidebar-database:" + key
				if group.pinned {
					id = "fixed:sidebar-database:" + key
				}
				databases[key] = &tabGroup{id: id, parent: group, name: cmp.Or(tab.place().Database, group.name), color: tabGroupColor(id), pinned: group.pinned}
				order = append(order, databases[key])
			}
			databases[key].tabs = append(databases[key].tabs, tab)
		}
		for _, database := range order {
			entries = append(entries, tabEntry{group: database})
			for _, tab := range database.tabs {
				entries = append(entries, tabEntry{database, tab})
			}
		}
	}
	return entries
}

// hidden reports an entry inside a group that is folded.
func (s *tabStrip) hidden(entry tabEntry) bool {
	group := entry.group
	if group != nil && entry.tab == nil {
		group = group.parent
	}
	for ; group != nil; group = group.parent {
		if s.folded[group.id] {
			return true
		}
	}
	return false
}

// unfoldFor shows the tabs of the groups that tab is in.
func (w *workspace) unfoldFor(tab tabPage) {
	strip := &tab.head().group.strip
	if len(strip.folded) == 0 {
		return
	}
	for _, row := range w.tabRows(tab.head().group) {
		for _, entry := range row.entries {
			if entry.tab == tab {
				for group := entry.group; group != nil; group = group.parent {
					delete(strip.folded, group.id)
				}
			}
		}
	}
}

func (s *tabStrip) fold(id string, folded bool) {
	if s.folded == nil {
		s.folded = map[string]bool{}
	}
	if folded {
		s.folded[id] = true
	} else {
		delete(s.folded, id)
	}
}

// declareTabGroup is the heading of a group: a press folds its tabs away.
func (w *workspace) declareTabGroup(pane *editorGroup, group *tabGroup) {
	strip := &pane.strip
	active := pane == w.group() && !w.aside() && slices.Contains(group.tabs, pane.active)
	folded := strip.folded[group.id]
	id := ui.ID()
	heading := ui.Row().Height(tabBarHeight).Shrink(0).PadSides(0, 8, 0, 6.4).Gap(4).MarginLeft(2.4).MarginRight(0.8).Items(ui.Center).
		HitWith(id, group.label(), gfx.HitOptions{Role: gfx.RoleButton, Expandable: true, Expanded: !folded})
	hovered := heading.State().Hovered
	heading.Draw(func(d *ui.DrawContext) {
		r, c := d.Rect, d.Canvas
		if active || hovered {
			c.Fill(r, group.color.WithAlpha(0.12))
		}
		if active {
			c.Border(r, 1, group.color.WithAlpha(0.28), gfx.Color{})
		}
		line := gfx.Rect{X: r.X, Y: r.Y + r.Height - 2, Width: r.Width + 3.2, Height: 2}
		if folded {
			line.Width = r.Width
		}
		if w.panes.layout.TabsAtBottom {
			line.Y = r.Y
		}
		alpha := float32(0.35)
		if active {
			alpha = 1
		}
		c.Rounded(line, 1, group.color.WithAlpha(alpha))
	})
	text, database := ink, yellow
	if !active {
		text, database = mutedInk, mutedInk.WithAlpha(0.6)
	}
	chevron := text
	if active || hovered {
		chevron = group.color
	}
	heading.Children(func() {
		marker := ui.Slot().Size(3.5, 16).Shrink(0).Radius(2).Background(group.color)
		if !active {
			marker.Opacity(0.35)
		}
		if group.pinned {
			declarePin(11.2, text.WithAlpha(0.7))
		}
		icon := lucide.ChevronDown
		if folded {
			icon = lucide.ChevronRight
		}
		ui.Icon(icon).Size(14, 14).Color(chevron)
		if group.parent != nil {
			ui.Icon(lucide.Database).Size(14, 14).Color(database)
		} else {
			w.connectionLogo(group.tabs[0].place().ConnectionID, active)
		}
		label := ui.Text(group.label()).FontSize(11).Color(text).MarginBottom(1)
		if active {
			label.Bold()
		} else {
			label.Weight(gfx.WeightMedium)
		}
		if folded {
			ui.Row().MinWidth(16).Height(16).Shrink(0).PadX(4).Items(ui.Center).Justify(ui.Center).Radius(8).Background(group.color.WithAlpha(0.18)).
				Children(func() { ui.Text(strconv.Itoa(len(group.tabs))).FontSize(10).Color(text) })
		}
	})
	if group.parent == nil && w.ordersGroups() {
		strip.headings[id] = group
		heading.DragSource(&w.groupDrag.state).DropTarget(&w.groupDrag.state, nil, w.dropTabGroup)
		if w.groupDrag.state.Dragging() && w.groupDrag.state.Source() == id {
			heading.Opacity(0.4)
		}
	}
	ui.ContextMenu(heading, func(menu *ui.MenuItems) { w.tabGroupMenu(menu, pane, group) })
	if heading.Clicked() {
		ui.After(func() { strip.fold(group.id, !folded) })
	}
}

// connectionLogo is the logo of a connection's database, or without its colors.
func (w *workspace) connectionLogo(id string, colored bool) {
	databaseType := ""
	if connection := w.connection(id); connection != nil {
		databaseType = connection.brand()
	}
	if colored {
		brandImage(databaseType, 14)
	} else if picture := logo(databaseType, false); picture != nil {
		ui.Stack().Size(14, 14).Shrink(0).Opacity(0.7).Children(func() {
			ui.Icon(*picture).Absolute().Left(-2.45).Top(-2.45).Size(18.9, 18.9)
		})
	} else {
		ui.Icon(lucide.Database).Size(14, 14).Shrink(0).Color(mutedInk.WithAlpha(0.6))
	}
}

func (w *workspace) tabGroupMenu(menu *ui.MenuItems, pane *editorGroup, group *tabGroup) {
	menu.RowHeight(24)
	menu.FontSize(13)
	if group.parent == nil {
		if menu.Item(tr("Edit Tab Group")).Icon(lucide.Pencil).Clicked() {
			w.groupEditor.start(group)
		}
		if group.look != (tabGroupLook{}) && menu.Item(tr("Reset Tab Group")).Icon(lucide.RotateCcw).Clicked() {
			w.keepTabGroup(group.key, tabGroupLook{})
		}
		menu.Separator()
	}
	all := menu.Item(tr("Collapse All")).Icon(lucide.ChevronsDownUp).Clicked()
	if none := menu.Item(tr("Expand All")).Icon(lucide.ChevronsUpDown).Clicked(); all || none {
		for _, row := range w.tabRows(pane) {
			for _, entry := range row.entries {
				if entry.tab == nil {
					pane.strip.fold(entry.group.id, all)
				}
			}
		}
	}
	menu.Separator()
	others := slices.DeleteFunc(w.tabsOf(pane), func(tab tabPage) bool {
		return tab.head().pinned != group.pinned || slices.Contains(group.tabs, tab)
	})
	if menu.Item(tr("Close Other Tab Groups")).Icon(lucide.X).Disabled(len(others) == 0).Clicked() {
		w.closeTabs(others)
	}
	if menu.Item(tr("Close Tab Group")).Icon(lucide.X).Destructive().Clicked() {
		w.closeTabs(group.tabs)
	}
}

// keepTabGroup stores how a group looks, or that it looks as it would.
func (w *workspace) keepTabGroup(key string, look tabGroupLook) {
	w.keepLayout(func(l *layout) {
		groups := maps.Clone(l.TabGroups) // the one before may be on its way to the file
		if groups == nil {
			groups = map[string]tabGroupLook{}
		}
		if groups[key] = look; look == (tabGroupLook{}) {
			delete(groups, key)
		}
		l.TabGroups = groups
	})
}

// tabGroupEditor is the dialog for the name and the color of a tab group.
type tabGroupEditor struct {
	group *tabGroup // nil while it is closed
	name  ui.Field
	color string // "" is the group's own
}

func (e *tabGroupEditor) start(group *tabGroup) {
	*e = tabGroupEditor{group: group, color: group.look.Color}
	e.name.SetText(group.look.Name)
}

func (e *tabGroupEditor) declare(w *workspace) {
	group := e.group
	if group == nil {
		return
	}
	own := tabGroupColor(strings.SplitN(group.key, ":", 2)[1])
	if w.panes.layout.TabGrouping == byConnection {
		id := group.tabs[0].place().ConnectionID
		own = tabColor(w.connection(id), id)
	}
	shown, custom := parseColor(e.color)
	if !custom {
		shown = own
	}
	save, reset, cancel := false, false, false
	ui.Key("tab group editor")
	dismissed, closed := dialog{title: trf("Edit group: %s", group.name), marker: &shown, width: 400}.declare(func() {
		ui.Text(tr("Group name")).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
		field := ui.TextField(&e.name, tr("Group name"), group.name, ui.MaxLength(80)).MarginTop(6).FillWidth().Height(36).Focus(focusLook()).AutoFocus()
		save = field.Submitted()
		ui.Text(tr("Group color")).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).MarginTop(16)
		ui.Row().Gap(8).MarginTop(1).PadX(1).Children(func() {
			if declareColorChoice("Use default color", muted, own, e.color == "", func() { ui.Icon(lucide.RotateCcw).Size(14, 14).Color(mutedInk) }) {
				e.color = ""
			}
			for _, name := range tabGroupColors {
				color, _ := parseColor(name)
				ui.Key(name)
				if declareColorChoice(name, color, color, e.color == name, nil) {
					e.color = name
				}
			}
		})
	}, func() {
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		save = textButton(tr("Save"), primaryButton, nil).Clicked() || save
		if group.look != (tabGroupLook{}) {
			ui.Spacer()
			reset = textButton(trIn("tabs.resetGroup", "Reset"), quietButton, nil).Clicked()
		}
	})
	if save || reset {
		look := tabGroupLook{Name: strings.TrimSpace(e.name.Text()), Color: e.color}
		if reset {
			look = tabGroupLook{}
		}
		w.keepTabGroup(group.key, look)
	}
	if save || reset || cancel || dismissed || closed {
		e.group = nil
	}
}

// declareColorChoice is a round button of a color with a ring around the chosen one.
func declareColorChoice(label string, color, ringColor gfx.Color, chosen bool, face func()) bool {
	button := ui.ButtonBase(tr(label)).Size(28, 28).Shrink(0).Items(ui.Center).Justify(ui.Center).Tooltip(tr(label))
	button.Draw(func(d *ui.DrawContext) {
		r, c := d.Rect, d.Canvas
		if chosen {
			c.Rounded(r.Inset(gfx.All(-4)), r.Width/2+4, ringColor)
			c.Rounded(r.Inset(gfx.All(-2)), r.Width/2+2, raised)
		} else {
			c.Rounded(r.Inset(gfx.All(-1)), r.Width/2+1, ink.WithAlpha(0.18))
			c.Rounded(r, r.Width/2, paper)
		}
		c.Rounded(r.Inset(gfx.All(2)), r.Width/2-2, color)
	})
	if face != nil {
		button.Children(face)
	}
	return button.Clicked()
}
