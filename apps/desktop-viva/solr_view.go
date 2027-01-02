package main

import (
	"fmt"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

func (p *solrPage) declare() {
	if !p.asked {
		p.open()
	}
	ui.Key("solr")
	ui.Column().Fill().Background(paper).Children(func() {
		if ui.Shortcut(0, "f5") {
			ui.After(p.load)
		}
		p.declareBar()
		ui.Row().FillWidth().Basis(0).Grow(1).Children(func() {
			p.declareViews()
			ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(func() {
				entry, ofCore := p.entry()
				ui.Row().FillWidth().Height(37).Shrink(0).PadX(16).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
					ui.Text(entry.name()).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
				})
				ui.Key(entry.id)
				ui.Column().FillWidth().Basis(0).Grow(1).Children(func() { p.declareView(ofCore) })
			})
		})
	})
	p.actions.declare(p)
}

func (p *solrPage) declareBar() {
	ui.Row().FillWidth().Height(45).Shrink(0).PadX(16).PadBottom(1).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Icon(lucide.Gauge).Size(16, 16).Color(mutedInk)
		ui.Text(tr("Solr Admin")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		ui.Text(p.workspace.connectionName(p.at.ConnectionID)).FontSize(12).Color(mutedInk).Ellipsis()
		ui.Spacer()
		if p.shown != nil && p.shown.Status != 0 {
			solrBadge(fmt.Sprintf("HTTP %d", p.shown.Status), false)
			ui.Text(fmt.Sprintf("%.0f ms", p.shown.Milliseconds)).FontSize(12).Color(mutedInk).Shrink(0)
		}
		if enabled(workButton("Refresh", outlineButton, &lucide.RefreshCcw), !p.loading).Clicked() {
			ui.After(p.load)
		}
	})
}

func (p *solrPage) declareViews() {
	section := func(name string) {
		ui.Row().Height(20).PadX(12).PadBottom(4).Items(ui.Center).Children(func() {
			ui.Text(strings.ToUpper(name)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
		})
	}
	entries := func(entries []solrEntry, usable bool) {
		for _, entry := range entries {
			ui.Key(entry.id)
			button := ui.ButtonBase(entry.name()).FillWidth().Height(32).PadX(12).Gap(8).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
			weight := gfx.WeightRegular
			if p.view == entry.id {
				weight = gfx.WeightMedium
				button = button.Background(accent)
			}
			button.Children(func() {
				ui.Icon(*entry.icon).Size(14, 14).Color(mutedInk)
				ui.Text(entry.name()).FontSize(14).Weight(weight).Color(ink).Ellipsis()
			})
			if enabled(button, usable).Clicked() {
				ui.After(func() { p.choose(entry.id) })
			}
		}
	}
	ui.Scroll().Width(176).Shrink(0).FillHeight().DrawOver(drawRightEdge).Children(func() {
		ui.Column().FillWidth().PadY(8).Children(func() {
			section(tr("Server"))
			entries(solrServerViews, true)
			ui.Column().Height(12)
			section(trIn("solrAdmin.sections.core", "Core"))
			ui.Column().FillWidth().PadX(12).PadBottom(8).Children(func() {
				core := p.core
				ui.Select(&core, p.names(core), func(name string) string { return firstText(name, tr("Select core")) }).Label(tr("Select core")).FillWidth().Height(28).FontSize(12)
				if core != p.core {
					ui.After(func() { p.chooseCore(core) })
				}
			})
			entries(solrCoreViews, p.core != "")
		})
	})
}

// solrBodies draw the views that are more than the JSON of the answer.
var solrBodies map[string]func(p *solrPage, shown *solrView)

func init() { // for they come back to the page
	solrBodies = map[string]func(p *solrPage, shown *solrView){
		"dashboard": (*solrPage).declareDashboard, "javaProps": (*solrPage).declareProperties, "logging": (*solrPage).declareLoggers,
		"coreAdmin": (*solrPage).declareCores, "overview": (*solrPage).declareOverview, "ping": (*solrPage).declarePing,
		"schema": (*solrPage).declareSchema, "replication": (*solrPage).declareReplication, "segments": (*solrPage).declareSegments,
	}
}

func (p *solrPage) declareView(ofCore bool) {
	switch {
	case ofCore && p.core == "":
		ui.Row().Pad(24).Children(func() {
			ui.Wrap(tr("No core selected. Pick a core to view core-level admin pages.")).FontSize(14).Color(mutedInk)
		})
	case p.view == "analysis":
		solrScroll(p.declareAnalysis)
	case p.failure != "":
		ui.Row().FillWidth().Pad(16).Gap(8).Children(func() {
			ui.Icon(lucide.TriangleAlert).Size(16, 16).Color(danger).Shrink(0)
			ui.Wrap(p.failure).FontSize(12).LineHeight(16).Mono().Color(danger).Basis(0).Grow(1)
		})
	case p.view == "query":
		p.query.declare()
	case p.shown == nil || p.of != p.view:
		ui.Column().Fill().Center().Children(func() { ui.Spinner().Size(20, 20) })
	case p.view == "segments" && len(p.shown.Segments) == 0 || solrBodies[p.view] == nil:
		p.declareTree()
	default:
		solrScroll(func() { solrBodies[p.view](p, p.shown) })
	}
}

func solrScroll(body func()) {
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Pad(16).Children(body)
	})
}

