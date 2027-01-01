package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The pages of Meilisearch: one for an index, and one for the server.

const (
	meiliStore           = "meilisearch"
	meiliKind    tabKind = "meilisearch"
	meiliSysKind tabKind = "meilisearch-system"
)

// askMeili asks a server for something, see meili.rs, and hands it to done.
func askMeili[T any](w *workspace, connectionID, action string, with map[string]any, done func(reply T, err error)) {
	w.background.run(func() func() {
		reply, err := callMeili[T](w.core, connectionID, action, with)
		return func() { done(reply, err) }
	})
}

func callMeili[T any](core *coreSession, connectionID, action string, with map[string]any) (reply T, err error) {
	request := map[string]any{"connectionId": connectionID, "action": action}
	for name, value := range with {
		request[name] = value
	}
	err = core.call("meilisearch", request, &reply)
	return reply, err
}

// changeMeili makes a change after the user has agreed to what there is to agree to.
func changeMeili[T any](w *workspace, connectionID, action string, with map[string]any, done func(reply T, err error)) {
	shown, _ := json.MarshalIndent(with, "", "  ")
	w.guardMongo(target{ConnectionID: connectionID, Database: elasticPlace}, "Meilisearch", "MEILISEARCH "+action+"\n"+string(shown), func() {
		askMeili(w, connectionID, action, with, done)
	})
}

// meiliSection is a part of such a page.
type meiliSection struct {
	id, label string
	icon      *gfx.Icon
}

// name is the label in the words of these pages, as far as they are others than elsewhere.
func (s *meiliSection) name() string {
	switch s.id {
	case "overview":
		return trIn("meilisearch.overview", "Overview")
	case "table":
		return trIn("meilisearch.viewTable", "Table")
	}
	return tr(s.label)
}

var meiliIndexSections = []meiliSection{{"documents", "Documents", &lucide.FileText}, {"tasks", "Tasks", &lucide.ListChecks}, {"settings", "Settings", &lucide.Settings}}

var meiliServerSections = []meiliSection{{"overview", "Overview", &lucide.Gauge}, {"keys", "API Keys", &lucide.KeyRound}, {"tasks", "Tasks", &lucide.ListChecks}}

// meiliPage is the tab of an index.
type meiliPage struct {
	serverPage
	index   string
	section string

	about   *meiliIndex
	asking  bool
	queries int

	documents meiliDocuments
	tasks     meiliTasks
	settings  meiliSettings
}

// meiliIndex is what the server tells of an index.
type meiliIndex struct {
	UID       string `json:"uid"`
	Key       string `json:"primaryKey"`
	Updated   string `json:"updatedAt"`
	Documents int64  `json:"numberOfDocuments"`
	Indexing  bool   `json:"isIndexing"`
	Size      *int64 `json:"documentSize"`
	Average   *int64 `json:"avgDocumentSize"`
	Database  *int64 `json:"databaseSize"`
}

func (w *workspace) openMeili(at target, index string) {
	for _, tab := range w.tabs {
		if page, ok := tab.(*meiliPage); ok && page.at == at && page.index == index {
			w.activate(page)
			return
		}
	}
	w.insertTab(len(w.tabs), w.newMeiliPage(at, index))
}

func (w *workspace) newMeiliPage(at target, index string) *meiliPage {
	p := &meiliPage{serverPage: w.serverPage(at), index: index, section: meiliIndexSections[0].id}
	p.documents.init(p)
	p.tasks.init(w, at.ConnectionID, index)
	p.settings.page = p
	return p
}

func (*meiliPage) kind() tabKind               { return meiliKind }
func (*meiliPage) icon() (gfx.Icon, gfx.Color) { return lucide.CodeXml, otherTabInk }
func (p *meiliPage) baseTitle() string         { return cmp.Or(p.title, p.index) }
func (p *meiliPage) closed()                   { p.tasks.gone = true }
func (p *meiliPage) facts() [][2]string {
	return append(p.serverPage.facts()[:1], [2]string{"Index:", p.index})
}

type meiliState struct {
	Index   string `json:"index,omitempty"`
	Section string `json:"activeSection"`
}

func (p *meiliPage) snapshot() savedTab {
	state, _ := json.Marshal(meiliState{p.index, p.section})
	return savedTab{State: state, SQL: p.index}
}

