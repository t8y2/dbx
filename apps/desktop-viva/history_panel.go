package main

import (
	"slices"
	"strconv"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// historyPanel lists what ran. What it shows and how it behaves follows QueryHistory.vue
// and historyStore.ts.
type historyPanel struct {
	entries []historyEntry
	total   int
	next    *historyCursor
	loading bool
	more    bool // the next page is loading
	failure string
	list    ui.ListState

	field     ui.Field
	filter    historyFilter
	asked     historyFilter // what was last searched for
	due       time.Duration // when a changed filter is searched for, or 0
	search    int           // tells the reply of the last search from one it replaced
	tools     []string      // the MCP tools seen so far
	toolsOpen bool

	scope historyScopes
	dates historyDates

	shown    historyDetails
	menu     string // the entry whose menu is open
	question historyQuestion
}

// historyFilter is what the bar narrows the list to. It is compared to see a change, so
// what is not comparable has a revision.
type historyFilter struct {
	source, kind, text, tool string
	from, to                 time.Time
	scope                    int
}

const (
	sqlSource = "sql"
	mcpSource = "mcp"

	historyPageSize  = 100
	historyRowHeight = 80
	historyPause     = 250 * time.Millisecond // between typing and searching
)

type historyKind struct{ value, label string }

var historyKinds = map[string][]historyKind{
	sqlSource: {{"all", "All"}, {"query", "Queries"}, {"data_change", "Data changes"}, {"schema_change", "Schema changes"}, {"failed", "Failed"}},
	mcpSource: {{"all", "All"}, {"failed", "Failed"}, {"succeeded", "Succeeded"}},
}

var sourceNames = map[string]string{sqlSource: "SQL Queries", mcpSource: "MCP Calls"}

// start is the panel as it opens, without the filters of before.
func (h *historyPanel) start(w *workspace) {
	*h = historyPanel{search: h.search, filter: historyFilter{source: sqlSource, kind: "all"}}
	h.list.Passive = true
	h.refresh(w)
	h.scope.load(w)
}

// historyChanged reads the list again after something was recorded.
func (w *workspace) historyChanged() {
	if w.dock.open == historyDock {
		w.dock.history.refresh(w)
		w.dock.history.scope.load(w)
	}
}

func (h *historyPanel) request() historySearch {
	f := h.filter
	search := historySearch{Text: f.text, Source: f.source, Tool: f.tool, Limit: historyPageSize, Connections: h.scope.connections, Databases: h.scope.databases}
	switch f.kind {
	case "all":
	case "failed", "succeeded":
		succeeded := f.kind == "succeeded"
		search.Success = &succeeded
	default:
		search.Kind = f.kind
	}
	// The storage compares times as text, in UTC with milliseconds.
	const layout = "2006-01-02T15:04:05.000Z"
	if !f.from.IsZero() {
		search.StartedAt = f.from.UTC().Format(layout)
	}
	if !f.to.IsZero() {
		search.EndedAt = f.to.AddDate(0, 0, 1).Add(-time.Millisecond).UTC().Format(layout)
	}
	return search
}

// refresh reads the first page of what the filters ask for.
func (h *historyPanel) refresh(w *workspace) {
	h.asked, h.due, h.loading, h.more = h.filter, 0, true, false
	h.read(w, h.request(), func(page historyPage) { h.entries = page.Entries })
}

func (h *historyPanel) loadMore(w *workspace) {
	if h.next == nil || h.loading || h.more {
		return
	}
	h.more = true
	request := h.request()
	request.Cursor = h.next
	h.read(w, request, func(page historyPage) { h.entries = append(h.entries, page.Entries...) })
}

func (h *historyPanel) read(w *workspace, request historySearch, take func(historyPage)) {
	h.search++
	search := h.search
	h.failure = ""
	w.background.run(func() func() {
		page, err := w.core.searchHistory(request)
		return func() {
			if h.search != search {
				return
			}
			h.loading, h.more = false, false
			if err != nil {
				h.failure = err.Error()
				return
			}
			take(page)
			h.total, h.next = page.Total, page.Next
			for i := range page.Entries {
				if tool := page.Entries[i].Tool; tool != "" && !slices.Contains(h.tools, tool) {
					h.tools = append(h.tools, tool)
				}
			}
			slices.Sort(h.tools)
		}
	})
}

// remove deletes an entry, or all of a source, and lists what is left.
func (h *historyPanel) remove(w *workspace, work func() error) {
	w.background.run(func() func() {
		err := work()
		return func() {
			w.report(err)
			w.historyChanged()
		}
	})
}

// followFilter searches again when the filters changed, after a pause for typing.
func (h *historyPanel) followFilter(w *workspace) {
	canvas := ui.Canvas()
	h.filter.text = h.field.Text()
	if h.filter != h.asked {
		h.asked, h.due = h.filter, canvas.Now()+historyPause
	}
	if h.due == 0 {
		return
	}
	if canvas.Now() < h.due {
		canvas.RequestFrameIn(h.due - canvas.Now())
		return
	}
	h.refresh(w)
}

func (h *historyPanel) declare(w *workspace) {
	h.declareHeader(w)
	ui.Column().FillWidth().Shrink(0).Children(func() {
		h.declareSources()
		h.declareSearch(w)
		h.declareChips()
	})
	rule()
	h.declareList(w)
	h.followFilter(w)
	h.shown.declare(w)
	h.question.declare(w)
}

func (h *historyPanel) declareHeader(w *workspace) {
	ui.Row().FillWidth().Height(35).Shrink(0).PadX(8).Gap(4).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		ui.Text(tr("History")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		if h.total > 0 {
			ui.Text(strconv.Itoa(h.total)).FontSize(10).Color(mutedInk)
		}
		ui.Spacer()
		if h.total > 0 && dockButton("Clear History", lucide.Trash2).Clicked() {
			h.question = historyQuestion{open: true, source: h.filter.source}
		}
		if enabled(dockButton("Refresh", lucide.RefreshCw), !h.loading).Clicked() {
			h.refresh(w)
		}
		label, icon := "Maximize", lucide.Maximize2
		if w.dock.maximized {
			label, icon = "Restore", lucide.Minimize2
		}
		if dockButton(label, icon).Clicked() {
			ui.After(func() { w.dock.maximized = !w.dock.maximized })
		}
		if dockButton("Close", lucide.X).Clicked() {
			ui.After(func() { w.openDock(noDock) })
		}
	})
	rule()
}

