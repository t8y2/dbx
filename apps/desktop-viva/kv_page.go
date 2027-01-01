package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const keysKind tabKind = "kv"

// keysPage is the browser of the keys of Consul, etcd or ZooKeeper: a tree, and beside it the value
// of one key and what the server has about it. It follows KvKeyBrowser.vue.
type keysPage struct {
	serverPage
	split   ui.SplitterState
	area    gfx.Rect
	seeking bool // the search takes the keyboard in the next paint

	typed, prefix string // the search as it is written, and the one that is shown
	keys          []keySummary
	roots         []*kvNode
	open          map[string]bool // by path
	filtered      bool            // the user may not see all keys
	more          string          // where the rest of the top begins
	revision      string          // all pages of etcd are of one state
	loading       bool
	adding        bool
	failure       string
	round         int // tells the reply of the last load from one it replaced

	selected string // the identity of the key
	path     string
	bytes    *keyValue
	reply    *keyReply
	reading  bool
	problem  string
	reads    int
	readAt   time.Time
	raw      bool // Base64 is shown as it is
	pretty   bool

	expires  bool // the server takes a time to live
	known    bool // whether it does
	follows  bool // the tree is read again now and then
	followed time.Duration

	editor  keyEditor
	naming  keyNaming
	history keyHistory
	removal *keyReply // asked about
	review  valueReview

	mode      string // what is shown of etcd
	finder    keyFinder
	watches   keyWatches
	leases    etcdLeases
	upkeep    etcdUpkeep
	transfer  keysTransfer
	question  redisQuestion
	picked    map[string]bool // the identities of the keys that are marked
	deleting  bool
	writing   bool // a file of keys
	exporting bool // the list of files is open
	consul    *consulKeys
}

const (
	keyPageSize   = 200
	keysFollowing = 5 * time.Second
)

// openKeys shows the keys of a connection.
func (w *workspace) openKeys(connectionID string) *keysPage {
	at := target{ConnectionID: connectionID}
	if w.databaseType(at) == "consul" {
		page := w.openConsul(connectionID)
		page.focusSearch()
		return page.keys
	}
	return showPage(w, at, func() *keysPage {
		page := w.keysPage(at)
		page.seeking = true
		return page
	})
}

func (w *workspace) keysPage(at target) *keysPage {
	return &keysPage{serverPage: w.serverPage(at), open: map[string]bool{}, picked: map[string]bool{}}
}

func (p *keysPage) kindOfServer() *connectionKind {
	if c := p.workspace.connection(p.at.ConnectionID); c != nil {
		if kind := kindOf(c.DatabaseType, c.DriverProfile); kind != nil {
			return kind
		}
	}
	return kindByProfile("etcd")
}

func (p *keysPage) isV2() bool {
	c := p.workspace.connection(p.at.ConnectionID)
	return c != nil && c.DriverProfile == etcdV2
}

func (*keysPage) kind() tabKind               { return keysKind }
func (*keysPage) icon() (gfx.Icon, gfx.Color) { return lucide.KeyRound, yellow }
func (p *keysPage) baseTitle() string {
	return cmp.Or(p.title, p.workspace.connectionName(p.at.ConnectionID)+":keys")
}
func (p *keysPage) focusSearch() {
	if p.shownMode() != keysMode {
		p.turnTo(findMode)
		return
	}
	p.seeking = true
}
func (p *keysPage) takeKeyboard() bool { p.seeking = true; return true }
func (p *keysPage) closed() {
	p.round++
	p.reads++
	p.leases.renews = false
	p.leases.stopRenewing()
	p.hangUp()
}

// hangUp ends what goes on at the server for this page.
func (p *keysPage) hangUp() {
	p.watches.stopAll()
	if p.finder.stop != nil {
		p.finder.stop()
	}
	p.transfer.forget()
}
func (p *keysPage) load() { p.asked = true; p.read(nil) }