func (w *workspace) reopenMeili(saved savedTab) tabPage {
	var state meiliState
	_ = json.Unmarshal(saved.State, &state) // the first section is as good
	p := w.newMeiliPage(saved.place(), firstText(state.Index, saved.SQL))
	p.title, p.section = saved.Title, cmp.Or(state.Section, p.section)
	return p
}

// learn asks about the index. Only when the user asked for it does a failure matter.
func (p *meiliPage) learn(tells bool) {
	p.queries++
	p.asking = true
	query := p.queries
	askMeili(p.workspace, p.at.ConnectionID, "overview", map[string]any{"index": p.index}, func(about meiliIndex, err error) {
		p.workspace.noteOpenConnections()
		if p.queries != query {
			return
		}
		if p.asking = false; err == nil {
			p.about = &about
		} else if tells {
			p.workspace.report(err)
		}
	})
}

func (p *meiliPage) declare() {
	if !p.asked {
		p.asked = true
		p.learn(false)
	}
	ui.Key("meilisearch")
	ui.Row().Fill().Background(paper).Children(func() {
		p.declareAbout()
		ui.Key(p.section)
		ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(func() {
			switch p.section {
			case "tasks":
				p.tasks.declare()
			case "settings":
				p.settings.declare()
			default:
				p.documents.declare()
			}
		})
	})
}

func (p *meiliPage) declareAbout() {
	about := p.about
	if about == nil {
		about = &meiliIndex{UID: p.index}
	}
	ui.Scroll().Width(176).Shrink(0).FillHeight().DrawOver(drawRightEdge).Children(func() {
		ui.Column().FillWidth().Pad(8).Gap(4).Children(func() {
			ui.Column().FillWidth().PadX(4).PadBottom(8).Children(func() {
				ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
					ui.Text(p.index).FontSize(14).Weight(gfx.WeightSemibold).Color(ink).Ellipsis().EllipsisTooltip(true).Basis(0).Grow(1)
					if enabled(meiliIcon("Refresh", lucide.RefreshCcw, 24, ink), !p.asking).Clicked() {
						p.learn(true)
					}
				})
				if about.Indexing {
					ui.Text(trIn("meilisearch.isIndexing", "Indexing")).FontSize(12).LineHeight(16).Color(primaryInk)
				}
			})
			ui.Column().FillWidth().PadX(4).PadBottom(8).Gap(10).Children(func() {
				p.fact("UID", about.UID, true)
				updated := "-"
				if about.Updated != "" {
					updated = localMoment(about.Updated)
				}
				p.fact(trIn("meilisearch.updatedAt", "Updated"), updated, false)
				p.fact("Primary key", firstText(about.Key, "-"), about.Key != "")
				count := "-"
				if p.about != nil {
					count = strconv.FormatInt(about.Documents, 10)
				}
				p.fact(trIn("meilisearch.documentCountLabel", "Documents"), count, false)
				if about.Size != nil {
					p.fact("Document size", meiliSize(about.Size), false)
				}
				switch {
				case about.Average != nil:
					p.fact("Average document size", meiliSize(about.Average), false)
				case about.Database != nil: // of all indexes, where the server tells no more
					p.fact("Instance database size", meiliSize(about.Database), false)
				}
			})
			ui.Row().FillWidth().PadX(4).Children(rule)
			for _, section := range meiliIndexSections {
				ui.Key(section.id)
				chosen := p.section == section.id
				tint, weight := mutedInk, gfx.WeightRegular
				if chosen {
					tint, weight = ink, gfx.WeightMedium
				}
				button := ui.ButtonBase(section.name()).FillWidth().Height(28).MarginTop(4).PadX(10).Gap(8).Radius(6).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
				if chosen {
					button = button.Background(accent)
				}
				if button.Children(func() {
					ui.Icon(*section.icon).Size(14, 14).Color(tint)
					ui.Text(section.name()).FontSize(12).Weight(weight).Color(tint)
				}).Clicked() {
					ui.After(func() { p.section = section.id })
				}
			}
		})
	})
}