// dockButton is a button in the header of a panel.
func dockButton(label string, icon gfx.Icon) ui.Box {
	button := ui.ButtonBase(tr(label)).Size(20, 20).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(label))
	return button.Children(func() { ui.Icon(icon).Size(16, 16).Color(ink) })
}

// filterButton is a choice of the bar, filled when it is the one in use.
func filterButton(label string, height, pad float32, chosen bool) ui.Box {
	fill, edge, color := paper, hairline, ink
	if chosen {
		fill, edge, color = primaryInk, primaryInk, onPrimary
	}
	button := ui.ButtonBase(tr(label)).Height(height).Shrink(0).PadX(pad).Radius(6).Border(1, edge).Background(fill).Items(ui.Center).Focus(focusLook())
	return button.Children(func() { ui.Text(tr(label)).FontSize(12).Color(color).PadBottom(1) })
}

func (h *historyPanel) declareSources() {
	ui.Row().PadX(8).PadTop(8).Gap(4).Children(func() {
		for _, source := range []string{sqlSource, mcpSource} {
			ui.Key(source)
			if filterButton(sourceNames[source], 28, 12, h.filter.source == source).Clicked() {
				h.filter.source, h.filter.kind, h.filter.tool = source, "all", ""
			}
		}
	})
	// The filters scroll sideways in a narrow panel.
	ui.Scroll().Sideways().FillWidth().Height(32).Shrink(0).Row().Children(func() {
		ui.Row().PadX(8).PadTop(8).Gap(4).Shrink(0).Children(func() {
			for _, kind := range historyKinds[h.filter.source] {
				ui.Key(kind.value)
				if filterButton(kind.label, 24, 8, h.filter.kind == kind.value).Clicked() {
					h.filter.kind = kind.value
				}
			}
		})
	})
}