type keysState struct {
	Prefix   string   `json:"prefix,omitempty"`
	Open     []string `json:"expanded,omitempty"`
	Selected string   `json:"selectedKey,omitempty"`
	Follows  bool     `json:"autoRefresh,omitempty"`
	Mode     string   `json:"mode,omitempty"`
	Query    string   `json:"searchQuery,omitempty"`
	Within   string   `json:"searchPrefix,omitempty"`
	Part     string   `json:"searchScope,omitempty"`
}

func (p *keysPage) snapshot() savedTab {
	open := slices.Sorted(maps.Keys(p.open))
	state := keysState{Prefix: p.prefix, Open: open[:min(len(open), 512)], Follows: p.follows, Mode: p.mode, Query: p.finder.query, Within: p.finder.prefix, Part: p.finder.part}
	if !p.bytes.binary() {
		state.Selected = p.path
	}
	data, _ := json.Marshal(state)
	return savedTab{State: data}
}

func (w *workspace) reopenKeys(saved savedTab) tabPage {
	var state keysState
	_ = json.Unmarshal(saved.State, &state) // a tab without these is as good
	page := w.keysPage(target{ConnectionID: saved.ConnectionID})
	page.takeState(state)
	return page
}

// takeState opens what an earlier run had open.
func (page *keysPage) takeState(state keysState) {
	page.typed, page.prefix, page.follows = state.Prefix, state.Prefix, state.Follows
	page.selected, page.path = state.Selected, state.Selected
	page.mode, page.finder = state.Mode, keyFinder{query: state.Query, prefix: state.Within, part: state.Part}
	for _, path := range state.Open {
		page.open[path] = true
	}
}

// search shows the keys that begin with what is written.
func (p *keysPage) search() {
	p.prefix, p.open = strings.TrimSpace(p.typed), map[string]bool{}
	clear(p.picked)
	p.choose(nil)
	p.read(nil)
}

// read lists the keys again and keeps what is open and selected. then runs once they are
// there.
func (p *keysPage) read(then func()) {
	w, id, prefix := p.workspace, p.at.ConnectionID, p.prefix
	p.round++
	round, server := p.round, p.server()
	ask := server.expiry && !p.known
	open := slices.Sorted(maps.Keys(p.open)) // what is above comes before what is in it
	p.loading, p.adding, p.failure = true, false, ""
	w.background.run(func() func() {
		var listing keyListing
		var roots []*kvNode
		var err error
		if server.levels {
			listing, roots, err = w.core.readLevels(id, server, server.clean(prefix), open)
		} else if listing, err = w.core.listKeys(id, prefix, "", "", keyPageSize); err == nil {
			roots = kvTree(listing.Keys)
		}
		expires := false
		if ask && err == nil {
			_ = w.core.keys("supportsTtl", id, nil, &expires) // an old agent does not answer
		}
		var access keysAccess
		refused := err
		if server.roles && err == nil {
			refused = w.core.call("etcd.access", map[string]any{"connectionId": id}, &access)
		}
		return func() {
			if server.roles {
				w.learnAccess(id, access, refused)
			}
			if p.round != round {
				return
			}
			p.loading = false
			if p.mode == leasesMode && !p.leases.busy && p.leases.list == nil {
				p.readLeases() // the tab was open when the client was closed
			}
			if p.mode == upkeepMode && p.upkeep.status == nil {
				p.readUpkeep()
			}
			if ask && err == nil {
				p.expires, p.known = expires, true
			}
			w.noteOpenConnections()
			if err != nil {
				p.failure, p.roots, p.keys = err.Error(), nil, nil
				return
			}
			p.keys, p.roots, p.more, p.revision, p.filtered = listing.Keys, roots, given(listing.More), given(listing.Revision), listing.Filtered
			p.keepPicked()
			if server.levels && !server.isTop(server.clean(prefix)) && len(roots) > 0 {
				p.open[roots[0].path] = true
			}
			if p.selected != "" {
				p.fetch()
			}
			if then != nil {
				then()
			}
		}
	})
}

func given(text *string) string {
	if text == nil {
		return ""
	}
	return *text
}

