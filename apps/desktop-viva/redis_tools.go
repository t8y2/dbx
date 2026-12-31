package main

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// keyTypes are the types keys can be filtered by, and their names.
var keyTypes = options{
	{"", "All Key Types"}, {"string", "String"}, {"hash", "Hash"}, {"list", "List"}, {"set", "Set"}, {"zset", "Sorted Set"},
	{"json", "JSON"}, {"stream", "Stream"}, {"timeseries", "Time Series"},
}

func (l *keyList) declareTools() {
	ui.Column().FillWidth().Shrink(0).Pad(8).PadBottom(9).Gap(8).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().FillWidth().Height(26).Gap(6).Items(ui.Center).Children(func() {
			ui.Row().Height(26).Pad(3).Shrink(0).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
				for _, mode := range []struct {
					mode keySearch
					name string
				}{{searchNames, "Key"}, {searchValues, "Value"}, {searchBoth, "All"}} {
					ui.Key(mode.name)
					if searchModeButton(mode.name, l.mode == mode.mode).Clicked() && l.mode != mode.mode {
						l.mode = mode.mode
						ui.After(l.submit)
					}
				}
			})
			ui.Text(tr(l.countText())).FontSize(12).Color(mutedInk).Basis(0).Grow(1).MinWidth(0).TextEnd().Ellipsis().EllipsisTooltip(true)
			ui.Row().Shrink(0).Gap(4).Items(ui.Center).Children(l.declareActions)
		})
		ui.Row().FillWidth().Height(32).Gap(6).Items(ui.Center).Children(func() {
			l.declareSearch()
			ui.Row().Shrink(0).Gap(4).Children(func() {
				if l.mode == searchNames && toggleButton("Fuzzy", "Fuzzy match: search keys by plain text contains", lucide.Asterisk, l.fuzzy).Clicked() {
					l.fuzzy = !l.fuzzy
					ui.After(l.submit)
				}
				only := toggleButton("No expiry only", "Show only keys without TTL in loaded results", lucide.Clock, l.persistent)
				if enabled(only, !l.sweeping()).Clicked() {
					l.persistent = !l.persistent
					ui.After(l.refilter)
				}
			})
		})
	})
}

func searchModeButton(label string, chosen bool) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(20).PadX(8).Shrink(0).Center().Radius(4).Focus(focusLook())
	tint := mutedInk
	if chosen {
		button.Background(paper).Shadow(gfx.ShadowSM)
		tint = ink
	} else if button.State().Hovered {
		tint = ink
	}
	return button.Children(func() { ui.Text(tr(label)).FontSize(12).Color(tint) })
}

// toggleButton is a button beside the search that stays pressed.
func toggleButton(label, about string, icon gfx.Icon, on bool) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(32).PadX(8).Gap(6).Shrink(0).Center().Radius(6).Tooltip(tr(about)).Focus(focusLook())
	tint := mutedInk
	if on {
		tint = ink
		button.Background(ink.WithAlpha(0.1)).Hover(ui.Look{}.Background(ink.WithAlpha(0.15)))
	} else {
		button.Border(1, hairline).Hover(ui.Look{}.Background(accent))
		if button.State().Hovered {
			tint = ink
		}
	}
	return button.Children(func() {
		ui.Icon(icon).Size(14, 14).Color(tint)
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(tint)
	})
}

// refilter shows the keys that were read under filters that changed.
func (l *keyList) refilter() {
	l.clearChosen()
	l.arrange()
}

func (l *keyList) searchShown() bool {
	if l.edited {
		return false
	}
	return l.persistent || l.kind != "" || l.searches()
}