// fact is a line about the index, which can be copied when it is a name.
func (p *meiliPage) fact(name, value string, copies bool) {
	ui.Key(name)
	ui.Column().FillWidth().Gap(2).Children(func() {
		ui.Text(tr(name)).FontSize(12).LineHeight(16).Color(mutedInk)
		ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
			text := ui.Text(value).FontSize(12).LineHeight(16).Color(ink.WithAlpha(0.8)).Ellipsis().EllipsisTooltip(true)
			if !copies {
				return
			}
			text.Mono()
			if meiliIcon("Copy", lucide.Copy, 16, mutedInk).Clicked() {
				p.workspace.copyMeili(value)
			}
		})
	})
}

func (w *workspace) copyMeili(text string) {
	if app.SetClipboardText(text) == nil {
		w.toast("Copied")
	}
}

// meiliIcon is a button that is only a picture.
func meiliIcon(label string, icon gfx.Icon, size float32, tint gfx.Color) ui.Box {
	button := ui.ButtonBase(tr(label)).Size(size, size).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(label))
	return button.Children(func() { ui.Icon(icon).Size(min(size-4, 14), min(size-4, 14)).Color(tint) })
}

// meiliHeading is the title of a section with what it is for, and its buttons.
func meiliHeading(heading, about string, buttons func()) {
	ui.Row().FillWidth().Gap(12).Items(ui.Center).MarginBottom(12).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
			ui.Text(heading).FontSize(16).LineHeight(24).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
			ui.Text(tr(about)).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis().EllipsisTooltip(true)
		})
		ui.Row().Gap(8).Shrink(0).Children(buttons)
	})
}

// meiliFailure tells what went wrong in a section.
func meiliFailure(text string) {
	ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Radius(6).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.08)).MarginBottom(12).Children(func() {
		ui.Icon(lucide.TriangleAlert).Size(14, 14).Color(danger).Shrink(0).MarginTop(1)
		ui.Wrap(text).FontSize(12).LineHeight(16).Color(danger).OverflowWrap(ui.OverflowWrapAnywhere).Basis(0).Grow(1)
	})
}

func meiliLoading() {
	ui.Column().FillWidth().PadY(48).Center().Children(func() { ui.Spinner().Size(20, 20) })
}

// localMoment is a time as people write it where the language is spoken.
func localMoment(text string) string {
	at, err := time.Parse(time.RFC3339, text)
	if err != nil {
		return firstText(text, "-")
	}
	layout := "2006-01-02 15:04:05"
	switch language.Code() {
	case "en":
		layout = "01/02/2006, 03:04:05 PM"
	case "zh-CN", "zh-TW", "ja":
		layout = "2006/01/02 15:04:05"
	}
	return at.Local().Format(layout)
}

var isoDuration = regexp.MustCompile(`(?i)^P(?:([\d.]+)D)?(?:T(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?)?$`)

// taskDuration is the time of ISO 8601 in its two largest units. It is rounded before it is
// split, so what is just below a unit does not become 60 of the smaller one.
func taskDuration(text string) string {
	parts := isoDuration.FindStringSubmatch(text)
	if parts == nil {
		return firstText(text, "-")
	}
	seconds := 0.0
	for i, unit := range []float64{86400, 3600, 60, 1} {
		n, _ := strconv.ParseFloat(parts[i+1], 64) // a part that is missing is 0
		seconds += n * unit
	}
	two := func(n, size int, large, small string) string {
		if n%size == 0 {
			return trf(large, n/size)
		}
		return trf(large, n/size) + " " + trf(small, n%size)
	}
	switch {
	case math.Round(seconds*1000) < 1000:
		return trf("%d ms", int(math.Round(seconds*1000)))
	case math.Round(seconds*100) < 6000:
		return trf("%s sec", strconv.FormatFloat(math.Round(seconds*100)/100, 'f', -1, 64))
	case math.Round(seconds) < 3600:
		return two(int(math.Round(seconds)), 60, "%d min", "%d sec")
	case math.Round(seconds/60) < 1440:
		return two(int(math.Round(seconds/60)), 60, "%d hr", "%d min")
	}
	return two(int(math.Round(seconds/3600)), 24, "%d d", "%d hr")
}

// The page of the server.

type meiliServerPage struct {
	serverPage
	section string

	system  meiliSystem
	about   bool // system is known
	loading bool
	loads   int
	failure string

	keys  meiliKeys
	tasks meiliTasks
}

// meiliPart is a part of what a server tells of itself, or why it did not.
type meiliPart[T any] struct {
	Status  string `json:"status"`
	Data    *T     `json:"data"`
	Message string `json:"message"`
}