// readLevels reads what is below a path, and in those of open.
func (core *coreSession) readLevels(id string, server *keyServer, path string, open []string) (keyListing, []*kvNode, error) {
	listing, err := core.listKeys(id, path, "", "", keyPageSize)
	if err != nil {
		return listing, nil, err
	}
	roots := server.nodes(listing)
	switch {
	case server.isTop(path):
	case server.folders:
		// The server leaves out the key that is called so itself.
		if own, err := core.readKey(id, path, nil); err == nil && own.Found {
			roots = append([]*kvNode{{path: path, label: path, key: own.summary(path)}}, roots...)
		}
		if len(roots) == 1 && roots[0].branch {
			open = append(open, roots[0].path)
		}
		for _, root := range roots {
			root.label = root.path // what is above it does not show
		}
	default:
		own, err := core.readKey(id, path, nil)
		if err != nil {
			return listing, nil, err
		}
		if !own.Found {
			return keyListing{}, nil, nil
		}
		root := &kvNode{path: path, label: path, key: own.summary(path), children: roots, loaded: true, branch: len(roots) > 0, more: given(listing.More)}
		roots, listing.More = []*kvNode{root}, nil
	}
	for _, each := range open {
		node := findKey(roots, func(n *kvNode) bool { return n.path == each })
		if node == nil || !node.branch || node.loaded {
			continue
		}
		if inside, err := core.readInside(id, server, each, ""); err == nil { // else it can be opened again
			node.fill(server, inside, false)
			listing.Filtered = listing.Filtered || inside.Filtered
		}
	}
	return listing, roots, nil
}

// inside is the next page of what is in a branch.
type inside struct {
	keyListing
	own *keySummary // the folder, when it is a key too
}

func (core *coreSession) readInside(id string, server *keyServer, path, more string) (found inside, err error) {
	if found.keyListing, err = core.listKeys(id, path, more, "", keyPageSize); err != nil || !server.folders || more != "" {
		return found, err
	}
	if own, err := core.readKey(id, path, nil); err == nil && own.Found { // else it shows as a folder
		found.own = own.summary(path)
	}
	return found, nil
}

// fill gives a branch what was read. An empty folder is no branch any more, unless there are
// keys the user may not see.
func (n *kvNode) fill(server *keyServer, found inside, adds bool) {
	if !adds {
		n.children = nil
		if found.own != nil {
			n.key = found.own
		}
	}
	n.children = append(n.children, server.nodes(found.keyListing)...)
	n.loaded, n.more, n.branch = true, given(found.More), len(n.children) > 0 || found.Filtered
}

// toggle opens a branch or closes it.
func (p *keysPage) toggle(node *kvNode) {
	if p.open[node.path] {
		delete(p.open, node.path)
		return
	}
	p.open[node.path] = true
	if !node.loaded {
		p.readInto(node)
	}
}

// readInto reads the next children of a node.
func (p *keysPage) readInto(node *kvNode) {
	if node.loading {
		return
	}
	node.loading = true
	w, id, path, more, round, server := p.workspace, p.at.ConnectionID, node.path, node.more, p.round, p.server()
	w.background.run(func() func() {
		found, err := w.core.readInside(id, server, path, more)
		return func() {
			if node.loading = false; p.round != round {
				return
			}
			if err != nil {
				delete(p.open, path)
				w.report(err)
				return
			}
			node.fill(server, found, more != "")
			p.filtered = p.filtered || found.Filtered
		}
	})
}

// readMore adds the next page at the top.
func (p *keysPage) readMore() {
	if p.adding || p.more == "" {
		return
	}
	p.adding = true
	w, id, more, revision, round, server := p.workspace, p.at.ConnectionID, p.more, p.revision, p.round, p.server()
	prefix := p.prefix
	if server.levels {
		prefix, revision = server.clean(prefix), ""
	}
	w.background.run(func() func() {
		listing, err := w.core.listKeys(id, prefix, more, revision, keyPageSize)
		return func() {
			if p.round != round {
				return
			}
			if p.adding = false; err != nil {
				w.report(err)
				return
			}
			p.more = given(listing.More)
			if server.levels {
				p.roots = append(p.roots, server.nodes(listing)...)
				return
			}
			for _, key := range listing.Keys {
				if !slices.ContainsFunc(p.keys, func(k keySummary) bool { return k.identity() == key.identity() }) {
					p.keys = append(p.keys, key)
				}
			}
			p.roots = kvTree(p.keys)
			tally(p.roots, p.picked)
		}
	})
}