// declareTree is the answer alone, as what the page knows nothing else of.
func (p *solrPage) declareTree() {
	p.tree.size = 16
	if p.shown.Body == "" {
		ui.Text(tr("Empty response body.")).FontSize(14).Color(mutedInk).Margin(16)
		return
	}
	ui.Column().FillWidth().Basis(0).Grow(1).Pad(16).Children(func() {
		p.tree.declare("Response").FillWidth().Basis(0).Grow(1)
	})
}

// declareBelow is the answer under what is made of it.
func (p *solrPage) declareBelow() {
	p.tree.size = 16
	if p.shown.Body != "" {
		p.tree.declare("Response").FillWidth().Height(p.tree.height(480)).MarginTop(16)
	}
}

// solrBadge is a word in a frame, or on the color of a button.
func solrBadge(text string, filled bool) ui.Box {
	badge, tint := ui.Row().Height(20).Shrink(0).PadX(8).Radius(6).Items(ui.Center), ink
	if filled {
		badge, tint = badge.Background(primaryInk), onPrimary
	} else {
		badge = badge.Border(1, hairline)
	}
	return badge.Children(func() { ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(tint) })
}

func solrChip(text string) {
	ui.Row().Height(20).MaxWidth(480).PadX(8).Radius(6).Background(muted).Items(ui.Center).Children(func() {
		ui.Text(text).FontSize(12).Mono().Color(ink).Ellipsis().EllipsisTooltip(true)
	})
}

// card is a frame with a heading.
func solrCard(title string, body func()) ui.Box {
	return ui.Column().FillWidth().Radius(4).Border(1, hairline).Pad(1).Children(func() {
		ui.Row().FillWidth().Height(29).PadX(12).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.3)).DrawOver(drawLowerEdge).Children(func() {
			ui.Text(tr(title)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
		})
		body()
	})
}

// solrFact is a line of such a frame. Its name is translated already, as far as it can be.
type solrFact struct {
	name, value string
	words       bool // it is no name or number of the server
}

func solrFacts(nameWidth float32, facts []solrFact) {
	for i, fact := range facts {
		ui.Key(fact.name)
		line := ui.Row().FillWidth().PadX(12).PadY(6).Gap(24)
		if i < len(facts)-1 {
			line = line.DrawOver(drawLowerEdge)
		}
		line.Children(func() {
			ui.Wrap(fact.name).FontSize(12).LineHeight(16).Color(mutedInk).Width(nameWidth - 24).Shrink(0)
			value := ui.Wrap(fact.value).FontSize(12).LineHeight(16).Color(ink).OverflowWrap(ui.OverflowWrapAnywhere).Basis(0).Grow(1)
			if !fact.words {
				value.Mono()
			}
		})
	}
}