func (l *keyList) declareActions() {
	page, idle, writes := l.page, !l.busy(), !l.page.readOnly()
	count := len(l.chosen)
	if count > 0 {
		if enabled(plainButton(tr("Clear"), ink), idle).Clicked() {
			ui.After(l.clearChosen)
		}
		if enabled(toolIcon(tr("Set expiry"), lucide.Clock, ink), idle && writes).Clicked() {
			ui.After(func() { page.expiry.begin(l.chosenKeys()) })
		}
		deleting := ui.ButtonBase(tr("Delete selected keys")).Height(24).Shrink(0).PadX(8).Gap(6).Center().Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
		deleting.Children(func() {
			ui.Icon(lucide.Trash2).Size(14, 14).Color(danger)
			ui.Text(fmt.Sprint(count)).FontSize(12).Weight(gfx.WeightMedium).Color(danger)
		})
		if enabled(deleting, idle && writes).Clicked() {
			ui.After(func() { l.askDelete("Selected keys", l.chosenKeys(), l.limited() || l.persistent || l.kind != "") })
		}
	} else if !l.searchShown() && (len(l.shown) > 0 || l.more) {
		label, about := "Select all", trf("Select all keys (%s)", keyHint("Mod+A"))
		if page.grouped() {
			label, about = "Select loaded matches", tr("Select loaded matches")
		}
		if enabled(plainButton(tr(label), ink).Tooltip(about), idle).Clicked() {
			ui.After(l.chooseEvery)
		}
	}
	if count == 0 && enabled(toolIcon(tr("Restore backup"), lucide.Upload, ink), idle && writes).Clicked() {
		ui.After(func() { page.beginTransfer(restoreKeys, nil) })
	}
	if l.job != nil && l.job.kind == loadJob {
		ui.Row().Size(24, 24).Shrink(0).Center().Children(func() { ui.Spinner().Size(14, 14) })
	} else if enabled(toolIcon(tr("Refresh"), lucide.RefreshCw, ink), idle).Clicked() {
		ui.After(l.load)
	}
	if enabled(toolIcon(tr("Create key"), lucide.Plus, ink), writes).Clicked() {
		ui.After(func() { page.create.begin(page, "") })
	}
}

// toolIcon is the web client's ghost icon Button at h-6 w-6.
func toolIcon(label string, icon gfx.Icon, tint gfx.Color) ui.Box {
	return ui.ButtonBase(label).Size(24, 24).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(label).
		Children(func() { ui.Icon(icon).Size(14, 14).Color(tint) })
}

func (l *keyList) searchHint() string {
	switch {
	case l.mode == searchBoth:
		return "key or value contains..."
	case l.mode == searchValues:
		return "value contains..."
	case l.fuzzy:
		return "key contains..."
	}
	return "pattern (e.g. user:*)"
}

// suggestions are the entries of the open list below the search: the history, or the
// templates of the connection that have the text in them.
func (l *keyList) suggestions() []string {
	if l.history {
		return l.page.searchHistory()
	}
	if !l.templates || l.mode != searchNames {
		return nil
	}
	query := strings.ToLower(l.query())
	return slices.DeleteFunc(slices.Clone(l.page.look().Templates), func(template string) bool {
		return !strings.Contains(strings.ToLower(template), query)
	})
}

func (l *keyList) closeSuggestions() { l.history, l.templates, l.place = false, false, -1 }

func (l *keyList) declareSearch() {
	entries := l.suggestions()
	box := ui.Row().Basis(0).Grow(1).MinWidth(0).Height(32).Radius(6).Border(1, hairline).Background(paper).Shadow(gfx.ShadowSM).PadLeft(9).PadRight(5).Gap(8).Items(ui.Center)
	box.Children(func() {
		ui.Icon(lucide.Search).Size(14, 14).Shrink(0).Color(mutedInk.WithAlpha(mutedInk.Alpha * 0.8))
		field := ui.TextFieldBase(&l.field, tr("Search keys"), tr(l.searchHint())).Basis(0).Grow(1).MinWidth(0).FillHeight().FontSize(14).PlaceholderColor(mutedInk).
			OnKey(func(event gfx.KeyEvent) gfx.EventResult { return l.searchKey(event, entries) })
		focused := field.State().Focused
		if focused {
			box.Border(1, primaryInk.WithAlpha(0.6)).Ring(2, primaryInk.WithAlpha(0.2))
			if !l.focused && !l.history || field.Changed() && !l.templates {
				l.history, l.templates, l.place = false, true, 0
			}
		} else {
			l.templates = false
		}
		l.focused = focused
		if l.page.seeking {
			l.page.seeking = false
			field.RequestFocus()
		}
		toggle := ui.ButtonBase(tr("Search history")).Size(16, 16).Shrink(0).Radius(4).Center().Tooltip(tr("Search history"))
		toggle.Children(func() { ui.Icon(lucide.ChevronDown).Size(12, 12).Color(mutedInk) })
		if toggle.Clicked() {
			l.history, l.templates, l.place = !l.history, false, -1
			field.RequestFocus()
		}
	})
	if !l.history && len(entries) == 0 {
		return
	}
	open := true
	ui.Popover(box, &open, ui.PopoverSpec{MatchAnchorWidth: true, Padding: 4, Instant: true, KeepOpenOnAnchor: true}, func() {
		if len(entries) == 0 {
			ui.Text(tr("No history yet")).FontSize(12).Color(mutedInk).PadX(12).PadY(8)
			return
		}
		ui.Scroll().FillWidth().MaxHeight(240).Children(func() {
			for i, entry := range entries {
				l.declareSuggestion(i, entry)
			}
		})
	})
	if !open {
		l.closeSuggestions()
	}
}

