package main

import (
	"cmp"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode"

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

// closedTab is what it takes to open a tab again.
type closedTab struct {
	name, sql, saved string
	savedID          string
	at               target
	data             bool
	index, number    int
}

// baseTitle is the name the tab has before it is told from others: the one it was
// given, or else its connection's.
func (tab *queryTab) baseTitle() string {
	if tab.title != "" {
		return tab.title
	}
	name := tab.at.ConnectionID
	if connection := tab.workspace.connection(name); connection != nil {
		name = connection.Name
	}
	if !tab.workspace.panes.layout.FullTabTitles {
		return name
	}
	scope := tab.at.Database
	if schema := tab.at.Schema; schema != "" && schema != scope {
		scope = strings.TrimPrefix(scope+"."+schema, ".")
	}
	return name + "@" + scope
}

// suffix is the number that tells the tab from others of the same name, or "".
func (tab *queryTab) suffix() string {
	if tab.number == 0 || tab.numbered != tab.baseTitle() {
		return ""
	}
	return strconv.Itoa(tab.number)
}

func (tab *queryTab) fullTitle() string {
	return strings.TrimSuffix(tab.baseTitle()+" "+tab.suffix(), " ")
}

// numberTabs numbers tabs of the same name as syncTabTitleNumbers does: a number is
// given when a name is first shared, stays until the tab closes, and is not used again
// while a higher one is open.
func numberTabs(tabs []*queryTab) {
	type kind struct {
		data bool
		name string
	}
	groups := map[kind][]*queryTab{}
	highest := map[kind]int{}
	for _, tab := range tabs {
		k := kind{tab.data, tab.baseTitle()}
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

// shownTabs are the tabs in the order of the tab bar.
func (w *workspace) shownTabs() []*queryTab {
	order := w.panes.layout.TabSort
	if order == manualOrder || order == "" {
		return w.tabs
	}
	shown := slices.Clone(w.tabs)
	slices.SortStableFunc(shown, func(a, b *queryTab) int {
		switch order {
		case sortByUse:
			return slices.Index(w.recent, b) - slices.Index(w.recent, a)
		case sortByTitle:
			return compareNatural(a.fullTitle(), b.fullTitle())
		}
		return a.id - b.id
	})
	return shown
}

// compareNatural orders text without regard to case, and runs of digits by value.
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
			return int(a[0]) - int(b[0])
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
func (w *workspace) activate(tab *queryTab) {
	w.active = slices.Index(w.tabs, tab)
	w.recent = append(slices.DeleteFunc(w.recent, func(other *queryTab) bool { return other == tab }), tab)
	w.tabStrip.reveal = tab
	w.settings.front = false
}

// insertTab opens tab at index and shows it.
func (w *workspace) insertTab(index int, tab *queryTab) {
	w.tabs = slices.Insert(w.tabs, min(index, len(w.tabs)), tab)
	numberTabs(w.tabs)
	w.activate(tab)
}

// removeTab closes tab without asking. The tab used before it is shown next.
func (w *workspace) removeTab(tab *queryTab) {
	index := slices.Index(w.tabs, tab)
	if index < 0 {
		return
	}
	shown := w.tab()
	tab.runs++ // a reply on its way is for nobody
	w.closed = append(w.closed, closedTab{tab.title, tab.editor.text(), tab.saved, tab.savedID, tab.at, tab.data, index, tab.number})
	w.tabs = slices.Delete(w.tabs, index, index+1)
	w.recent = slices.DeleteFunc(w.recent, func(other *queryTab) bool { return other == tab })
	numberTabs(w.tabs)
	if shown != tab {
		w.active = slices.Index(w.tabs, shown)
		return
	}
	w.active = -1
	if len(w.recent) > 0 {
		w.activate(w.recent[len(w.recent)-1])
	} else {
		w.noteOpenConnections() // the start page is next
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
func (w *workspace) closeTabs(tabs []*queryTab) {
	w.closing = slices.Clone(tabs)
	w.continueClosing()
}

func (w *workspace) unsavedClosing() []*queryTab {
	return slices.DeleteFunc(slices.Clone(w.closing), func(tab *queryTab) bool { return !tab.unsaved() })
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
func (w *workspace) discardClosing(tab *queryTab) {
	w.closing = slices.DeleteFunc(w.closing, func(other *queryTab) bool { return other == tab })
	w.removeTab(tab)
	w.continueClosing()
}

// saveClosing saves the SQL and the drafts of tab and goes on closing. A save that fails, or that
// the user takes back, leaves the tabs open.
func (w *workspace) saveClosing(tab *queryTab) {
	closing := w.closing
	w.closing = nil
	w.activate(tab)
	saveDrafts := func(saved bool) {
		if !saved {
			return
		}
		tab.saveDrafts(func(saved bool) {
			if saved {
				w.closeTabs(slices.DeleteFunc(closing, func(tab *queryTab) bool { return !slices.Contains(w.tabs, tab) }))
			}
		})
	}
	if tab.sqlChanged() {
		w.saveTab(tab, saveDrafts)
	} else {
		saveDrafts(true)
	}
}

func (w *workspace) closeOtherTabs(keep *queryTab) {
	w.closeTabs(slices.DeleteFunc(slices.Clone(w.tabs), func(tab *queryTab) bool { return tab == keep }))
	if len(w.closing) == 0 {
		w.activate(keep)
	}
}

func (w *workspace) reopenClosedTab() {
	if len(w.closed) == 0 {
		return
	}
	last := w.closed[len(w.closed)-1]
	w.closed = w.closed[:len(w.closed)-1]
	tab := w.newTab(last.name, last.at, last.sql)
	tab.saved, tab.savedID, tab.data = last.saved, last.savedID, last.data
	tab.results.init(tab)
	taken := slices.ContainsFunc(w.tabs, func(other *queryTab) bool {
		return other.number == last.number && other.baseTitle() == tab.baseTitle()
	})
	if !taken {
		tab.number, tab.numbered = last.number, tab.baseTitle()
	}
	w.insertTab(last.index, tab)
	if tab.data {
		tab.execute(last.sql)
	}
}

// duplicateTab opens a copy of tab beside it. The SQL of a copied query was never
// saved, so it counts as typed.
func (w *workspace) duplicateTab(tab *queryTab) {
	sql := tab.editor.text()
	copied := w.newTab(tab.title, tab.at, sql)
	copied.saved, copied.data = "", tab.data
	copied.results.init(copied)
	w.insertTab(slices.Index(w.tabs, tab)+1, copied)
	if copied.data {
		copied.saved = sql
		copied.execute(sql)
	}
}

// moveTab puts tab before or after another, as a drop does.
func (w *workspace) moveTab(tab, beside *queryTab, after bool) {
	if tab == beside {
		return
	}
	shown := w.tab()
	w.tabs = slices.DeleteFunc(w.tabs, func(other *queryTab) bool { return other == tab })
	index := slices.Index(w.tabs, beside)
	if after {
		index++
	}
	w.tabs = slices.Insert(w.tabs, index, tab)
	w.active = slices.Index(w.tabs, shown)
}

// stepTab shows the tab step places along the tab bar, around its ends.
func (w *workspace) stepTab(step int) {
	if shown := w.shownTabs(); len(shown) > 0 {
		index := slices.Index(shown, w.tab()) + step + len(shown)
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