// pair puts two things beside each other where the window is wide, as the web client.
func (p *solrPage) pair(left, right func()) {
	if ui.PageBounds().Width < 1280 {
		ui.Column().FillWidth().Gap(12).Children(func() { left(); right() })
		return
	}
	ui.Row().FillWidth().Gap(12).Children(func() {
		for i, half := range []func(){left, right} {
			ui.KeyInt(i)
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(12).Children(half)
		}
	})
}

// A table of a view, whose columns are so wide, or share what is left when they have no width.
// A negative width is that of a column a narrow window leaves out.

type solrColumn struct {
	name  string
	width float32
	share float32 // of a wide window, in place of the width
}

func solrTable(columns []solrColumn, rows int, cell func(row, column int)) {
	narrow := ui.PageBounds().Width < 1100
	line := func(height float32, last bool, cell func(column int)) {
		row := ui.Row().FillWidth().MinHeight(height).Items(ui.Center)
		if !last {
			row = row.DrawOver(drawLowerEdge)
		}
		row.Children(func() {
			for i, column := range columns {
				if column.width < 0 && narrow {
					continue
				}
				ui.KeyInt(i)
				box := ui.Row().PadRight(12).MinWidth(0).Gap(4).Items(ui.Center)
				if column.share > 0 && !narrow {
					box = box.Basis(0).Grow(column.share)
				} else if column.width != 0 {
					box = box.Width(max(column.width, -column.width)).Shrink(0)
				} else {
					box = box.Basis(0).Grow(1)
				}
				box.Children(func() { cell(i) })
			}
		})
	}
	ui.Column().FillWidth().Children(func() {
		line(25, false, func(i int) {
			if heading := columns[i].name; heading != "" {
				ui.Text(heading).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis()
			}
		})
		for row := range rows {
			ui.KeyInt(row)
			line(25, row == rows-1, func(column int) { cell(row, column) })
		}
	})
}

func solrCell(text string) ui.Box {
	return ui.Text(text).FontSize(12).LineHeight(16).Mono().Color(ink).Ellipsis().EllipsisTooltip(true)
}

// The views.

func (p *solrPage) declareDashboard(shown *solrView) {
	s := &shown.System
	started := solrAgo(s.Started, time.Now())
	if s.Uptime != nil && *s.Uptime > 0 {
		started += " (" + solrDuration(s.Uptime) + ")"
	}
	instance := []solrFact{{trIn("solrAdmin.dashboard.start", "Start"), started, true}}
	for _, fact := range []solrFact{{trIn("solrAdmin.dashboard.mode", "Mode"), s.Mode, false}, {tr("Solr Home"), s.Home, false}, {tr("Core Root"), s.CoreRoot, false}} {
		if fact.value != "" {
			instance = append(instance, fact)
		}
	}
	processors := "-"
	if s.Processors != nil {
		processors = fmt.Sprint(*s.Processors)
	}
	jvm := []solrFact{{tr("Runtime"), firstText(s.Runtime, "-"), false}, {tr("Processors"), processors, false}}
	if len(s.Args) > 0 {
		jvm = append(jvm, solrFact{tr("Args"), strings.Join(s.Args, " "), false})
	}
	p.pair(func() {
		solrCard("Instance", func() { solrFacts(128, instance) })
		solrCard("Versions", func() {
			solrFacts(128, []solrFact{{"solr-spec", firstText(s.Solr, "-"), false}, {"solr-impl", firstText(s.SolrBuild, "-"), false}, {"lucene-spec", firstText(s.Lucene, "-"), false}, {"lucene-impl", firstText(s.LuceneMade, "-"), false}})
			if shown.Outdated {
				rule()
				ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Center).Children(func() {
					amber := gfx.RGB(225, 113, 0) // in both themes, as in the web client
					ui.Icon(lucide.TriangleAlert).Size(14, 14).Color(amber).Shrink(0)
					ui.Wrap(tr("This Solr release is more than a year old. Consider upgrading.")).FontSize(12).LineHeight(16).Color(amber).Basis(0).Grow(1)
				})
			}
		})
		solrCard("JVM", func() { solrFacts(128, jvm) })
	}, func() {
		ui.Column().FillWidth().Pad(12).Gap(12).Radius(4).Border(1, hairline).Children(func() {
			ui.Text(tr("System")).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk)
			if s.MemoryPercent != nil {
				solrGauge("Physical Memory", s.MemoryPercent, solrSize(&s.MemoryUsed), solrSize(&s.MemoryTotal), false)
			}
			if s.SwapPercent != nil {
				solrGauge("Swap Space", s.SwapPercent, solrSize(&s.SwapUsed), solrSize(&s.SwapTotal), false)
			}
			if s.FilesMost > 0 && s.FilesUsed != nil {
				percent := *s.FilesUsed / s.FilesMost * 100
				solrGauge("File Descriptor Count", &percent, fmt.Sprintf("%.0f", *s.FilesUsed), fmt.Sprintf("%.0f", s.FilesMost), false)
			}
		})
		ui.Column().FillWidth().Pad(12).Radius(4).Border(1, hairline).Children(func() {
			solrGauge("JVM-Memory", s.HeapPercent, firstText(s.HeapUsed, "-"), firstText(s.HeapTotal, "-"), true)
		})
	})
	p.declareBelow()
}