type meiliSystem struct {
	Health  meiliPart[struct{ Status string }] `json:"health"`
	Version meiliPart[struct {
		Number string `json:"pkgVersion"`
	}] `json:"version"`
	Stats meiliPart[struct {
		Size      *int64 `json:"databaseSize"`
		Used      *int64 `json:"usedDatabaseSize"`
		Updated   string `json:"lastUpdate"`
		Indexes   int64  `json:"indexCount"`
		Documents int64  `json:"documentCount"`
		Indexing  int64  `json:"indexingCount"`
	}] `json:"stats"`
	Tasks   meiliPart[map[string]int64] `json:"taskCounts"`
	Keys    meiliPart[int64]            `json:"keyCount"`
	Largest meiliPart[[]struct {
		UID       string `json:"uid"`
		Documents int64  `json:"numberOfDocuments"`
		Indexing  bool   `json:"isIndexing"`
	}] `json:"topIndexes"`
}

// state says why there are no data.
func (p *meiliPart[T]) state() string {
	if p.Message != "" {
		return p.Message
	}
	return tr(map[string]string{"available": "Available", "forbidden": "Permission denied", "unsupported": "Unsupported by this server"}[p.Status])
}

func (w *workspace) openMeiliServer(connectionID string) {
	at := target{ConnectionID: connectionID, Database: elasticPlace}
	showPage(w, at, func() *meiliServerPage { return w.newMeiliServerPage(at) })
}

func (w *workspace) newMeiliServerPage(at target) *meiliServerPage {
	p := &meiliServerPage{serverPage: w.serverPage(at), section: meiliServerSections[0].id}
	p.tasks.init(w, at.ConnectionID, "")
	p.keys.init(w, at.ConnectionID)
	return p
}

func (*meiliServerPage) kind() tabKind               { return meiliSysKind }
func (*meiliServerPage) icon() (gfx.Icon, gfx.Color) { return lucide.CodeXml, otherTabInk }
func (p *meiliServerPage) baseTitle() string         { return cmp.Or(p.title, tr("System management")) }
func (p *meiliServerPage) closed()                   { p.tasks.gone = true }
func (p *meiliServerPage) facts() [][2]string        { return p.serverPage.facts()[:1] }
func (p *meiliServerPage) snapshot() savedTab {
	state, _ := json.Marshal(meiliState{Section: p.section})
	return savedTab{State: state}
}

func (w *workspace) reopenMeiliServer(saved savedTab) tabPage {
	var state meiliState
	_ = json.Unmarshal(saved.State, &state) // the first section is as good
	p := w.newMeiliServerPage(saved.place())
	p.title, p.section = saved.Title, cmp.Or(state.Section, p.section)
	return p
}

func (p *meiliServerPage) load() {
	p.loads++
	p.asked, p.loading, p.failure = true, true, ""
	load := p.loads
	askMeili(p.workspace, p.at.ConnectionID, "system", nil, func(system meiliSystem, err error) {
		p.workspace.noteOpenConnections()
		if p.loads != load {
			return
		}
		if p.loading = false; err != nil {
			p.failure = err.Error()
			return
		}
		p.system, p.about = system, true
	})
}

func (p *meiliServerPage) declare() {
	ui.Key("meilisearch server")
	ui.Column().Fill().Background(paper).Children(func() {
		ui.Row().FillWidth().Height(48).Shrink(0).PadX(16).PadBottom(1).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
			ui.Row().Height(32).Pad(2).Radius(6).Background(muted.WithAlpha(muted.Alpha * 0.6)).Items(ui.Center).Children(func() {
				for _, section := range meiliServerSections {
					ui.Key(section.id)
					button := stripButton(section.label, p.section == section.id, func(tint gfx.Color) {
						ui.Icon(*section.icon).Size(14, 14).Color(tint)
						ui.Text(section.name()).FontSize(12).Weight(gfx.WeightMedium).Color(tint)
					})
					if button.Height(28).PadX(12).Gap(6).Clicked() {
						ui.After(func() { p.section = section.id })
					}
				}
			})
		})
		ui.Key(p.section)
		ui.Column().FillWidth().Basis(0).Grow(1).Children(func() {
			switch p.section {
			case "keys":
				p.keys.declare()
			case "tasks":
				p.tasks.declare()
			default:
				p.declareOverview()
			}
		})
	})
}

