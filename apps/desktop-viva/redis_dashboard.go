package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const redisDashboardKind tabKind = "redis-dashboard"

// redisDashboard shows what a server says about itself. It follows RedisDashboard.vue.
type redisDashboard struct {
	serverPage
	nodes    []string // the masters of a cluster
	node     string
	info     []infoSection
	answered bool
	loading  bool
	failure  string
	loads    int // tells the reply of the last load from one it replaced
	query    string
	folded   []string // the sections that are closed; nil before the first answer
	every    int      // seconds, or zero to read only when asked
	clock    pageClock
}

type infoSection struct {
	name    string
	entries [][2]string
}

// parseRedisInfo reads the answer of INFO.
func parseRedisInfo(text string) (sections []infoSection) {
	for line := range strings.SplitSeq(text, "\n") {
		line = strings.TrimSuffix(line, "\r")
		if name, ok := strings.CutPrefix(line, "# "); ok {
			sections = append(sections, infoSection{name: strings.TrimSpace(name)})
		} else if key, value, ok := strings.Cut(line, ":"); ok && len(sections) > 0 {
			last := &sections[len(sections)-1]
			last.entries = append(last.entries, [2]string{key, value})
		}
	}
	return sections
}

func (w *workspace) openRedisDashboard(connectionID string) {
	at := target{ConnectionID: connectionID}
	showPage(w, at, func() *redisDashboard { return &redisDashboard{serverPage: w.serverPage(at)} })
}

func (*redisDashboard) kind() tabKind               { return redisDashboardKind }
func (*redisDashboard) icon() (gfx.Icon, gfx.Color) { return lucide.Info, blue500 }
func (p *redisDashboard) load()                     { p.read(false) }
func (p *redisDashboard) closed()                   { p.loads++ }
func (p *redisDashboard) baseTitle() string {
	return cmp.Or(p.title, p.workspace.connectionName(p.at.ConnectionID)+" - Instance Info")
}

// redisDashboardState is what the user chose, which comes back with the tab.
type redisDashboardState struct {
	Node   string   `json:"selectedNodeAddress,omitempty"`
	Query  string   `json:"searchQuery,omitempty"`
	Folded []string `json:"collapsedSections"`
	Every  int      `json:"autoRefreshInterval,omitempty"`
}

func (p *redisDashboard) snapshot() savedTab {
	state, _ := json.Marshal(redisDashboardState{p.node, p.query, p.folded, p.every})
	return savedTab{State: state}
}

func (w *workspace) reopenRedisDashboard(saved savedTab) tabPage {
	var state redisDashboardState
	_ = json.Unmarshal(saved.State, &state) // a tab without a choice is as good
	page := &redisDashboard{serverPage: w.serverPage(saved.place()), node: state.Node, query: state.Query, folded: state.Folded}
	if slices.Contains(redisPauses, state.Every) {
		page.every = state.Every
	}
	return page
}

func (p *redisDashboard) cluster() bool {
	connection := p.workspace.connection(p.at.ConnectionID)
	return connection != nil && connection.redisLook().Mode == clusterRedis
}

// read asks the server. passive says that the user did not, so that it opens no connection
// that was closed.
func (p *redisDashboard) read(passive bool) {
	p.asked, p.loading = true, true
	p.loads++
	load, w := p.loads, p.workspace
	w.background.run(func() func() {
		var answer struct {
			Value json.RawMessage `json:"value"`
		}
		err := w.core.call("redis.run", map[string]any{"connectionId": p.at.ConnectionID, "db": 0, "command": "INFO ALL", "passive": passive}, &answer)
		texts := map[string]string{} // by node
		var nodes []string
		if err == nil {
			nodes, texts, err = redisInfoTexts(answer.Value)
		}
		return func() {
			if p.loads != load {
				return
			}
			p.loading, p.answered, p.failure = false, true, ""
			if err != nil {
				p.failure, p.info = err.Error(), nil
				return
			}
			p.nodes = nodes
			if len(nodes) > 0 && !slices.Contains(nodes, p.node) {
				p.node = nodes[0]
			}
			p.info = parseRedisInfo(texts[p.node])
			if p.folded == nil {
				p.folded = []string{}
				for _, section := range p.info {
					p.folded = append(p.folded, section.name)
				}
			}
		}
	})
}

// redisInfoTexts are the answers to INFO by the address of the node. A single server has
// none.
func redisInfoTexts(value json.RawMessage) (nodes []string, texts map[string]string, err error) {
	texts = map[string]string{}
	var text string
	if json.Unmarshal(value, &text) == nil {
		return nil, map[string]string{"": text}, nil
	}
	var pairs [][]string
	if err := json.Unmarshal(value, &pairs); err != nil {
		return nil, nil, fmt.Errorf("Unexpected answer to INFO: %w", err)
	}
	for _, pair := range pairs {
		if len(pair) == 2 {
			nodes, texts[pair[0]] = append(nodes, pair[0]), pair[1]
		}
	}
	return nodes, texts, nil
}

