package main

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const redisKind tabKind = "redis"

// redisPage is the browser of the keys of a database, with what is about one key beside
// them. What it shows and how it behaves follows RedisKeyBrowser.vue.
type redisPage struct {
	serverPage
	keys    *keyList
	split   ui.SplitterState
	area    gfx.Rect
	seeking bool // the search takes the keyboard in the next paint
	drawn   bool

	stored string // what looked was read from
	looked redisLook

	viewer   keyViewer
	console  redisConsole
	pubsub   redisPubSub
	slow     redisSlowLog
	details  redisDetails
	transfer redisTransfer
	moving   bool // the menu of the selection is open
	side     redisSide
	create   newKeyDialog
	expiry   batchExpiry
	grid     keyGrid
	groups   groupingDialog
}

// The room of the keys, as shares of the page and in pixels.
const (
	keysShare           = 0.36
	keysMin, detailsMin = 360, 0.36
)

// openRedis shows the keys of a database.
func (w *workspace) openRedis(at target) *redisPage {
	return showPage(w, at, func() *redisPage {
		page := newRedisPage(w, at)
		page.seeking = true
		return page
	})
}

func newRedisPage(w *workspace, at target) *redisPage {
	page := &redisPage{serverPage: w.serverPage(at)}
	page.keys = newKeyList(page)
	page.viewer.page = page
	page.console = redisConsole{page: page, db: redisPlaceOf(at).DB}
	page.pubsub = newRedisPubSub(page)
	page.slow = redisSlowLog{page: page, count: "100"}
	page.keys.setScope(page.look().Filter)
	page.keys.compact = w.panes.layout.RedisCompact
	return page
}

// look is how the connection shows its keys.
func (p *redisPage) look() *redisLook {
	if connection := p.workspace.connection(p.at.ConnectionID); connection != nil && (p.stored != connection.Redis || p.stored == "") {
		p.stored, p.looked = connection.Redis, connection.redisLook()
	}
	return &p.looked
}

func (p *redisPage) readOnly() bool {
	connection := p.workspace.connection(p.at.ConnectionID)
	return connection != nil && connection.ReadOnly
}

func (*redisPage) kind() tabKind { return redisKind }

func (*redisPage) icon() (gfx.Icon, gfx.Color) { return lucide.Database, redisDatabaseInk }

func (p *redisPage) baseTitle() string {
	if p.title != "" {
		return p.title
	}
	label := redisLabel(p.at.Database, p.look().Aliases)
	if p.workspace.panes.layout.FullTabTitles {
		return p.workspace.connectionName(p.at.ConnectionID) + ":" + label
	}
	return label
}

// focusSearch searches the keys, or the text of a value that has the keyboard.
func (p *redisPage) focusSearch() {
	if text := &p.viewer.text; p.side == detailSide && text.focused {
		text.find.openFind()
		return
	}
	p.seeking = true
}
func (p *redisPage) takeKeyboard() bool { p.seeking = true; return true }
func (p *redisPage) load()              { p.asked = true; p.keys.load() }
func (p *redisPage) drafted() bool      { return p.viewer.changed() }
func (p *redisPage) unsaved() bool      { return p.drafted() }

func (p *redisPage) save(done func(bool))       { p.saveDrafts(done) }
func (p *redisPage) saveDrafts(done func(bool)) { p.viewer.saveAll(done) }

func (p *redisPage) discardDrafts() {
	if p.drafted() {
		p.viewer.discard()
	}
}

func (p *redisPage) closed() {
	p.keys.abandon()
	p.console.closed()
	p.pubsub.disconnect()
	p.transfer.stop()
}

// redisState is what comes back with the tab: the search, but none of the keys.
type redisState struct {
	Search     string        `json:"searchPattern,omitempty"`
	Mode       keySearch     `json:"searchMode,omitempty"`
	Fuzzy      bool          `json:"fuzzyKeySearch,omitempty"`
	Persistent bool          `json:"noExpiryOnly,omitempty"`
	Type       string        `json:"keyTypeFilter,omitempty"`
	Scope      string        `json:"defaultKeyFilter,omitempty"`
	Details    []redisDetail `json:"keyDetailTabs,omitempty"`
	Detail     string        `json:"activeKeyDetailTab,omitempty"`
}