func (p *meiliServerPage) declareOverview() {
	if !p.asked {
		p.load()
	}
	s := &p.system
	ui.Scroll().Fill().Children(func() {
		ui.Column().FillWidth().Pad(16).Children(func() {
			meiliHeading(trIn("meilisearch.overview", "Overview"), "Live health, capacity, indexes, keys, and task activity.", func() {
				if enabled(workButton("Create index", outlineButton, &lucide.Plus), !p.workspace.readOnlyNow(p.at.ConnectionID)).Clicked() {
					p.workspace.meili.ask(p.at.ConnectionID)
				}
				if enabled(workButton("Refresh", outlineButton, &lucide.RefreshCcw), !p.loading).Clicked() {
					ui.After(p.load)
				}
			})
			if p.failure != "" {
				meiliFailure(p.failure)
			}
			if !p.about {
				if p.loading {
					meiliLoading()
				}
				return
			}
			p.declareCards()
			ui.Column().FillWidth().PadTop(16).Children(func() { p.declareDetails() })
			ui.Column().FillWidth().MarginTop(16).Radius(8).Border(1, hairline).Pad(1).Background(raised).Children(func() {
				ui.Row().FillWidth().Height(45).PadX(16).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
					ui.Text(tr("Top indexes by documents")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
				})
				if s.Largest.Data == nil || len(*s.Largest.Data) == 0 {
					ui.Text(s.Largest.state()).FontSize(12).Color(mutedInk).Margin(16)
					return
				}
				columns := []meiliColumn{{"", "UID", 1}, {"documents", "Documents", 1}, {"", "Status", 1}}
				meiliRow(columns, 32, true, func(column int) {
					ui.Text(columns[column].name()).FontSize(12).Weight(gfx.WeightSemibold).Color(mutedInk)
				})
				for i, index := range *s.Largest.Data {
					ui.KeyInt(i)
					meiliRow(columns, 33, false, func(column int) {
						state := tr("Idle")
						if index.Indexing {
							state = trIn("meilisearch.isIndexing", "Indexing")
						}
						text := ui.Text([]string{index.UID, strconv.FormatInt(index.Documents, 10), state}[column]).FontSize(12).Color(ink).Ellipsis()
						if column == 0 {
							text.Mono()
						}
					})
				}
			})
		})
	})
}

func (p *meiliServerPage) declareCards() {
	s := &p.system
	health, version, keys := s.Health.state(), s.Version.state(), s.Keys.state()
	if s.Health.Data != nil {
		health = s.Health.Data.Status
	}
	if s.Version.Data != nil {
		version = s.Version.Data.Number
	}
	if s.Keys.Data != nil {
		keys = strconv.FormatInt(*s.Keys.Data, 10)
	}
	stats := [3]string{s.Stats.state(), s.Stats.state(), s.Stats.state()}
	if d := s.Stats.Data; d != nil {
		stats = [3]string{strconv.FormatInt(d.Indexes, 10), strconv.FormatInt(d.Documents, 10), strconv.FormatInt(d.Indexing, 10)}
	}
	cards := []struct {
		icon        *gfx.Icon
		name, value string
	}{
		{&lucide.Activity, tr("Health"), health}, {&lucide.Tag, tr("Version"), version}, {&lucide.Database, trIn("meilisearch.indexCount", "Indexes"), stats[0]},
		{&lucide.FileText, tr("Total documents"), stats[1]}, {&lucide.RefreshCcw, trIn("meilisearch.indexingCount", "Indexing"), stats[2]}, {&lucide.KeyRound, trIn("meilisearch.keyCount", "Keys"), keys},
	}
	across := 3
	if ui.PageBounds().Width < 1280 {
		across = 2
	}
	ui.Column().FillWidth().Gap(12).Children(func() {
		for first := 0; first < len(cards); first += across {
			ui.KeyInt(first)
			ui.Row().FillWidth().Gap(12).Children(func() {
				for _, card := range cards[first : first+across] {
					ui.Key(card.name)
					ui.Column().Basis(0).Grow(1).MinWidth(0).Pad(16).Gap(8).Radius(8).Border(1, hairline).Background(raised).Children(func() {
						ui.Row().Gap(8).Items(ui.Center).Children(func() {
							ui.Icon(*card.icon).Size(16, 16).Color(mutedInk)
							ui.Text(card.name).FontSize(12).LineHeight(16).Color(mutedInk)
						})
						ui.Wrap(card.value).FontSize(20).LineHeight(28).Weight(gfx.WeightSemibold).Color(ink).FillWidth()
					})
				}
			})
		}
	})
}