func (p *redisDashboard) value(section, key string) string {
	for _, s := range p.info {
		if s.name != section {
			continue
		}
		for _, entry := range s.entries {
			if entry[0] == key {
				return entry[1]
			}
		}
	}
	return ""
}

var redisPauses = []int{0, 1, 5, 15, 30}

func (p *redisDashboard) declare() {
	switch {
	case !p.asked:
		p.load()
	case p.clock.due(time.Duration(p.every)*time.Second) && !p.loading:
		p.read(true)
	}
	ui.Key("redis dashboard")
	ui.Column().Fill().Background(paper).Children(func() {
		if ui.Shortcut(0, "f5") {
			p.load()
		}
		p.declareBar()
		if p.failure != "" {
			ui.Row().FillWidth().Shrink(0).PadX(16).PadTop(8).Children(func() {
				ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Center).Radius(6).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.05)).Children(func() {
					ui.Icon(lucide.CircleAlert).Size(14, 14).Color(danger)
					ui.Wrap(p.failure).FontSize(12).LineHeight(16).Color(danger).Basis(0).Grow(1).MinWidth(0)
				})
			})
		}
		ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
			p.declareCards()
			ui.Row().FillWidth().PadX(16).PadBottom(8).Children(func() {
				ui.TextField(&p.query, tr("Search indicators..."), tr("Search indicators...")).Icon(lucide.Search).FillWidth().Height(32).FontSize(12)
			})
			p.declareSections()
		})
	})
}

func (p *redisDashboard) declareBar() {
	pageBar(func() {
		w := p.workspace
		ui.Icon(lucide.Database).Size(16, 16).Shrink(0).Color(redisDatabaseInk)
		w.connectionBadge(p.at)
		if label := p.serverLabel(); label != "" {
			ui.Row().Height(20).MaxWidth(256).PadX(7).Radius(6).Background(muted).Items(ui.Center).Children(func() {
				ui.Text(label).FontSize(11).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			})
		}
		ui.Spacer()
		if len(p.nodes) > 0 {
			before := p.node
			ui.Select(&p.node, p.nodes, func(node string) string { return node }).Label(tr("Node")).MinWidth(140).Height(28).FontSize(12)
			if p.node != before {
				p.load() // a choice by key delivers no click, and ui.After would not run it
			}
		}
		ui.Icon(lucide.Clock).Size(12, 12).Shrink(0).Color(mutedInk)
		ui.Select(&p.every, redisPauses, func(every int) string {
			if every == 0 {
				return tr("Off")
			}
			return strconv.Itoa(every) + "s"
		}).Label(tr("Auto-refresh")).Width(84).Height(28).FontSize(12)
		if enabled(pageButton("Refresh", &lucide.RefreshCw, outlineButton), !p.loading || p.every > 0).Clicked() {
			ui.After(p.load)
		}
	})
}

// serverLabel is the product and its version. Valkey answers as Redis, with a version of
// its own beside that.
func (p *redisDashboard) serverLabel() string {
	name, version := "Redis", p.value("Server", "redis_version")
	if valkey := p.value("Server", "valkey_version"); valkey != "" {
		name, version = "Valkey", valkey
	}
	return strings.TrimSpace(name + " " + version)
}

var redisKeysOf = regexp.MustCompile(`keys=(\d+)`)

func (p *redisDashboard) declareCards() {
	count := func(section, key string) string {
		text := p.value(section, key)
		if n, err := strconv.Atoi(text); err == nil {
			return grouped(n)
		}
		return cmp.Or(text, "N/A")
	}
	hitRatio := "N/A"
	hits, err := strconv.ParseFloat(p.value("Stats", "keyspace_hits"), 64)
	if misses, other := strconv.ParseFloat(p.value("Stats", "keyspace_misses"), 64); err == nil && other == nil && hits+misses > 0 {
		hitRatio = fmt.Sprintf("%.2f%%", hits/(hits+misses)*100)
	}
	keys := "N/A"
	for _, section := range p.info {
		if section.name != "Keyspace" {
			continue
		}
		total := 0
		for _, entry := range section.entries {
			if match := redisKeysOf.FindStringSubmatch(entry[1]); match != nil {
				n, _ := strconv.Atoi(match[1])
				total += n
			}
		}
		keys = grouped(total)
	}
	cards := []struct {
		icon        *gfx.Icon
		name, value string
	}{
		{&lucide.HardDrive, "Total Memory", cmp.Or(p.value("Memory", "total_system_memory_human"), p.value("Memory", "maxmemory_human"), "N/A")},
		{&lucide.Activity, "Used Memory", cmp.Or(p.value("Memory", "used_memory_human"), "N/A")},
		{&lucide.Terminal, "Operations", count("Stats", "total_commands_processed")},
		{&lucide.Target, "Hit Ratio", hitRatio},
		{&lucide.Database, "Key Count", keys},
		{&lucide.Users, "Clients", count("Clients", "connected_clients")},
	}
	ui.Row().FillWidth().PadX(16).PadTop(12).PadBottom(8).Gap(12).Children(func() {
		for _, card := range cards {
			ui.Key(card.name)
			ui.Column().Basis(0).Grow(1).MinWidth(0).Pad(12).Gap(4).Radius(8).Border(1, hairline).Background(raised).Children(func() {
				ui.Row().Gap(6).Items(ui.Center).Children(func() {
					ui.Icon(*card.icon).Size(14, 14).Shrink(0).Color(mutedInk)
					ui.Text(tr(card.name)).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
				})
				ui.Text(card.value).FontSize(20).LineHeight(28).Weight(gfx.WeightSemibold).Mono().Color(ink).Ellipsis().EllipsisTooltip(true)
			})
		}
	})
}