// choose selects a key and reads it, or selects none.
func (p *keysPage) choose(key *keySummary) {
	p.reads++
	p.reply, p.problem, p.reading, p.raw, p.pretty = nil, "", false, false, false
	if key == nil {
		p.selected, p.path, p.bytes = "", "", nil
		return
	}
	p.selected, p.path, p.bytes = key.identity(), key.Key, key.Bytes
	p.fetch()
}

// fetch reads the selected key.
func (p *keysPage) fetch() {
	p.reads++
	w, id, path, bytes, reads := p.workspace, p.at.ConnectionID, p.path, p.bytes, p.reads
	p.reading = true
	w.background.run(func() func() {
		reply, err := w.core.readKey(id, path, bytes)
		return func() {
			if p.reads != reads {
				return
			}
			p.reading, p.problem, p.readAt = false, "", time.Now()
			if err != nil {
				p.problem, p.reply = err.Error(), nil
				return
			}
			p.reply = &reply
			if reply.Bytes != nil {
				p.bytes = reply.Bytes
			}
		}
	})
}

func (p *keysPage) declare() {
	if !p.asked {
		p.load()
	}
	p.follow()
	ui.Key("keys")
	page := ui.Column().Fill().Background(paper)
	page.Draw(func(d *ui.DrawContext) { p.area = d.Rect })
	if p.area.Width > 0 && p.split.Pos == 0 {
		p.split.Pos = p.area.Width * 0.38
	}
	if ui.Shortcut(0, "f5") && !p.loading {
		switch p.shownMode() {
		case findMode:
			p.find()
		case leasesMode:
			p.readLeases()
		case upkeepMode:
			p.readUpkeep()
		default:
			p.read(nil)
		}
	}
	page.Children(func() {
		if p.server().marks {
			p.declareBar()
		}
		switch p.shownMode() {
		case findMode:
			p.declareFinder()
			return
		case watchMode:
			p.declareWatches()
			return
		case leasesMode:
			p.declareLeases()
			return
		case upkeepMode:
			p.declareUpkeep()
			return
		}
		p.declareTools()
		if p.filtered {
			ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Background(amber500.WithAlpha(0.1)).DrawOver(drawLowerEdge).Children(func() {
				ui.Wrap(tr("Some Consul KV keys are hidden by ACL policies.")).FontSize(12).Color(amberStrong).FillWidth()
			})
		}
		ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
			ui.Column().Width(p.split.Pos).Shrink(0).FillHeight().Children(p.declareTree)
			ui.SplitterBase(&p.split).Mins(p.area.Width*0.2, p.area.Width*0.3).Label(tr("Resize keys")).SplitterThickness(1).Draw(func(d *ui.DrawContext) {
				line := hairline
				if d.State.Hovered || d.State.Pressed {
					line = primaryInk
				}
				d.Canvas.Fill(d.Rect, line)
			})
			ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(p.declareKey)
		})
	})
	p.declareDialogs()
	if p.area.Width == 0 {
		ui.Canvas().RequestFrame()
	}
}

// follow reads the tree again when the user wants to see what others change.
func (p *keysPage) follow() {
	if !p.follows {
		return
	}
	now := ui.Canvas().Now()
	if p.followed == 0 || p.loading || p.editor.open || p.removal != nil {
		p.followed = now
	}
	if now-p.followed >= keysFollowing {
		p.followed = now
		p.read(nil)
	}
	ui.Canvas().RequestFrameIn(keysFollowing - (now - p.followed))
}

