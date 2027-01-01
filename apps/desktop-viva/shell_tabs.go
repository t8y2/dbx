package main

import (
	"cmp"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/vivaui/viva/gfx"
)

// tabSort is the order the tab bar shows. Only the manual one can be dragged.
type tabSort string

const (
	manualOrder    tabSort = "manual"
	sortByCreation tabSort = "created-asc"
	sortByUse      tabSort = "recent-desc"
	sortByTitle    tabSort = "title-asc"
)

// closedTab is a tab to open again, where it was.
type closedTab struct {
	savedTab
	Index int `json:"indexInGroup"`
	// draft is SQL that is nowhere else and closed without a question.
	draft bool
	group *editorGroup
}

// maxClosedTabs is how many closed tabs can be opened again.
const maxClosedTabs = 30

// baseTitle is the name the tab was given, or else its connection's.
func (tab *queryTab) baseTitle() string {
	if tab.title != "" {
		return tab.title
	}
	name := tab.workspace.connectionName(tab.at.ConnectionID)
	if !tab.workspace.panes.layout.FullTabTitles {
		return name
	}
	scope := tab.at.Database
	if schema := tab.at.Schema; schema != "" && schema != scope {
		scope = strings.TrimPrefix(scope+"."+schema, ".")
	}
	return name + "@" + scope
}

// numberTabs numbers tabs of the same name as syncTabTitleNumbers does: a number is
// given when a name is first shared, stays until the tab closes, and is not used again
// while a higher one is open.
func numberTabs(tabs []tabPage) {
	type named struct {
		kind tabKind
		name string
	}
	groups := map[named][]*tabHead{}
	highest := map[named]int{}
	for _, page := range tabs {
		tab, k := page.head(), named{page.kind(), page.baseTitle()}
		if tab.numbered != k.name {
			tab.number, tab.numbered = 0, k.name
		}
		groups[k] = append(groups[k], tab)
		highest[k] = max(highest[k], tab.number)
	}
	for k, group := range groups {
		if len(group) < 2 && highest[k] == 0 {
			continue
		}
		for _, tab := range group {
			if tab.number == 0 {
				highest[k]++
				tab.number = highest[k]
			}
		}
	}
}

// sortTabs puts tabs in the order of the tab bar: by their tab groups, and within one as
// the user chose.
func (w *workspace) sortTabs(tabs []tabPage) []tabPage {
	order, grouping := w.panes.layout.TabSort, w.panes.layout.TabGrouping
	sorted := slices.Clone(tabs)
	slices.SortStableFunc(sorted, func(a, b tabPage) int {
		if grouping != noGrouping {
			left, right := w.groupKey(a), w.groupKey(b)
			if by := cmp.Or(w.groupRank(left)-w.groupRank(right), compareNatural(left, right), strings.Compare(left, right)); by != 0 {
				return by
			}
		}
		switch order {
		case sortByCreation:
			return a.head().id - b.head().id
		case sortByUse:
			return slices.Index(w.recent, b) - slices.Index(w.recent, a)
		case sortByTitle:
			return compareNatural(fullTitle(a), fullTitle(b))
		}
		return 0
	})
	return sorted
}

// shownTabs are the tabs that the tab bars show, from the first to the last.
func (w *workspace) shownTabs() (shown []tabPage) {
	for _, group := range w.groups {
		for _, row := range w.tabRows(group) {
			for _, entry := range row.entries {
				if entry.tab != nil && !group.strip.hidden(entry) {
					shown = append(shown, entry.tab)
				}
			}
		}
	}
	return shown
}

// compareNatural orders text without regard to case, and runs of digits by value: as
// natural_order in tree.rs, with punctuation before digits before letters.
func compareNatural(a, b string) int {
	a, b = strings.ToLower(a), strings.ToLower(b)
	for a != "" && b != "" {
		headA, headB := a[:digits(a)], b[:digits(b)]
		if headA != "" && headB != "" {
			x, y := strings.TrimLeft(headA, "0"), strings.TrimLeft(headB, "0")
			if order := cmp.Or(len(x)-len(y), strings.Compare(x, y)); order != 0 {
				return order
			}
			a, b = a[len(headA):], b[len(headB):]
			continue
		}
		if a[0] != b[0] {
			rank := func(c byte) int {
				switch {
				case c >= '0' && c <= '9':
					return 1
				case c >= 'a' || c >= utf8.RuneSelf:
					return 2
				}
				return 0
			}
			return cmp.Or(rank(a[0])-rank(b[0]), int(a[0])-int(b[0]))
		}
		a, b = a[1:], b[1:]
	}
	return len(a) - len(b)
}

func digits(text string) int {
	end := strings.IndexFunc(text, func(r rune) bool { return !unicode.IsDigit(r) || r > '9' })
	if end < 0 {
		return len(text)
	}
	return end
}