// infoTitles are the sections of INFO, and what they are called here.
var infoTitles = map[string]string{
	"Server": "Server", "Clients": "Clients", "Memory": "Memory", "Persistence": "Persistence", "Stats": "Stats", "Replication": "Replication",
	"CPU": "CPU", "Modules": "Modules", "Commandstats": "Command Stats", "Errorstats": "Error Stats", "Latencystats": "Latency Stats",
	"Cluster": "Cluster", "Keyspace": "Keyspace", "Throttling": "Throttling", "Cluster Info": "Cluster Info", "Scripting Engines": "Scripting Engines",
}

func (p *redisDashboard) shown() []infoSection {
	query := strings.ToLower(strings.TrimSpace(p.query))
	if query == "" {
		return p.info
	}
	var found []infoSection
	for _, section := range p.info {
		entries := slices.DeleteFunc(slices.Clone(section.entries), func(entry [2]string) bool { return !strings.Contains(strings.ToLower(entry[0]), query) })
		if len(entries) > 0 {
			found = append(found, infoSection{section.name, entries})
		}
	}
	return found
}

func (p *redisDashboard) declareSections() {
	sections := p.shown()
	if len(sections) == 0 {
		ui.Column().FillWidth().PadY(48).Gap(8).Items(ui.Center).Children(func() {
			if !p.answered {
				ui.Row().Gap(8).Items(ui.Center).Children(func() {
					ui.Spinner().Size(16, 16)
					ui.Text(tr("Loading...")).FontSize(12).Color(mutedInk)
				})
				return
			}
			text := "No data available"
			if p.query != "" {
				text = "No matching indicators"
			}
			ui.Icon(lucide.Info).Size(20, 20).Color(mutedInk)
			ui.Text(tr(text)).FontSize(12).Color(mutedInk)
		})
		return
	}
	ui.Column().FillWidth().PadX(16).PadBottom(16).Gap(4).Children(func() {
		for _, section := range sections {
			ui.Key(section.name)
			p.declareSection(section)
		}
	})
}

func (p *redisDashboard) declareSection(section infoSection) {
	folded := slices.Contains(p.folded, section.name)
	title := section.name // a section of a newer server
	if known := infoTitles[section.name]; known != "" {
		title = tr(known)
	}
	box := ui.Column().FillWidth().Radius(8).Border(1, hairline).Clip()
	if !folded {
		box.Background(muted.WithAlpha(muted.Alpha * 0.6))
	}
	box.Children(func() {
		head := ui.ButtonBase(title).FillWidth().Height(32).PadX(12).Gap(8).Items(ui.Center).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.5))).Focus(focusLook())
		head.Children(func() {
			icon := lucide.ChevronDown
			if folded {
				icon = lucide.ChevronRight
			}
			ui.Icon(icon).Size(14, 14).Shrink(0).Color(mutedInk)
			ui.Text(title).FontSize(12).Weight(gfx.WeightSemibold).Color(ink)
			ui.Spacer()
			ui.Text(strconv.Itoa(len(section.entries))).FontSize(12).Color(mutedInk)
		})
		if head.Clicked() {
			ui.After(func() {
				if p.folded = without(p.folded, section.name); !folded {
					p.folded = append(p.folded, section.name)
				}
			})
		}
		if folded {
			return
		}
		for i, entry := range section.entries {
			ui.KeyInt(i)
			row := ui.Row().FillWidth().Items(ui.Stretch).DrawOver(drawUpperEdge).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.2)))
			row.Children(func() {
				p.declareCell(dialogPart(section.name+entry[0], "name"), entry[0], mutedInk, false)
				ui.Column().Width(1).Shrink(0).Background(hairline)
				p.declareCell(dialogPart(section.name+entry[0], "value"), entry[1], ink, true)
			})
		}
	})
}

func (p *redisDashboard) declareCell(id gfx.ID, text string, tint gfx.Color, mono bool) {
	cell := ui.Row().Basis(0).Grow(1).MinWidth(0).PadX(12).PadY(6).Hit(id, text)
	cell.Children(func() {
		line := ui.Wrap(text).FontSize(12).LineHeight(16).Color(tint).OverflowWrap(ui.OverflowWrapAnywhere).FillWidth()
		if mono {
			line.Mono()
		}
	})
	ui.ContextMenu(cell, func(menu *ui.MenuItems) {
		menu.RowHeight(24)
		menu.FontSize(13)
		if menu.Item(tr("Copy")).Icon(lucide.Copy).Clicked() {
			p.workspace.copyText(text)
		}
	})
}