func (h *historyPanel) declareSearch(w *workspace) {
	ui.Row().FillWidth().Height(28).Shrink(0).PadX(8).Gap(4).Items(ui.Center).Children(func() {
		mcp := h.filter.source == mcpSource
		if mcp {
			h.declareTools()
		}
		field := ui.Row().Basis(0).Grow(1).Height(20).Radius(6).Border(1, hairline).PadX(3).Items(ui.Center)
		field.Children(func() {
			if !mcp {
				ui.Icon(lucide.Search).Size(12, 12).Shrink(0).Color(mutedInk).MarginRight(4)
			}
			ui.TextFieldBase(&h.field, tr("Search history..."), tr("Search history...")).Basis(0).Grow(1).FillHeight().FontSize(12).PlaceholderColor(mutedInk)
		})
		h.dates.declare(&h.filter)
		h.scope.declare(w, &h.filter)
	})
}

// declareTools chooses the MCP tool whose calls are listed.
func (h *historyPanel) declareTools() {
	name := h.filter.tool
	if name == "" {
		name = tr("All tools")
	}
	button := ui.ButtonBase(name).Height(20).MaxWidth(208).Shrink(0).PadX(4).Gap(4).Radius(6).Border(1, hairline).Background(paper).Items(ui.Center).
		Focus(focusLook()).Tooltip(tr("Filter by MCP tool name..."))
	button.Children(func() {
		ui.Text(name).FontSize(12).Color(ink).Ellipsis()
		ui.Icon(lucide.ChevronDown).Size(12, 12).Shrink(0).Color(ink)
	})
	if button.Clicked() {
		h.toolsOpen = !h.toolsOpen
	}
	ui.Menu(button, &h.toolsOpen, func(menu *ui.MenuItems) {
		smallMenu(menu)
		for _, tool := range append([]string{""}, h.tools...) {
			label := tool
			if tool == "" {
				label = tr("All tools")
			}
			if menu.Item(label).Chosen(h.filter.tool == tool).Clicked() {
				h.filter.tool = tool
			}
		}
	})
}

// narrowButton opens what narrows the list, tinted while it does.
func narrowButton(label string, icon gfx.Icon, active bool) ui.Box {
	fill, edge, color, hover := gfx.Color{}, hairline.WithAlpha(hairline.Alpha*0.7), mutedInk, accent
	if active {
		fill, edge, color, hover = primaryInk.WithAlpha(0.1), primaryInk.WithAlpha(0.4), primaryInk, primaryInk.WithAlpha(0.15)
	}
	button := ui.ButtonBase(tr(label)).Size(20, 20).Shrink(0).Radius(6).Border(1, edge).Background(fill).Center().
		Hover(ui.Look{}.Background(hover)).Focus(focusLook()).Tooltip(tr(label))
	return button.Children(func() { ui.Icon(icon).Size(12, 12).Color(color) })
}

// declareChips tells the dates and connections the list is narrowed to, each with a button
// to stop that.
func (h *historyPanel) declareChips() {
	dates, scope := h.filter.dates(), h.scope.summary()
	if dates == "" && scope == "" {
		return
	}
	ui.Flow().FillWidth().PadSides(0, 8, 8, 8).Gap(4).Children(func() {
		if dates != "" {
			if narrowChip("Time range", lucide.CalendarClock, trf("Execution time: %s", dates)) {
				h.dates.show(&h.filter)
			}
			if clearChip("Clear") {
				h.filter.from, h.filter.to = time.Time{}, time.Time{}
			}
		}
		if scope != "" {
			if narrowChip("Connection and database", lucide.ListFilter, scope) {
				h.scope.open = true
			}
			if clearChip("Reset") {
				h.scope.choose(&h.filter, nil, nil)
			}
		}
	})
}