func (p *redisPage) snapshot() savedTab {
	l := p.keys
	state, _ := json.Marshal(redisState{l.field.Text(), l.mode, l.fuzzy, l.persistent, l.kind, l.scope, p.details.tabs, p.details.active})
	return savedTab{State: state}
}

func (w *workspace) reopenRedis(saved savedTab) tabPage {
	var state redisState
	_ = json.Unmarshal(saved.State, &state) // a tab without a search is as good
	page := newRedisPage(w, saved.place())
	l := page.keys
	l.field.SetText(state.Search)
	if state.Mode == searchValues || state.Mode == searchBoth {
		l.mode = state.Mode
	}
	l.fuzzy, l.persistent, l.kind = state.Fuzzy, state.Persistent, state.Type
	if page.details.tabs = state.Details; page.details.has(state.Detail) {
		page.details.active = state.Detail
	}
	if state.Scope != "" {
		l.setScope(state.Scope)
	}
	return page
}

// redisFlushed empties the tabs of a database whose keys were all deleted.
func (w *workspace) redisFlushed(at target) {
	for _, tab := range w.tabs {
		if page, ok := tab.(*redisPage); ok && redisPlaceOf(page.at) == redisPlaceOf(at) {
			page.keys.empty()
			page.details.close(func(redisDetail) bool { return true })
		}
	}
}

// keyGone closes what is open about a key that is not there any more.
func (p *redisPage) keyGone(raw string) {
	p.details.close(func(tab redisDetail) bool { return tab.Raw == raw })
	if p.keys.selected == raw {
		p.keys.selected = ""
	}
	if p.viewer.raw == raw { // with what was edited of it: there is nothing to save that to
		p.viewer.open("")
	}
}

func (p *redisPage) stopSearch(id string) {
	w := p.workspace
	w.background.run(func() func() {
		_ = w.core.call("redis.stopSearch", connectionRef{id}, new(any)) // one that ended has nothing to stop
		return func() {}
	})
}

// remember puts a search first in the history of the database.
func (p *redisPage) remember(query string) {
	if query != "" {
		p.changeHistory(func(entries []string) []string { return append([]string{query}, without(entries, query)...) })
	}
}

func without(entries []string, entry string) []string {
	return slices.DeleteFunc(slices.Clone(entries), func(other string) bool { return strings.EqualFold(other, entry) })
}

func (p *redisPage) historyKey() string { return p.at.ConnectionID + "/" + p.at.Database }

func (p *redisPage) searchHistory() []string {
	return p.workspace.panes.layout.RedisSearches[p.historyKey()]
}

func (p *redisPage) changeHistory(change func(entries []string) []string) {
	before := p.searchHistory()
	entries := change(before)
	entries = entries[:min(len(entries), rememberedQueries)]
	if slices.Equal(before, entries) {
		return
	}
	p.workspace.keepLayout(func(l *layout) {
		all := map[string][]string{} // the one before can be on its way to the file
		for key, value := range l.RedisSearches {
			all[key] = value
		}
		if all[p.historyKey()] = entries; len(entries) == 0 {
			delete(all, p.historyKey())
		}
		l.RedisSearches = all
	})
}

func (p *redisPage) declare() {
	if !p.asked {
		p.load()
	}
	p.keys.followGrouping()
	p.keys.followText()
	ui.Key("redis")
	page := ui.Row().Fill().Background(paper)
	page.Draw(func(d *ui.DrawContext) { p.area = d.Rect })
	if p.area.Width > 0 && p.split.Pos == 0 {
		p.split.Pos = p.area.Width * keysShare
	}
	least := min(keysMin, p.area.Width*0.64)
	p.split.Pos = max(p.split.Pos, least)
	if ui.Shortcut(0, "f5") && !p.keys.busy() {
		p.keys.load()
	}
	page.Children(func() {
		ui.Column().Width(p.split.Pos).Shrink(0).FillHeight().Children(p.keys.declare)
		ui.SplitterBase(&p.split).Mins(least, p.area.Width*detailsMin).Label(tr("Resize keys")).SplitterThickness(1).Draw(func(d *ui.DrawContext) {
			line := hairline
			if d.State.Hovered || d.State.Pressed {
				line = primaryInk
			}
			d.Canvas.Fill(d.Rect, line)
		})
		ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(p.declareDetails)
	})
	p.create.declare(p)
	p.expiry.declare(p)
	p.grid.declare(p)
	p.groups.declare(p)
	p.transfer.declare(p)
	if p.area.Width == 0 {
		ui.Canvas().RequestFrame()
	}
}