// declareDetails are the sizes of the server and its tasks.
func (p *meiliServerPage) declareDetails() {
	s := &p.system
	card := func(title string, body func()) {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Pad(16).Gap(12).Radius(8).Border(1, hairline).Background(raised).Children(func() {
			ui.Text(tr(title)).FontSize(14).LineHeight(20).Weight(gfx.WeightSemibold).Color(ink)
			body()
		})
	}
	fact := func(name, value string) {
		ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
			ui.Text(tr(name)).FontSize(12).LineHeight(16).Color(mutedInk)
			ui.Text(value).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
		})
	}
	both := ui.Row()
	if ui.PageBounds().Width < 1280 {
		both = ui.Column()
	}
	both.FillWidth().Gap(12).Children(func() {
		card("Storage", func() {
			stats := s.Stats.Data
			if stats == nil {
				ui.Text(s.Stats.state()).FontSize(12).Color(mutedInk)
				return
			}
			ui.Row().FillWidth().Gap(12).Children(func() {
				fact("Database size", firstText(meiliSize(stats.Size), "-"))
				fact("Used database size", firstText(meiliSize(stats.Used), "-"))
			})
			ui.Row().FillWidth().Children(func() { fact(trIn("meilisearch.lastUpdate", "Last update"), localMoment(stats.Updated)) })
		})
		card("Task status distribution", func() {
			if s.Tasks.Data == nil {
				ui.Text(s.Tasks.state()).FontSize(12).Color(mutedInk)
				return
			}
			ui.Flow().FillWidth().Gap(8).LineGap(8).Children(func() {
				for _, state := range slices.Sorted(maps.Keys(*s.Tasks.Data)) {
					ui.Key(state)
					ui.Column().Width(128).PadX(8).PadY(8).Gap(4).Radius(4).Border(1, hairline).Children(func() {
						ui.Text(state).FontSize(12).LineHeight(16).Color(mutedInk)
						ui.Text(strconv.FormatInt((*s.Tasks.Data)[state], 10)).FontSize(16).LineHeight(24).Weight(gfx.WeightSemibold).Color(ink)
					})
				}
			})
		})
	})
}

// meiliSize is formatBytes of the web client, which writes one decimal.
func meiliSize(bytes *int64) string {
	if bytes == nil {
		return ""
	}
	size, unit, digits := float64(max(*bytes, 0)), 0, 0
	units := []string{"B", "KB", "MB", "GB", "TB"}
	for ; size >= 1024 && unit < len(units)-1; unit++ {
		size, digits = size/1024, 1
	}
	return trf("%.*f %s", digits, size, tr(units[unit]))
}

// A table whose columns share its width in proportion.

type meiliColumn struct {
	id, label string
	share     float32 // or the width when it is more than 10
}

func meiliRow(columns []meiliColumn, height float32, heading bool, cell func(column int)) ui.Box {
	row := ui.Row().FillWidth().MinHeight(height).Items(ui.Center).DrawOver(drawLowerEdge)
	if heading {
		row = row.Background(muted)
	}
	return row.Children(func() {
		for i, column := range columns {
			ui.KeyInt(i)
			box := ui.Row().MinWidth(0).PadX(12).PadY(6).Items(ui.Center)
			if column.share > 10 {
				box = box.Width(column.share).Shrink(0).PadX(8).Justify(ui.End)
			} else {
				box = box.Basis(0).Grow(column.share)
			}
			box.Children(func() { cell(i) })
		}
	})
}

// name is the label in the words of the pages of Meilisearch, which are not always those of
// the same English word elsewhere.
func (c meiliColumn) name() string {
	switch c.id {
	case "key":
		return trIn("meilisearch.key", "Key")
	case "actions":
		return trIn("meilisearch.actions", "Actions")
	case "indexes":
		return trIn("meilisearch.indexes", "Indexes")
	case "documents":
		return trIn("meilisearch.documentCountLabel", "Documents")
	}
	return tr(c.label)
}