func narrowChip(label string, icon gfx.Icon, text string) bool {
	ui.Key(label)
	chip := ui.ButtonBase(tr(label)).Height(22.5).PadX(6).Gap(4).Radius(6).Border(1, primaryInk.WithAlpha(0.3)).Background(primaryInk.WithAlpha(0.1)).Items(ui.Center).
		Hover(ui.Look{}.Background(primaryInk.WithAlpha(0.15))).Focus(focusLook()).Tooltip(tr(label))
	chip.Children(func() {
		ui.Icon(icon).Size(12, 12).Shrink(0).Color(primaryInk)
		ui.Text(text).FontSize(11).Weight(gfx.WeightMedium).Color(primaryInk).Ellipsis()
	})
	return chip.Clicked()
}

func clearChip(label string) bool {
	button := ui.ButtonBase(tr(label)).Size(20, 20).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(label))
	button.Children(func() { ui.Icon(lucide.X).Size(12, 12).Color(mutedInk) })
	return button.Clicked()
}

func (h *historyPanel) declareList(w *workspace) {
	if len(h.entries) == 0 {
		h.declareEmpty()
		return
	}
	ui.List(&h.list, len(h.entries), func(row ui.ListRow) { h.declareRow(w, row) }).Label(tr("History")).FillWidth().Basis(0).Grow(1)
	if h.next == nil {
		return
	}
	rule()
	more := ui.ButtonBase(tr("Load more")).FillWidth().Height(31).Shrink(0).Gap(4).Center().Hover(ui.Look{}.Background(accent)).Focus(focusLook()).Disabled(h.more)
	more.Children(func() {
		label := "Load more"
		if h.more {
			label = "Loading..."
			ui.Spinner().Size(14, 14)
		}
		ui.Text(tr(label)).FontSize(12).Color(mutedInk)
	})
	if more.Clicked() {
		h.loadMore(w)
	}
}

func (h *historyPanel) declareEmpty() {
	ui.Row().FillWidth().PadX(12).PadY(32).Gap(8).Justify(ui.Center).Items(ui.Center).Children(func() {
		text, color := tr("No history yet"), mutedInk
		switch {
		case h.loading:
			ui.Spinner().Size(14, 14)
			text = tr("Loading...")
		case h.failure != "":
			text, color = h.failure, danger
		case h.filter != historyFilter{source: h.filter.source, kind: "all", scope: h.filter.scope} || h.scope.summary() != "":
			text = tr("No history matches the current filters")
		}
		ui.Wrap(text).FontSize(12).Color(color)
	})
}

func (h *historyPanel) declareRow(w *workspace, row ui.ListRow) {
	entry := &h.entries[row.Index]
	back := gfx.Color{}
	if h.shown.open && h.shown.entry.ID == entry.ID || h.menu == entry.ID {
		back = accent
	}
	row.Element.FillWidth().Height(historyRowHeight).PadX(8).PadTop(6).PadBottom(7).Background(back).Draw(func(d *ui.DrawContext) {
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + d.Rect.Height - 1, Width: d.Rect.Width, Height: 1}, hairline.WithAlpha(hairline.Alpha*0.5))
	})
	row.Element.Children(func() {
		card := ui.ButtonBase(entry.title()).Column().Items(ui.Stretch).Justify(ui.Start).Basis(0).Grow(1).FillHeight().PadX(8).PadY(6).Radius(8).
			Border(1, hairline).Background(cardFill).Shadow(gfx.ShadowSM).
			Hover(ui.Look{}.Border(primaryInk.WithAlpha(0.3)).Background(accent.WithAlpha(accent.Alpha * 0.4).Over(cardFill))).Focus(focusLook())
		card.Children(func() { entry.declareCard() })
		if card.Clicked() {
			h.shown.show(w, *entry)
		}
		h.declareMenu(w, card, entry)
	})
}