func (p *keysPage) declareTools() {
	words := p.words()
	ui.Flow().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		field := ui.TextField(&p.typed, tr(words.search), tr(words.search)).Icon(lucide.Search).Basis(200).Grow(1).MinWidth(0).Height(32)
		if p.seeking {
			p.seeking = false
			ui.Canvas().RequestFocus(field.N().ID)
		}
		if field.Submitted() {
			p.search()
		}
		if len(p.picked) > 0 {
			if keysButton("Select all", nil).Clicked() {
				ui.After(p.pickAll)
			}
			if keysButton("Clear", nil).Clicked() {
				ui.After(p.pickNone)
			}
		}
		if enabled(compactButton("Refresh", &lucide.RefreshCw), !p.loading).Clicked() {
			p.read(nil)
		}
		add := compactButton
		if p.consul != nil {
			add = func(label string, icon *gfx.Icon) ui.Box { return textButton(label, primaryButton, icon) }
		}
		if enabled(add(words.add, &lucide.Plus), !p.readOnly()).Clicked() {
			p.create(p.prefix)
		}
		if p.consul != nil {
			p.consul.declareTools()
		}
		if p.server().isTree() {
			auto := compactButton("Auto refresh", &lucide.RefreshCw)
			if p.follows {
				auto.Border(1, primaryInk).Background(primaryInk.WithAlpha(0.08))
			}
			if auto.Clicked() {
				p.follows, p.followed = !p.follows, 0
			}
		}
	})
}

func (p *keysPage) declareTree() {
	words := p.words()
	switch {
	case p.loading && p.roots == nil:
		declareNotice(tr(words.loading), mutedInk, true)
		return
	case p.failure != "":
		ui.Scroll().Fill().Pad(16).Children(func() { ui.Wrap(p.failure).FontSize(12).LineHeight(20).Color(danger).FillWidth() })
		return
	case len(p.roots) == 0:
		declareNotice(tr(words.empty), mutedInk, false)
		return
	}
	rows := kvRows(p.roots, p.open, 0)
	ui.Scroll().Lazy().Fill().PadY(4).Children(func() {
		for i := range rows {
			p.declareRow(&rows[i])
		}
		if p.more != "" {
			ui.Key("more")
			p.declareMore(0, p.adding, p.readMore)
		}
	})
}

func (p *keysPage) declareMore(depth int, busy bool, load func()) {
	ui.Row().FillWidth().Height(36).Shrink(0).PadLeft(8 + 18*float32(depth)).Items(ui.Center).Children(func() {
		if enabled(compactButton("Load more", nil), !busy).Clicked() {
			ui.After(load)
		}
	})
}

func (p *keysPage) declareRow(row *kvRow) {
	node := row.node
	if node == nil {
		ui.Key("more " + row.parent.path)
		p.declareMore(row.depth, row.parent.loading, func() { p.readInto(row.parent) })
		return
	}
	ui.Key(node.identity())
	line := ui.Row().FillWidth().Height(28).Shrink(0).PadLeft(8 + 18*float32(row.depth)).Gap(4).Items(ui.Center)
	line.Children(func() {
		if p.server().marks {
			on := node.keys > 0 && node.marked == node.keys
			if ui.Checkbox(&on, node.label).Size(14, 14).Shrink(0).Mixed(node.marked > 0 && node.marked < node.keys).Changed() {
				ui.After(func() { p.pick(node) })
			}
		}
		p.declareNode(node)
	})
}