// chooseColumns chooses which columns are shown, and hands them to keep.
func chooseColumns(open *bool, all []meiliColumn, kept string, keep func(shown string)) {
	shown := shownColumns(all, kept)
	button := meiliIcon("Set columns", lucide.Settings2, 24, ink)
	if button.Clicked() {
		*open = !*open
	}
	ui.Popover(button, open, ui.PopoverSpec{Width: 224, Align: ui.End, Padding: 8, Instant: true}, func() {
		ui.Column().FillWidth().Children(func() {
			ui.Text(tr("Set columns")).FontSize(12).Weight(gfx.WeightSemibold).MarginX(8).MarginBottom(8)
			for _, column := range all {
				ui.Key(column.id)
				on := slices.Contains(shown, column)
				last := on && len(shown) == 1
				if ui.Checkbox(&on, column.name()).FillWidth().PadX(8).PadY(6).FontSize(12).Weight(gfx.WeightRegular).Gap(8).Disabled(last).Changed() {
					var chosen []string
					for _, other := range all {
						if other == column && on || other != column && slices.Contains(shown, other) {
							chosen = append(chosen, other.id)
						}
					}
					ui.After(func() { keep(strings.Join(chosen, ",")) })
				}
			}
		})
	})
}

// shownColumns are the columns that are chosen, or all when none is.
func shownColumns(all []meiliColumn, kept string) []meiliColumn {
	if kept == "" {
		return all
	}
	shown := strings.Split(kept, ",")
	return slices.DeleteFunc(slices.Clone(all), func(column meiliColumn) bool { return !slices.Contains(shown, column.id) })
}

// meiliIndexForm makes an index.
type meiliIndexForm struct {
	open, busy   bool
	connectionID string
	uid, key     string
	failure      string
}

func (f *meiliIndexForm) ask(connectionID string) {
	*f = meiliIndexForm{open: true, connectionID: connectionID}
}

func (f *meiliIndexForm) declare(w *workspace) {
	if !f.open {
		return
	}
	cancel, agreed := false, false
	dismissed, closed := dialog{title: tr("Create index"), width: 448, fills: true}.declare(func() {
		ui.Column().FillWidth().PadY(12).Gap(12).Children(func() {
			field := func(label string, value *string, example string) {
				fieldLabel(tr(label))
				if ui.TextField(value, tr(label), tr(example)).FillWidth().Height(32).Disabled(f.busy).Submitted() {
					agreed = true
				}
			}
			ui.Column().FillWidth().Gap(6).Children(func() { field("Index UID", &f.uid, "Enter index UID") })
			ui.Column().FillWidth().Gap(6).Children(func() {
				field("Primary key", &f.key, "Optional primary key")
				noteText("Leave empty to set the primary key when adding the first document.")
			})
			if f.failure != "" {
				meiliFailure(f.failure)
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Disabled(f.busy).Clicked()
		agreed = enabled(textButton("Create index", primaryButton, nil), !f.busy && strings.TrimSpace(f.uid) != "").Clicked() || agreed
	})
	if agreed && !f.busy && strings.TrimSpace(f.uid) != "" {
		ui.After(func() { f.create(w) })
	}
	if (cancel || dismissed || closed) && !f.busy {
		f.open = false
	}
}

func (f *meiliIndexForm) create(w *workspace) {
	with := map[string]any{"uid": strings.TrimSpace(f.uid)}
	if key := strings.TrimSpace(f.key); key != "" {
		with["primaryKey"] = key
	}
	f.failure = ""
	shown := fmt.Sprintf("POST /indexes %s", with["uid"])
	w.guardMongo(target{ConnectionID: f.connectionID, Database: elasticPlace}, "Meilisearch", shown, func() {
		f.busy = true
		askMeili(w, f.connectionID, "createIndex", with, func(_ any, err error) {
			if f.busy = false; err != nil {
				f.failure = err.Error()
				return
			}
			f.open = false
			w.toast("Index created")
			w.meiliChanged(f.connectionID)
		})
	})
}

// meiliChanged lists the indexes again wherever they show.
func (w *workspace) meiliChanged(connectionID string) {
	w.metadata.forget(connectionID)
	w.sidebar.schemaChanged(target{ConnectionID: connectionID})
	for _, tab := range w.tabs {
		if page, ok := tab.(*meiliServerPage); ok && page.at.ConnectionID == connectionID && page.asked {
			page.load()
		}
	}
}