// activate shows tab and remembers it as the last one used.
func (w *workspace) activate(tab tabPage) {
	group := tab.head().group
	group.active, group.strip.reveal = tab, tab
	w.focusGroup(group)
	w.recentlyUsed(tab)
	w.unfoldFor(tab)
	if len(w.closing) == 0 && w.quit.allow == nil { // the question before closing has the keyboard
		w.keyboardLeaves = !tab.takeKeyboard()
	}
}

func (w *workspace) recentlyUsed(tab tabPage) {
	w.recent = append(slices.DeleteFunc(w.recent, func(other tabPage) bool { return other == tab }), tab)
	w.visits.record(tab)
}

// insertTab opens tab at index, in the group in use unless it is in one, and shows it.
func (w *workspace) insertTab(index int, tab tabPage) {
	w.addTab(index, tab)
	numberTabs(w.tabs)
	w.activate(tab)
}

// addTab takes a tab into the window. The pinned ones stay in front.
func (w *workspace) addTab(index int, tab tabPage) {
	if tab.head().group == nil {
		tab.head().group = w.group()
	}
	w.tabs = slices.Insert(w.tabs, min(index, len(w.tabs)), tab)
	w.pinnedFirst()
}

func (w *workspace) pinnedFirst() {
	slices.SortStableFunc(w.tabs, func(a, b tabPage) int {
		switch {
		case a.head().pinned == b.head().pinned:
			return 0
		case a.head().pinned:
			return -1
		}
		return 1
	})
}

func (w *workspace) pinTab(tab tabPage, pinned bool) {
	tab.head().pinned = pinned
	w.pinnedFirst()
}

// removeTab closes tab without asking. Its group shows the tab used before it, or else the
// one that takes its place.
func (w *workspace) removeTab(tab tabPage) {
	index, group := slices.Index(w.tabs, tab), tab.head().group
	if index < 0 {
		return
	}
	place := slices.Index(w.tabsOf(group), tab)
	tab.closed()
	w.closed = append(w.closed, closedTab{savedTab: saveTab(tab), Index: index, draft: tab.changed() && !tab.unsaved(), group: group})
	w.closed = w.closed[max(len(w.closed)-maxClosedTabs, 0):]
	w.tabs = slices.Delete(w.tabs, index, index+1)
	w.recent = slices.DeleteFunc(w.recent, func(other tabPage) bool { return other == tab })
	numberTabs(w.tabs)
	if group.active != tab {
		return
	}
	group.active = nil
	left := w.tabsOf(group)
	if len(left) == 0 {
		w.dropEmptyGroups()
		if next := w.page(); next != nil {
			w.activate(next)
		} else {
			w.noteOpenConnections() // the start page is next
		}
		return
	}
	next := left[min(place, len(left)-1)]
	for _, used := range w.recent {
		if used.head().group == group {
			next = used
		}
	}
	if group == w.group() {
		w.activate(next)
	} else {
		group.active = next
	}
}

// closeTab closes the tab at index, asking first when it has something to lose.
func (w *workspace) closeTab(index int) {
	if index >= 0 && index < len(w.tabs) {
		w.closeTabs(w.tabs[index : index+1])
	}
}

// closeTabs closes tabs, asking about each that has something to lose before any of
// them goes.
func (w *workspace) closeTabs(tabs []tabPage) {
	w.closing = slices.Clone(tabs)
	w.continueClosing()
}

func (w *workspace) unsavedClosing() []tabPage {
	if w.quit.allow != nil {
		return w.lostByQuitting()
	}
	return slices.DeleteFunc(slices.Clone(w.closing), func(tab tabPage) bool { return !tab.unsaved() })
}

func (w *workspace) continueClosing() {
	if unsaved := w.unsavedClosing(); len(unsaved) > 0 {
		w.activate(unsaved[0])
		return
	}
	for _, tab := range w.closing {
		w.removeTab(tab)
	}
	w.closing = nil
}

// discardClosing closes tab although it has something to lose, and goes on with the
// rest.
func (w *workspace) discardClosing(tab tabPage) {
	if w.quit.allow != nil {
		w.quit.dropped = append(w.quit.dropped, tab)
		w.continueQuitting()
		return
	}
	w.closing = slices.DeleteFunc(w.closing, func(other tabPage) bool { return other == tab })
	w.removeTab(tab)
	w.continueClosing()
}

// saveClosing saves what closing tab would lose and goes on closing. A save that fails, or
// that the user takes back, leaves the tabs open.
func (w *workspace) saveClosing(tab tabPage) {
	if w.quit.allow != nil {
		w.saveQuitting(tab)
		return
	}
	closing := w.closing
	w.closing = nil
	w.activate(tab)
	tab.save(func(saved bool) {
		if saved {
			w.closeTabs(slices.DeleteFunc(closing, func(tab tabPage) bool { return !slices.Contains(w.tabs, tab) }))
		}
	})
}