func (p *keysPage) declareNode(node *kvNode) {
	button := ui.ButtonBase(node.label).Basis(0).Grow(1).MinWidth(0).FillHeight().PadLeft(4).PadRight(8).Radius(4).Gap(6).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
	chosen := node.key != nil && node.key.identity() == p.selected
	if chosen {
		button.Background(accent)
	} else {
		button.Hover(ui.Look{}.Background(muted))
	}
	button.Children(func() {
		icon, tint := lucide.KeyRound, yellow
		if node.branch {
			arrow := lucide.ChevronRight
			if icon = lucide.FolderClosed; p.open[node.path] {
				arrow, icon = lucide.ChevronDown, lucide.FolderOpen
			}
			if tint = amber500; node.loading {
				ui.Spinner().Size(14, 14).Shrink(0)
			} else {
				ui.Icon(arrow).Size(14, 14).Shrink(0).Color(mutedInk)
			}
		} else {
			ui.Slot().Size(14, 14).Shrink(0)
		}
		ui.Icon(icon).Size(14, 14).Shrink(0).Color(tint)
		if node.branch && node.key != nil {
			ui.Icon(lucide.KeyRound).Size(12, 12).Shrink(0).Color(yellow)
		}
		ui.Text(node.label).FontSize(12).Mono().Color(ink).Ellipsis()
	})
	if button.Clicked() {
		again := button.DoubleClicked()
		ui.After(func() {
			if node.branch && !again {
				p.toggle(node)
			}
			if node.key != nil && node.key.identity() != p.selected {
				p.choose(node.key)
			} else if again && !node.branch {
				p.edit()
			}
		})
	}
	p.declareMenu(button, node)
}

func (p *keysPage) declareMenu(row ui.Box, node *kvNode) {
	ui.ContextMenu(row, func(menu *ui.MenuItems) {
		server := p.server()
		menu.RowHeight(24)
		menu.FontSize(13)
		if menu.Item(tr("Add")).Icon(lucide.Plus).Disabled(p.readOnly()).Clicked() {
			ui.After(func() { p.create(node.path) })
		}
		with := func(act func()) { // the key it is about has to be read first
			ui.After(func() { p.withKey(node.key, act) })
		}
		if node.key != nil {
			writable := p.canWrite(node.key.Key, node.key.Bytes)
			if menu.Item(tr("Edit")).Icon(lucide.Pencil).Disabled(!writable).Clicked() {
				with(p.edit)
			}
			if server.renames && menu.Item(tr("Rename")).Icon(lucide.Pencil).Disabled(!writable).Clicked() {
				with(p.rename)
			}
			if menu.Item(tr("Clone")).Icon(lucide.Copy).Disabled(p.readOnly()).Clicked() {
				if server.copies {
					with(p.copyAs)
				} else {
					with(p.clone)
				}
			}
			if menu.Item(tr("Copy key")).Icon(lucide.Copy).Clicked() {
				p.workspace.copyText(node.key.Key)
			}
			if p.keepsHistory() && menu.Item(tr("History")).Icon(lucide.Clock3).Clicked() {
				with(p.showHistory)
			}
			if server.watches && menu.Item(tr("Watch")).Icon(lucide.Activity).Clicked() {
				ui.After(func() { p.openWatchForm(nil, node.key.Key, false) })
			}
			if p.consul != nil && menu.Item(tr("Watch")).Icon(lucide.Activity).Clicked() {
				ui.After(func() { p.consul.watch(node.key.Key) })
			}
			if (p.consul == nil || !node.branch) && menu.Item(tr("Export")).Icon(lucide.Download).Clicked() {
				with(p.export)
			}
			menu.Separator()
			if menu.Item(tr("Delete")).Icon(lucide.Trash2).Destructive().Disabled(!writable).Clicked() {
				with(p.askRemoval)
			}
		} else if server.marks {
			if server.watches && menu.Item(tr("Watch")).Icon(lucide.Activity).Clicked() {
				ui.After(func() { p.openWatchForm(nil, node.path+"/", true) })
			}
			if menu.Item(tr("Export")).Icon(lucide.Download).Clicked() {
				ui.After(func() { p.saveBranch(node.path) })
			}
		}
		if p.consul != nil && node.branch {
			p.consul.branchItems(menu, node.path)
		}
	})
}

// withKey selects a key and acts on it once it was read.
func (p *keysPage) withKey(key *keySummary, act func()) {
	if p.selected == key.identity() && p.reply != nil && p.reply.Found {
		act()
		return
	}
	p.choose(key)
	w, id, path, bytes, reads := p.workspace, p.at.ConnectionID, p.path, p.bytes, p.reads
	w.background.run(func() func() {
		reply, err := w.core.readKey(id, path, bytes)
		return func() {
			if p.reads != reads || err != nil || !reply.Found {
				return // the page says what is wrong
			}
			p.reads++
			p.reply, p.reading, p.readAt = &reply, false, time.Now()
			act()
		}
	})
}