// redisSide is what shows beside the keys.
type redisSide uint8

const (
	detailSide redisSide = iota
	consoleSide
	pubsubSide
	slowLogSide
)

func (p *redisPage) declareDetails() {
	p.viewer.show(p.details.follow(p.keys.selected))
	sides := []struct {
		name string
		icon gfx.Icon
	}{detailSide: {"Key detail", lucide.KeyRound}, consoleSide: {"Command line", lucide.SquareTerminal}, pubsubSide: {"Pub/Sub", lucide.Radio}, slowLogSide: {"Slow Log", lucide.Clock}}
	// Where the names do not fit beside each other, only the chosen tab keeps its own, and
	// where that does not fit either, none does, so that no name is cut.
	const icons, padding = 4*(16+14) + 3*4 + 4, 24
	room := p.area.Width - p.split.Pos - padding
	if p.side == consoleSide {
		room -= 56 // its two buttons at the right
	}
	needed, chosen := float32(icons), float32(icons)
	for i, side := range sides {
		name := 6 + ui.Canvas().TextWidthStyle(tr(side.name), gfx.TextStyle{Size: 12, Weight: gfx.WeightMedium})
		if needed += name; redisSide(i) == p.side {
			chosen += name
		}
	}
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().Height(28).Pad(2).Gap(4).Radius(8).Background(muted).Items(ui.Center).Children(func() {
			for i, side := range sides {
				button := ui.ButtonBase(tr(side.name)).Height(24).PadX(8).Gap(6).Shrink(1).MinWidth(0).Center().Radius(6).Focus(focusLook())
				tint := mutedInk
				if p.side == redisSide(i) {
					button.Background(paper).Shadow(gfx.ShadowSM)
					tint = ink
				}
				named := p.area.Width == 0 || room >= needed || room >= chosen && p.side == redisSide(i)
				if !named {
					button.Tooltip(tr(side.name))
				}
				button.Children(func() {
					ui.Icon(side.icon).Size(14, 14).Shrink(0).Color(tint)
					if named {
						ui.Text(tr(side.name)).FontSize(12).Weight(gfx.WeightMedium).Color(tint).Ellipsis()
					}
				})
				if button.Clicked() {
					ui.After(func() { p.showSide(redisSide(i)) })
				}
			}
		})
		if p.side == consoleSide {
			ui.Spacer()
			p.console.declareTools()
		}
	})
	ui.Key(fmt.Sprint("side", p.side))
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
		switch p.side {
		case consoleSide:
			p.console.declare()
		case pubsubSide:
			p.pubsub.declare()
		case slowLogSide:
			p.slow.declare()
		default:
			p.declareDetailTabs()
			p.viewer.declare()
		}
	})
}

func (p *redisPage) showSide(side redisSide) {
	switch p.side = side; side {
	case consoleSide:
		p.console.show()
	case slowLogSide:
		p.slow.show()
	}
}

// declareSmallNotice is what a part of the page shows in place of its content.
func declareSmallNotice(text string) {
	ui.Row().FillWidth().Basis(0).Grow(1).Pad(16).Center().Children(func() {
		ui.Wrap(text).FontSize(12).Color(mutedInk)
	})
}

// countChanged follows a change that this client made to the keys of a database.
func (p *redisPage) countChanged(change int) {
	if change != 0 {
		p.keys.total = uint64(max(int(p.keys.total)+change, 0))
		p.workspace.sidebar.redisCount(redisPlaceOf(p.at), nil, change)
	}
}