func (l *keyList) declareSuggestion(i int, entry string) {
	ui.KeyInt(i)
	row := ui.ButtonBase(entry).FillWidth().Height(28).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(accent))
	if i == l.place {
		row.Background(accent)
	}
	row.Children(func() {
		ui.Text(entry).FontSize(12).Mono().Color(ink).Ellipsis().Basis(0).Grow(1).MinWidth(0)
		if l.history {
			forget := ui.ButtonBase(tr("Remove from history")).Size(16, 16).Shrink(0).Radius(4).Center()
			forget.Children(func() { ui.Icon(lucide.X).Size(12, 12).Color(mutedInk) })
			if forget.Clicked() {
				ui.After(func() { l.page.changeHistory(func(entries []string) []string { return without(entries, entry) }) })
			}
		}
	})
	if row.Clicked() {
		l.use(entry)
	}
}

// use puts a suggestion in the field, to be finished and searched for with Enter.
func (l *keyList) use(entry string) {
	l.field.SetText(entry)
	l.closeSuggestions()
	l.page.seeking = true
}

func (l *keyList) searchKey(event gfx.KeyEvent, entries []string) gfx.EventResult {
	handled := gfx.EventResult{Handled: true, Repaint: true}
	if event.Release {
		return gfx.EventResult{}
	}
	open := l.history || len(entries) > 0
	switch event.Key {
	case gfx.KeyDown, gfx.KeyUp:
		if !open || len(entries) == 0 {
			return gfx.EventResult{}
		}
		step := 1
		if event.Key == gfx.KeyUp {
			step = -1
		}
		l.place = min(max(l.place+step, 0), len(entries)-1)
	case gfx.KeyEnter:
		if open && l.place >= 0 && l.place < len(entries) {
			l.use(entries[l.place])
			return handled
		}
		l.closeSuggestions()
		l.page.workspace.background.post(l.submit)
	case gfx.KeyEscape:
		if open {
			l.closeSuggestions()
			return handled
		}
		if l.field.Text() == "" && !l.searches() {
			return gfx.EventResult{}
		}
		l.field.SetText("")
		l.page.workspace.background.post(l.submit)
	default:
		return gfx.EventResult{}
	}
	return handled
}

// declareFilters is the bar with what narrows and arranges the keys.
func (l *keyList) declareFilters() {
	page := l.page
	ui.Flow().FillWidth().Shrink(0).PadX(8).PadY(4).PadBottom(5).Gap(4).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		grid := ui.ButtonBase(tr("Key-value grid")).Height(24).PadX(8).Shrink(0).Center().Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).
			Children(func() { ui.Text(tr("Key-value grid")).FontSize(12).Weight(gfx.WeightMedium).Color(ink) })
		if enabled(grid, !l.busy() && len(l.shown) > 0).Clicked() {
			ui.After(func() { page.grid.begin(page) })
		}
		types := slices.Clone(keyTypes)
		types[0].name = tr("All Key Types") // the others are called so in every language
		kind, box := choose("Filter keys by type", l.kind, types)
		enabled(box.FontSize(12), !l.busy())
		if kind != l.kind {
			l.useKind(kind)
			ui.Canvas().RequestFrame()
		}
		l.declareGrouping()
		if !l.flat() {
			if enabled(pressedButton("Compact tree", l.compact), !l.busy() && !l.more).Clicked() {
				l.compact, l.stale = !l.compact, true
				page.workspace.keepLayout(func(layout *layout) { layout.RedisCompact = l.compact })
				ui.Canvas().RequestFrame()
			}
		}
		if enabled(plainButton(tr("Grouping rules"), ink).PadX(8), !page.groups.saving).Clicked() {
			ui.After(func() { page.groups.begin(page) })
		}
		if page.groups.failure != "" && !page.groups.open {
			ui.Text(page.groups.failure).FontSize(12).Color(danger).Ellipsis().EllipsisTooltip(true).Shrink(1).MinWidth(0)
		}
	})
}

// pressedButton is a small button that can stay pressed.
func pressedButton(label string, on bool) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(24).PadX(8).Shrink(0).Center().Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	tint := mutedInk
	if on {
		button.Background(accent)
		tint = ink
	}
	return button.Children(func() { ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(tint) })
}

// useKind shows only keys of a type. Keys whose type was not read are read again: they
// could be of it.
func (l *keyList) useKind(kind string) {
	l.kind = kind
	l.clearChosen()
	if key := l.known[l.selected]; key != nil && !matchesType(key.Type, kind) {
		l.selected = ""
	}
	if kind != "" && slices.ContainsFunc(l.all, func(key *redisKey) bool { return key.Type == "" }) {
		l.load()
		return
	}
	l.arrange()
}