func (p *keysPage) keepsHistory() bool { return p.server().history }

// left is the time a key has, which the server counted when it was read.
func (p *keysPage) left() (seconds int64, ok bool) {
	if p.reply == nil || p.reply.Facts == nil || p.reply.Facts.TTL == nil || p.reply.Facts.lease() == "" {
		return 0, false
	}
	return max(*p.reply.Facts.TTL-int64(time.Since(p.readAt)/time.Second), 0), true
}

func (p *keysPage) declareKey() {
	words := p.words()
	if p.selected == "" {
		declareNotice(tr(words.choose), mutedInk, false)
		return
	}
	ui.Key(p.selected)
	ui.Row().FillWidth().Shrink(0).PadX(16).PadY(10).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(6).Children(func() {
			ui.Text(p.path).FontSize(13).Mono().Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			if p.reply != nil && p.reply.Facts != nil {
				ui.Flow().Gap(6).Children(p.declareBadges)
			}
		})
		ready := p.reply != nil && p.reply.Found
		ui.Row().Shrink(0).Gap(8).Children(func() {
			if p.keepsHistory() && enabled(compactButton("History", &lucide.Clock3), ready).Clicked() {
				ui.After(p.showHistory)
			}
			if p.consul != nil {
				p.consul.declareWatchButton(p.path)
			}
			edit := enabled(compactButton("Edit", nil), ready && p.editable())
			if ready && !p.server().binary && p.reply.Value.binary() {
				edit.Tooltip(tr("Base64 values are read-only in this version."))
			}
			if edit.Clicked() {
				ui.After(p.edit)
			}
			if enabled(compactButton("Delete", &lucide.Trash2), ready && p.canWrite(p.path, p.bytes) && !p.locked()).Clicked() {
				ui.After(p.askRemoval)
			}
		})
	})
	switch {
	case p.reply == nil && p.reading:
		declareNotice(tr("Loading value..."), mutedInk, true)
	case p.problem != "":
		ui.Scroll().Fill().Pad(16).Children(func() { ui.Wrap(p.problem).FontSize(12).LineHeight(20).Color(danger).FillWidth() })
	case p.reply != nil && !p.reply.Found:
		declareNotice(tr(words.missing), mutedInk, false)
	case p.reply != nil:
		p.declareValue()
	}
	if left, ok := p.left(); ok {
		if left == 0 && !p.reading && !p.loading && time.Since(p.readAt) >= time.Second {
			p.read(nil) // the server lets it go in a moment, and it is in the list too
		}
		ui.Canvas().RequestFrameIn(time.Second)
	}
}

func factText[T any](value *T) string {
	if value == nil {
		return "-"
	}
	return fmt.Sprint(*value)
}

func (p *keysPage) declareBadges() {
	facts := p.reply.Facts
	if p.consul != nil {
		declareConsulBadges(facts)
		return
	}
	size, modified := facts.Size, factText(facts.Modified)
	if p.server().facts != nil {
		if size = cmpOr(facts.Size, facts.Length); facts.Modified == nil {
			modified = factText(facts.MZxid)
		}
	}
	badges := []string{"rev " + modified, "ver " + factText(facts.Version), "lease " + factText(facts.Lease)}
	if left, ok := p.left(); ok {
		badges = append(badges, fmt.Sprintf("TTL %ds", left))
	}
	for _, text := range append(badges, factText(size)+" B") {
		ui.Row().Height(20).PadX(7).Items(ui.Center).Radius(10).Border(1, hairline).Children(func() {
			ui.Text(text).FontSize(11).Color(ink)
		})
	}
}

func cmpOr[T any](values ...*T) *T {
	for _, value := range values {
		if value != nil {
			return value
		}
	}
	return nil
}