// solrGauge tells how much of something is used.
func solrGauge(name string, percent *float64, used, most string, heading bool) {
	ui.Key(name)
	ui.Column().FillWidth().Gap(4).Children(func() {
		share, text := float32(0), "0%"
		if percent != nil {
			share = float32(min(max(*percent, 0), 100))
			text = fmt.Sprintf("%.1f%%", share)
		}
		ui.Row().FillWidth().Children(func() {
			label := ui.Text(tr(name)).FontSize(12).LineHeight(16).Color(ink)
			if heading {
				label.Weight(gfx.WeightMedium).Color(mutedInk)
			}
			ui.Spacer()
			ui.Text(text).FontSize(12).LineHeight(16).Color(ink)
		})
		ui.Progress(share / 100).Label(tr(name)).FillWidth().Height(8).Radius(4)
		ui.Text(used + " / " + most).FontSize(10).LineHeight(15).Mono().Color(mutedInk).Self(ui.End)
	})
}

func (p *solrPage) declareProperties(shown *solrView) {
	for i, property := range shown.Properties {
		ui.KeyInt(i)
		line := ui.Row().FillWidth().PadY(4).PadBottom(5).Gap(16)
		if i < len(shown.Properties)-1 {
			line = line.DrawOver(drawLowerEdge)
		}
		line.Children(func() {
			for part, tint := range []gfx.Color{ink, mutedInk} {
				ui.KeyInt(part)
				ui.Wrap(property[part]).FontSize(12).LineHeight(16).Mono().Color(tint).OverflowWrap(ui.OverflowWrapAnywhere).MinWidth(0).Basis(0).Grow(float32(1 + part))
			}
		})
	}
}

func (p *solrPage) declareLoggers(shown *solrView) {
	solrTable([]solrColumn{{name: tr("Logger")}, {name: tr("Level"), width: 96}, {name: tr("Set"), width: 96}}, len(shown.Loggers), func(row, column int) {
		switch logger := shown.Loggers[row]; {
		case column == 0:
			solrCell(logger.Name)
		case column == 1:
			solrBadge(firstText(logger.Level, "-"), false).MarginY(4)
		case logger.Set:
			ui.Icon(lucide.Check).Size(14, 14).Color(mutedInk).Label(tr("Set"))
		}
	})
}