// declareNarrow finds some of the keys that a search found.
func (l *keyList) declareNarrow() {
	ui.Row().FillWidth().Shrink(0).PadX(8).PadY(4).PadBottom(5).DrawOver(drawLowerEdge).Children(func() {
		box := ui.Row().FillWidth().Height(28).Radius(6).Border(1, hairline).PadX(10).Items(ui.Center)
		box.Children(func() {
			field := ui.TextFieldBase(&l.narrow, tr("Filter loaded keys"), tr("Filter loaded keys")).Basis(0).Grow(1).FillHeight().FontSize(12).PlaceholderColor(mutedInk)
			if field.State().Focused {
				box.Border(1, ring).Ring(3, ring.WithAlpha(0.5))
			}
			if enabled(field, !l.busy()).State().Focused && l.narrow.Text() != "" {
				clearing := ui.ButtonBase(tr("Clear")).Size(16, 16).Shrink(0).Radius(4).Center().Children(func() { ui.Icon(lucide.X).Size(12, 12).Color(mutedInk) })
				if clearing.Clicked() {
					l.narrow.SetText("")
				}
			}
		})
	})
}

// declareChoice is the bar with what is chosen, while something is or could be meant.
func (l *keyList) declareChoice() {
	count, shown := len(l.chosen), len(l.shown)
	more := l.more && !l.page.grouped() // the groups are about what is loaded
	if count == 0 && (!l.searchShown() || shown == 0) {
		return
	}
	all, idle := shown > 0 && count == shown, !l.busy()
	label := trf("Select all matches (%d)", shown)
	switch {
	case count > 0 && more:
		label = trf("%d / %d loaded", count, shown)
	case count > 0:
		label = trf("%d / %d selected", count, shown)
	case more:
		label = trf("Select loaded (%d)", shown)
	}
	about := trf("Select all keys (%s)", keyHint("Mod+A"))
	if more {
		about = trf("Select only the %d currently loaded matching keys without scanning or affecting unloaded keys", shown)
	}
	ui.Row().FillWidth().Height(28).Shrink(0).PadX(8).Gap(6).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.2)).DrawOver(drawLowerEdge).Children(func() {
		box := checkSquare(label, all, count > 0)
		text := ui.ButtonBase(label).Height(20).MinWidth(0).Shrink(1).Items(ui.Center).Tooltip(about)
		text.Children(func() { ui.Text(label).FontSize(12).Color(ink).Ellipsis() })
		if a, b := enabled(box, idle).Clicked(), enabled(text, idle).Clicked(); a || b {
			ui.After(func() {
				if all {
					l.clearChosen()
				} else {
					l.chooseAll()
				}
			})
		}
		ui.Spacer()
		if more && count == 0 {
			ui.Text(tr("More unloaded")).FontSize(11).Color(mutedInk).Ellipsis().Shrink(1).MinWidth(0)
		}
		if count > 0 {
			moving := ui.ButtonBase(tr("Transfer keys")).Height(20).PadX(6).Gap(4).Shrink(0).Items(ui.Center).Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr("Transfer keys"))
			moving.Children(func() {
				ui.Icon(lucide.ArrowRightLeft).Size(14, 14).Color(ink)
				ui.Text(tr("Transfer keys")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
			})
			if enabled(moving, idle).Clicked() {
				l.page.moving = true
			}
			ui.Menu(moving, &l.page.moving, func(menu *ui.MenuItems) {
				menu.RowHeight(24)
				menu.FontSize(13)
				l.transferItems(menu, l.chosenKeys, true)
			})
		}
		if count > 0 && enabled(choiceIcon("Copy selected key names", lucide.Copy), idle).Clicked() {
			l.copyChosen() // the clipboard is there only while the page is made
		}
		if more {
			scan := ui.ButtonBase(tr("Scan all")).Height(20).PadX(6).Shrink(0).Center().Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).
				Tooltip(trf("Scan remaining unloaded keys and select all (%s)", keyHint("Mod+A")))
			scan.Children(func() { ui.Text(tr("Scan all")).FontSize(11).Weight(gfx.WeightMedium).Color(mutedInk) })
			if enabled(scan, idle).Clicked() {
				ui.After(l.chooseEvery)
			}
		}
	})
}