// closeOtherTabs closes the tabs beside keep: of its group, and pinned or not as it is.
func (w *workspace) closeOtherTabs(keep tabPage) {
	w.closeTabs(slices.DeleteFunc(w.tabsOf(keep.head().group), func(tab tabPage) bool {
		return tab == keep || tab.head().pinned != keep.head().pinned
	}))
	if len(w.closing) == 0 {
		w.activate(keep)
	}
}

// saveAllTabs saves the tabs with SQL that is nowhere else, one after the other, until one
// is not saved.
func (w *workspace) saveAllTabs() {
	shown := w.page()
	var next func(saved bool)
	next = func(saved bool) {
		index := slices.IndexFunc(w.tabs, holdsText)
		if saved && index >= 0 {
			w.activate(w.tabs[index])
			if query := w.tab(); query != nil {
				w.saveTab(query, next) // not the drafts of its results
			} else {
				w.tabs[index].save(next)
			}
		} else if slices.Contains(w.tabs, shown) {
			w.activate(shown)
		}
	}
	next(true)
}

// holdsText reports text of a tab that is nowhere else. Changes of a table are not text.
func holdsText(tab tabPage) bool { return tab.kind() != structureKind && tab.changed() }

func (w *workspace) reopenClosedTab() {
	if len(w.closed) == 0 {
		return
	}
	w.reopenTab(len(w.closed) - 1)
}

// reopenTab opens the closed tab at index again.
func (w *workspace) reopenTab(index int) {
	last := w.closed[index]
	w.closed = slices.Delete(w.closed, index, index+1)
	page := w.reopen(last.savedTab)
	if page == nil {
		return
	}
	taken := slices.ContainsFunc(w.tabs, func(other tabPage) bool {
		return other.head().number == last.number && other.baseTitle() == page.baseTitle()
	})
	if !taken {
		page.head().number, page.head().numbered = last.number, page.baseTitle()
	}
	if slices.Contains(w.groups, last.group) {
		page.head().group = last.group
	}
	w.insertTab(last.Index, page)
	page.load()
}

// duplicateTab opens a copy of tab beside it. The SQL of a copied query was never
// saved, so it counts as typed.
func (w *workspace) duplicateTab(tab tabPage) {
	saved := saveTab(tab)
	saved.SavedID, saved.Path, saved.Pinned = "", "", false
	if saved.Kind == queryKind {
		saved.Original = new(string)
	}
	if copied := w.reopen(saved); copied != nil {
		copied.head().group = tab.head().group
		w.insertTab(slices.Index(w.tabs, tab)+1, copied)
		copied.load()
	}
}

// moveTab puts tab before or after another, as a drop does.
func (w *workspace) moveTab(tab, beside tabPage, after bool) {
	if tab == beside {
		return
	}
	if group := beside.head().group; group != tab.head().group {
		w.moveToGroup(tab, group)
	}
	w.tabs = slices.DeleteFunc(w.tabs, func(other tabPage) bool { return other == tab })
	index := slices.Index(w.tabs, beside)
	if after {
		index++
	}
	w.tabs = slices.Insert(w.tabs, index, tab)
	w.pinnedFirst()
}

// renameTab gives a query a name of its own.
func (w *workspace) renameTab(tab tabPage, name string) {
	tab.head().title = name
	numberTabs(w.tabs)
}

// stepTab shows the tab step places along the tab bar, around its ends.
func (w *workspace) stepTab(step int) {
	if shown := w.shownTabs(); len(shown) > 0 {
		index := slices.Index(shown, w.page()) + step + len(shown)
		w.activate(shown[index%len(shown)])
	}
}

// tabColor is the color of a tab's connection: the one chosen for it, or one made from
// its ID as tabConnectionGeneratedColor does.
func tabColor(c *connection, id string) gfx.Color {
	if c != nil {
		if color, ok := parseColor(c.Color); ok {
			return color
		}
	}
	hash := uint32(2166136261)
	for _, r := range id {
		hash = (hash ^ uint32(r)) * 16777619
	}
	return hslColor(float64(hash%360), 0.68, 0.52)
}

func parseColor(text string) (gfx.Color, bool) {
	rgb, err := strconv.ParseUint(strings.TrimPrefix(text, "#"), 16, 32)
	if err != nil || len(text) != 7 || text[0] != '#' {
		return gfx.Color{}, false
	}
	return gfx.RGB24(uint32(rgb)), true
}

func hslColor(hue, saturation, lightness float64) gfx.Color {
	chroma := (1 - math.Abs(2*lightness-1)) * saturation
	x := chroma * (1 - math.Abs(math.Mod(hue/60, 2)-1))
	rgb := [6][3]float64{{chroma, x, 0}, {x, chroma, 0}, {0, chroma, x}, {0, x, chroma}, {x, 0, chroma}, {chroma, 0, x}}[int(hue/60)]
	channel := func(v float64) uint8 { return uint8(math.Round((v + lightness - chroma/2) * 255)) }
	return gfx.RGB(channel(rgb[0]), channel(rgb[1]), channel(rgb[2]))
}