func (p *solrPage) declareCores(shown *solrView) {
	ui.Row().FillWidth().PadBottom(12).Children(func() {
		ui.Spacer()
		if workButton("Create Core", primaryButton, &lucide.Plus).Clicked() {
			p.actions = solrActions{creating: true, set: "_default"}
		}
	})
	columns := []solrColumn{{name: trIn("solrAdmin.core.name", "Core")}, {name: tr("Docs"), width: 120}, {name: tr("Size"), width: -100}, {name: tr("Segs"), width: -70}, {name: tr("Uptime"), width: -110}, {name: tr("Actions"), width: 168}}
	shareByContent(columns, shown.Cores)
	solrTable(columns, len(shown.Cores), func(row, column int) {
		core := &shown.Cores[row]
		switch column {
		case 0:
			solrCell(core.Name).Weight(gfx.WeightMedium)
		case 1:
			solrCell(solrCount(core.Documents))
			if core.Deleted != nil && *core.Deleted > 0 {
				solrCell(fmt.Sprintf("(-%d)", *core.Deleted)).Color(mutedInk)
			}
		case 2:
			solrCell(solrSize(core.Size))
		case 3:
			solrCell(solrCount(core.Segments))
		case 4:
			solrCell(solrDuration(core.Uptime))
		case 5:
			for _, action := range []struct {
				solrAction
				icon gfx.Icon
			}{{solrReload, lucide.RefreshCcw}, {solrRename, lucide.FileText}, {solrSwap, lucide.Shuffle}, {solrUnload, lucide.Trash2}} {
				ui.Key(action.id)
				tint := ink
				if action.danger {
					tint = danger
				}
				what := action.name()
				button := ui.ButtonBase(what+" "+core.Name).Size(32, 24).MarginY(6).Radius(6).Center().Background(raised).Border(1, hairline).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(what)
				if button.Children(func() { ui.Icon(action.icon).Size(12, 12).Color(tint) }).Clicked() {
					p.askCommand(action.solrAction, core.Name)
				}
			}
		}
	})
	p.declareBelow()
}

// shareByContent shares a wide table out among its columns by what is widest in each, as the
// table of a browser does.
func shareByContent(columns []solrColumn, cores []solrCore) {
	canvas := ui.Canvas()
	heading, cell := gfx.TextStyle{Size: 12, Weight: gfx.WeightMedium}, gfx.TextStyle{Size: 12, Mono: true}
	const buttons = 4*32 + 3*4
	for i := range columns {
		widest := canvas.TextWidthStyle(columns[i].name, heading)
		for _, core := range cores {
			text := []string{core.Name, solrCount(core.Documents), solrSize(core.Size), solrCount(core.Segments), solrDuration(core.Uptime), ""}[i]
			widest = max(widest, canvas.TextWidthStyle(text, cell))
		}
		// Every cell but the last has room after it.
		columns[i].share = widest + 12
		if i == len(columns)-1 {
			columns[i].share = max(widest, buttons)
		}
	}
}

func (r *solrReplication) rows() [][4]string {
	if r == nil || !r.Leader {
		return nil
	}
	return [][4]string{
		{tr("Leader (Searching)"), firstText(r.Version, "-"), solrCount(r.Generation), firstText(r.Size, "-")},
		{tr("Leader (Replicable)"), solrCount(r.ReplicableVersion), solrCount(r.ReplicableGen), "-"},
	}
}

func (r *solrReplication) declare(heading string) {
	rows := r.rows()
	solrTable([]solrColumn{{name: heading}, {name: tr("Version"), width: 130}, {name: tr("Gen"), width: 60}, {name: tr("Size"), width: 76}}, len(rows), func(row, column int) {
		if column > 0 {
			solrCell(rows[row][column])
			return
		}
		ui.Text(rows[row][0]).FontSize(12).LineHeight(16).Color(ink).Ellipsis()
	})
}