func (p *keysPage) declareValue() {
	value := p.reply.Value
	text, lossy, ok := value.readable()
	if value.binary() && (p.raw || !ok) {
		text = value.Data
	}
	laid, isJSON := prettyKey(text)
	if p.pretty && isJSON {
		text = laid
	}
	ui.Scroll().Fill().Pad(16).Children(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			if p.locked() {
				p.declareLock()
			}
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(tr("Value")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
				if value.binary() {
					for _, raw := range []bool{false, true} {
						name := "UTF-8"
						if raw {
							name = "Base64"
						}
						if enabled(choiceButton(name, p.raw == raw || raw && !ok), raw || ok).Clicked() {
							p.raw = raw
						}
					}
				}
				ui.Spacer()
				if isJSON && enabled(compactButton("Pretty", nil), !p.pretty).Clicked() {
					p.pretty = true
				}
				if glyphButton("Copy", 28, lucide.Copy, 14).Clicked() {
					p.workspace.copyText(text)
				}
			})
			ui.Column().FillWidth().Pad(12).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
				ui.Wrap(text).FontSize(12).LineHeight(20).Mono().Color(ink).FillWidth()
			})
			if value.binary() && !p.raw && lossy {
				hint(tr("Invalid UTF-8 bytes are shown as replacement characters (�). The original Base64 value is unchanged."))
			} else if !ok {
				hint(tr("The Base64 value is invalid, so the original value is shown."))
			}
			if facts := p.server().facts; facts != nil && p.reply.Facts != nil {
				ui.Text(tr(p.server().about)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
				ui.Column().FillWidth().Radius(6).Border(1, hairline).Children(func() {
					for i, row := range facts(p.reply.Facts) {
						ui.Key(row.name)
						line := ui.Row().FillWidth().Height(28).PadX(12).Items(ui.Center)
						if i%2 == 1 {
							line.Background(muted.WithAlpha(muted.Alpha * 0.3))
						}
						line.Children(func() {
							ui.Text(row.name).FontSize(12).Color(mutedInk).Width(140).Shrink(0)
							ui.Text(row.value).FontSize(12).Mono().Color(ink).Ellipsis()
						})
					}
				})
			}
		})
	})
}

// znode are the facts that ZooKeeper has about a node, by the names it gives them.
func (f *keyFacts) znode() []keyFact {
	hex := func(value *int64) string {
		if value == nil {
			return "-"
		}
		return fmt.Sprintf("0x%x", *value)
	}
	date := func(value *int64) string {
		if value == nil {
			return "-"
		}
		return time.UnixMilli(*value).Format(time.DateTime)
	}
	return []keyFact{
		{"ephemeralOwner", hex(f.Owner)}, {"mtime", date(f.MTime)}, {"ctime", date(f.CTime)}, {"mZxid", hex(f.MZxid)},
		{"pZxid", hex(f.PZxid)}, {"cZxid", hex(f.CZxid)}, {"dataLength", factText(f.Length)}, {"numChildren", factText(f.ChildrenNum)},
		{"dataVersion", factText(f.Version)}, {"aclVersion", factText(f.AVersion)}, {"cVersion", factText(f.CVersion)},
	}
}

// editable reports whether the value can be changed here. The web client has Base64 of
// ZooKeeper to read only.
func (p *keysPage) editable() bool {
	return p.canWrite(p.path, p.bytes) && !p.locked() && (p.server().binary || !p.reply.Value.binary())
}

func (p *keysPage) export() {
	w, server := p.workspace, p.server()
	name := p.path[strings.LastIndex(strings.TrimRight(p.path, "/"), "/")+1:]
	path, err := app.SaveFile(app.SaveFileOptions{SuggestedName: cmp.Or(strings.Trim(name, "/"), "key") + server.ending, DefaultExtension: "json"})
	if _, ok := w.picked([]string{path}, err); !ok || path == "" {
		return
	}
	data := keyBundle(server.file, time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), p.path, p.reply)
	w.background.run(func() func() {
		err := os.WriteFile(path, data, 0o600)
		return func() { w.report(err) }
	})
}