// transferItems are the entries that copy, move and export keys.
func (l *keyList) transferItems(menu *ui.MenuItems, keys func() []string, restores bool) {
	page, idle := l.page, !l.busy()
	for _, mode := range redisTransferModes {
		if mode.mode == restoreKeys && !restores {
			continue
		}
		if menu.Item(tr(mode.title)).Icon(*mode.icon).Disabled(!idle || mode.mode != exportKeys && page.readOnly()).Clicked() {
			ui.After(func() { page.beginTransfer(mode.mode, keys()) })
		}
	}
}

func choiceIcon(label string, icon gfx.Icon) ui.Box {
	return ui.ButtonBase(tr(label)).Size(20, 20).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(label)).
		Children(func() { ui.Icon(icon).Size(14, 14).Color(mutedInk) })
}

func (l *keyList) copyChosen() {
	var names []string
	for _, key := range l.shown {
		if l.chosen[key.Raw] {
			names = append(names, key.Display)
		}
	}
	l.page.workspace.copyText(strings.Join(names, "\n"))
}

// declareFooter is what reads more keys, or tells how far a long read is and stops it.
func (l *keyList) declareFooter() {
	job := l.job
	switch {
	case job != nil && job.search != "":
		l.declareProgress(trf("Checked %d keys · matched %d", job.checked, job.matched), "Stop search", "")
		return
	case l.sweeping():
		text := l.countText()
		if l.limited() || l.kind != "" || l.total == 0 {
			text = trf("%s keys loaded", strconv.Itoa(l.swept()))
		}
		l.declareProgress(text, "Stop scan", "Stopping abandons this scan. The keys it collected are not kept and the list goes back to what it was before the scan.")
		return
	case job != nil && job.kind == folderJob:
		l.declareProgress(tr("Refreshing the folder..."), "Stop scan", "")
		return
	}
	if len(l.all) == 0 && !l.more {
		return
	}
	bar := func() ui.Box {
		return ui.Row().FillWidth().Shrink(0).PadX(8).PadY(6).PadTop(7).Gap(6).Items(ui.Center).Draw(func(d *ui.DrawContext) {
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: d.Rect.Width, Height: 1}, hairline)
		})
	}
	bar().Children(func() {
		label, about := "All keys fetched", `The whole database was scanned, there is nothing more to fetch. Use "Fetch all again" to scan it again from the start.`
		every, everyAbout := "Fetch all again", "Rescan the whole database from the start and replace the current list with the result."
		if l.more {
			label, about = "Fetch more keys", "Scan one more batch of keys and append it to the list. The keys that are already fetched stay."
			every, everyAbout = "Fetch all", "Finish the remaining keys in one go (continues from the current position), then replace the list with the result."
		}
		if enabled(xsButton(label, nil).Basis(0).Grow(1).Tooltip(tr(about)), l.more && !l.busy()).Clicked() {
			ui.After(l.loadMore)
		}
		if enabled(xsButton(every, nil).Basis(0).Grow(1).Tooltip(tr(everyAbout)), !l.busy()).Clicked() {
			ui.After(func() { l.sweep(!l.more, nil) })
		}
	})
	if l.unfilled <= 0 {
		return
	}
	bar().Children(func() {
		text := "Some keys still miss their type and expiry time"
		if l.filling {
			text = trf("Filling metadata %d / %d", l.filled, l.filled+l.unfilled)
		}
		ui.Text(tr(text)).FontSize(11).Color(mutedInk).Basis(0).Grow(1).MinWidth(0).Ellipsis()
		fill := plainButton(tr("Fill type & expiry"), ink).Tooltip(tr("This database was listed without type and expiry information. Fill it for every loaded key."))
		if enabled(fill, !l.filling && !l.busy()).Clicked() {
			ui.After(l.fillAll)
		}
	})
}

func (l *keyList) declareProgress(text, action, about string) {
	ui.Column().FillWidth().Shrink(0).PadX(8).PadY(6).PadTop(7).Gap(4).Draw(func(d *ui.DrawContext) {
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: d.Rect.Width, Height: 1}, hairline)
	}).Children(func() {
		ui.Row().FillWidth().Justify(ui.Center).Children(func() { ui.Text(tr(text)).FontSize(12).Color(mutedInk) })
		stop := ui.ButtonBase(tr(action)).FillWidth().Height(28).Center().Radius(6).Background(danger.WithAlpha(0.1)).Hover(ui.Look{}.Background(danger.WithAlpha(0.2))).
			Focus(focusLook()).Tooltip(tr(about))
		stop.Children(func() { ui.Text(tr(action)).FontSize(12).Weight(gfx.WeightMedium).Color(danger) })
		if enabled(stop, l.job != nil && !l.job.stopped).Clicked() {
			l.stop()
		}
	})
}