func (p *solrPage) declareOverview(shown *solrView) {
	s := &shown.Stats
	current := "✗"
	if s.Current {
		current = "✓"
	}
	var instance []solrFact
	add := func(name, value string) {
		if value != "" {
			instance = append(instance, solrFact{name, value, false})
		}
	}
	add(tr("CWD"), shown.Directory)
	for _, core := range shown.Cores {
		if core.Name == p.core {
			add(trIn("solrAdmin.overview.instanceDir", "Instance"), core.Directory)
			add(trIn("solrAdmin.overview.data", "Data"), core.Data)
		}
	}
	if shown.Replication != nil {
		add(trIn("solrAdmin.overview.index", "Index"), shown.Replication.Path)
	}
	add(tr("Impl"), s.Directory)
	p.pair(func() {
		solrCard("Statistics", func() {
			solrFacts(160, []solrFact{{tr("Last Modified"), solrAgo(s.Modified, time.Now()), false}, {tr("Num Docs"), solrCount(s.Documents), false}, {tr("Max Doc"), solrCount(s.Most), false},
				{tr("Deleted Docs"), solrCount(s.Deleted), false}, {tr("Version"), solrCount(s.Version), false}, {tr("Segment Count"), solrCount(s.Segments), false}, {tr("Current"), current, true}})
		})
	}, func() {
		solrCard("Instance", func() { solrFacts(160, instance) })
	})
	ui.Column().Height(12).Shrink(0)
	p.pair(func() {
		solrCard("Replication", func() {
			if shown.Replication.rows() == nil {
				ui.Wrap(tr("No leader replication details for this core.")).FontSize(12).LineHeight(16).Color(mutedInk).PadX(12).PadY(8)
				return
			}
			ui.Column().FillWidth().PadX(12).Children(func() { shown.Replication.declare("") })
		})
	}, func() {
		solrCard("Healthcheck", func() {
			ui.Row().FillWidth().PadX(12).PadY(8).Children(func() {
				if shown.Ping == "OK" {
					solrBadge("OK", true)
					return
				}
				ui.Wrap(firstText(shown.Ping, tr("Ping request handler is not configured with a healthcheck file."))).FontSize(12).LineHeight(16).Color(mutedInk).Basis(0).Grow(1)
			})
		}).Grow(1)
	})
}

func (p *solrPage) declarePing(shown *solrView) {
	ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
		if badge := solrBadge(firstText(shown.Ping, "-"), shown.Ping == "OK"); shown.Ping != "OK" {
			badge.Background(danger.WithAlpha(0.15))
		}
		ui.Text(fmt.Sprintf("%.0f ms", shown.Milliseconds)).FontSize(14).Color(mutedInk)
	})
	p.declareBelow()
}

func (p *solrPage) declareSchema(shown *solrView) {
	s := &shown.Schema
	ui.Row().FillWidth().PadBottom(12).Gap(8).Items(ui.Center).Children(func() {
		if s.Key != "" {
			solrBadge(fmt.Sprintf("uniqueKey: %s", s.Key), false)
		}
		solrBadge(fmt.Sprintf("%d %s", len(s.Fields), tr("fields")), false)
		solrBadge(fmt.Sprintf("%d %s", len(s.Dynamic), tr("dynamic fields")), false)
		solrBadge(fmt.Sprintf("%d %s", s.Types, tr("field types")), false)
	})
	solrTable([]solrColumn{{name: tr("Name")}, {name: tr("Type"), width: 128}, {name: tr("Flags"), width: 80}}, len(s.Fields), func(row, column int) {
		field := &s.Fields[row]
		switch column {
		case 0:
			solrCell(field.Name)
			if field.Name == s.Key {
				ui.Row().Height(18).PadX(5).Radius(9).Background(primaryInk).Items(ui.Center).Children(func() { ui.Text("PK").FontSize(10).Color(onPrimary) })
			}
		case 1:
			solrCell(field.Type)
		case 2:
			solrCell(field.flags()).FontSize(10).Color(mutedInk)
		}
	})
	if len(s.Copies) > 0 {
		ui.Column().FillWidth().PadTop(16).Children(func() {
			ui.Text("copyFields").FontSize(12).LineHeight(20).Weight(gfx.WeightMedium).Color(mutedInk)
			for i, c := range s.Copies {
				ui.KeyInt(i)
				ui.Text(c.From + " → " + c.To).FontSize(12).LineHeight(16).Mono().Color(ink)
			}
		})
	}
	p.declareBelow()
}