func (e *historyEntry) declareCard() {
	ui.Row().FillWidth().Height(20).Shrink(0).Gap(4).Items(ui.Center).Children(func() {
		badge := kindNames[e.kind()][1]
		if e.fromMCP() {
			badge = "MCP"
		}
		ui.Row().Size(36, 20).Shrink(0).Radius(6).Border(1, hairline).Center().Children(func() {
			ui.Text(badge).FontSize(10).Color(mutedInk)
		})
		ui.Text(e.title()).PadBottom(1).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Shrink(1).MinWidth(0)
		ui.Spacer()
		ui.Text(e.time().Format("01-02 15:04")).PadBottom(1).FontSize(12).Color(mutedInk).Shrink(0)
	})
	ui.Text(e.subtitle()).FontSize(12).LineHeight(16).Mono().Color(mutedInk).Ellipsis().FillWidth().MarginTop(2)
	ui.Row().FillWidth().Height(16).Shrink(0).MarginTop(2).Gap(4).Items(ui.Center).Children(func() {
		ui.Icon(lucide.Database).Size(12, 12).Shrink(0).Color(mutedInk)
		ui.Text(e.place()).PadBottom(1).FontSize(12).Color(mutedInk).Ellipsis().Shrink(1).MinWidth(0)
		ui.Spacer()
		text, color := "Failed", failedInk
		if e.Success {
			text, color = formatDuration(e.Milliseconds), ranInk
		}
		ui.Text(tr(text)).PadBottom(1).FontSize(12).Color(color).Shrink(0)
	})
}

var cardFill gfx.Color // --card

var _ = themed(func(pick shades) { cardFill = pick(paper, gfx.RGB(27, 27, 30)) })

var ranInk, failedInk = gfx.RGB(0, 201, 80), gfx.RGB(251, 44, 54) // green-500 and red-500

func (h *historyPanel) declareMenu(w *workspace, card ui.Box, entry *historyEntry) {
	open := false
	ui.ContextMenu(card, func(menu *ui.MenuItems) {
		open = true
		menu.RowHeight(24)
		menu.FontSize(13)
		if menu.Item(tr("View details")).Clicked() {
			h.shown.show(w, *entry)
		}
		if !entry.fromMCP() {
			if menu.Item(tr("Restore to editor")).Clicked() {
				restored := *entry
				ui.After(func() { w.restoreHistory(&restored) })
			}
			if menu.Item(tr("Copy SQL")).Clicked() {
				w.copyText(entry.SQL)
			}
		}
		if menu.Item(tr("Delete")).Destructive().Clicked() {
			h.question = historyQuestion{open: true, id: entry.ID}
		}
	})
	if open != (h.menu == entry.ID) {
		h.menu = ""
		if open {
			h.menu = entry.ID
		}
		ui.Canvas().RequestFrame()
	}
}

// copyText puts text on the clipboard and says so.
func (w *workspace) copyText(text string) {
	if err := app.SetClipboardText(text); err != nil {
		w.toaster.Show(trf("Copy failed: %s", err.Error()), "", ui.ToastError)
		return
	}
	w.toaster.Show(tr("Copied"), "", ui.ToastDefault)
}

// historyQuestion asks before an entry or a whole source is deleted.
type historyQuestion struct {
	open   bool
	id     string // the entry, or "" for all of source
	source string
}

func (q *historyQuestion) declare(w *workspace) {
	if !q.open {
		return
	}
	title, message := "Delete", tr("Delete this history entry?")
	if q.id == "" {
		title, message = "Clear History", trf("Clear all %s history?", tr(sourceNames[q.source]))
	}
	ui.Key("history question")
	ui.Part("cancel")
	cancelID := ui.ID()
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: tr(title), width: 400, focus: cancelID}.declare(func() {
		ui.Wrap(tr(message)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		confirmed = textButton(tr("Execute"), dangerButton, nil).Clicked()
	})
	if cancel || confirmed || dismissed || closed {
		q.open = false
	}
	if confirmed {
		id, source := q.id, q.source
		w.dock.history.remove(w, func() error {
			if id == "" {
				return w.core.clearHistory(source)
			}
			return w.core.deleteHistory(id)
		})
	}
}