func (p *solrPage) declareReplication(shown *solrView) {
	r := shown.Replication
	ui.Row().FillWidth().Gap(8).Children(func() {
		if enabled(textButton("Refresh Status", outlineButton, &lucide.RefreshCcw), !p.loading).Clicked() {
			ui.After(p.load)
		}
		if r == nil || !r.Leader {
			return
		}
		action, kind := solrEnable, primaryButton
		if r.Enabled {
			action, kind = solrDisable, dangerButton
		}
		if textButton(action.label, kind, nil).Clicked() {
			p.askCommand(action, p.core)
		}
	})
	if r == nil {
		ui.Text(tr("No replication details for this core.")).FontSize(14).Color(mutedInk).MarginTop(16)
		p.declareBelow()
		return
	}
	ui.Column().FillWidth().MaxWidth(672).PadTop(16).Gap(16).Children(func() {
		if r.Leader {
			r.declare(tr("Index"))
			on := "✗"
			if r.Enabled {
				on = "✓"
			}
			solrCard("Settings (Leader)", func() {
				solrFacts(192, []solrFact{{"replication enable:", on, true}, {"replicateAfter:", firstText(strings.Join(r.After, ", "), "-"), false}})
			})
			return
		}
		solrCard("Settings (Follower)", func() {
			var facts []solrFact
			for _, fact := range shown.Follower {
				facts = append(facts, solrFact{fact[0], fact[1], false})
			}
			solrFacts(192, facts)
		})
	})
	p.declareBelow()
}

func (p *solrPage) declareSegments(shown *solrView) {
	solrTable([]solrColumn{{name: tr("Segment"), width: 0}, {name: tr("Docs"), width: 100}, {name: tr("Deleted"), width: -100}, {name: tr("Size"), width: 100}, {name: tr("Age"), width: -220}, {name: tr("Source"), width: -100}}, len(shown.Segments), func(row, column int) {
		s := &shown.Segments[row]
		text := []string{s.Name, s.Documents, s.Deleted, solrSize(s.Size), s.Age, s.Source}[column]
		solrCell(firstText(text, "-"))
	})
}

func (p *solrPage) declareAnalysis() {
	a := &p.analysis
	run := false
	field := func(label string, value *string, example string) ui.Box {
		return ui.Column().Gap(2).Children(func() {
			fieldLabel(tr(label))
			run = ui.TextField(value, tr(label), example).FillWidth().Height(32).Mono().FontSize(12).Submitted() || run
		})
	}
	ui.Row().FillWidth().Gap(8).Items(ui.End).PadBottom(12).Children(func() {
		field("Field name", &a.field, "code").Width(140).Shrink(0)
		field("Index value", &a.text, tr("Text indexed into the field")).Basis(0).Grow(1)
		field("Query value (optional)", &a.query, tr("Query text analyzed at query time")).Basis(0).Grow(1)
		run = enabled(textButton("Analyse", primaryButton, nil), !a.busy && strings.TrimSpace(a.field) != "" && a.text != "").Clicked() || run
	})
	if run {
		ui.After(p.analyse)
	}
	if a.failure != "" {
		ui.Wrap(a.failure).FontSize(14).LineHeight(20).Color(danger).FillWidth().MarginBottom(12)
	}
	if a.result == nil {
		return
	}
	if len(a.result.Index)+len(a.result.Query) == 0 {
		ui.Text(tr("No analysis stages returned. Check the field name.")).FontSize(14).Color(mutedInk)
	}
	chain := func(title string, stages []solrStage) {
		if len(stages) == 0 {
			return
		}
		ui.Key(title)
		ui.Column().FillWidth().PadBottom(12).Gap(4).Children(func() {
			ui.Text(strings.ToUpper(tr(title))).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk)
			for i, stage := range stages {
				ui.KeyInt(i)
				ui.Row().FillWidth().Pad(8).Gap(12).Radius(4).Border(1, hairline).Children(func() {
					name := stage.Name[strings.LastIndexByte(stage.Name, '.')+1:]
					ui.Text(name).FontSize(10).LineHeight(20).Mono().Color(mutedInk).Width(256).Shrink(0).Ellipsis().Hit(ui.ID(), stage.Name).Tooltip(stage.Name)
					ui.Flow().Basis(0).Grow(1).Gap(4).Children(func() {
						for j, token := range stage.Tokens {
							ui.KeyInt(j)
							solrChip(token)
						}
					})
				})
			}
		})
	}
	chain("Index chain", a.result.Index)
	chain("Query chain", a.result.Query)
}
