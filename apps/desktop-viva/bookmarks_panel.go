package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const bookmarksDock dockPanel = "bookmarks"

// bookmarkPanel lists the marked lines of the open query tabs (WorkspaceBookmarksPanel.vue).
type bookmarkPanel struct {
	search ui.Field
}

type bookmarkGroup struct {
	tab   *queryTab
	title string
	lines []int
	texts []string
}

// groups are the tabs with marks that hold what was searched for, in their file's name or
// in the lines.
func (w *workspace) bookmarkGroups(needle string) (groups []bookmarkGroup, total int) {
	needle = strings.ToLower(strings.TrimSpace(needle))
	for _, tab := range w.queryTabs() {
		marks := &tab.editor.marks
		if len(marks.lines) == 0 {
			continue
		}
		group := bookmarkGroup{tab: tab, title: fullTitle(tab)}
		named := strings.Contains(strings.ToLower(group.title+"\n"+tab.editor.path), needle)
		lines := strings.Split(tab.editor.text(), "\n")
		for _, line := range marks.lines {
			if line >= len(lines) {
				continue
			}
			text := strings.TrimSpace(lines[line])
			if named || strings.Contains(strconv.Itoa(line+1)+"\n"+strings.ToLower(text), needle) {
				group.lines, group.texts = append(group.lines, line), append(group.texts, text)
			}
		}
		if len(group.lines) > 0 {
			groups, total = append(groups, group), total+len(group.lines)
		}
	}
	return groups, total
}

func (w *workspace) revealBookmark(tab *queryTab, line int) {
	if slices.Contains(w.tabs, tabPage(tab)) {
		w.activate(tab)
		tab.editor.goToLine(line)
	}
}

func (p *bookmarkPanel) declare(w *workspace) {
	ui.Row().FillWidth().Height(35).Shrink(0).PadX(8).Gap(4).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		ui.Icon(lucide.Bookmark).Size(14, 14).Color(ink)
		ui.Text(tr("Bookmarks")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		ui.Spacer()
		if dockButton("Close", lucide.X).Clicked() {
			ui.After(func() { w.openDock(noDock) })
		}
	})
	rule()
	groups, total := w.bookmarkGroups(p.search.Text())
	entered := false
	ui.Row().FillWidth().Shrink(0).Pad(8).Gap(6).Items(ui.Center).Children(func() {
		hint := tr("Search files, SQL text or line numbers")
		entered = ui.TextField(&p.search, hint, hint).Basis(0).Grow(1).Height(32).FontSize(12).Submitted()
		ui.Text(strconv.Itoa(total)).FontSize(12).Color(mutedInk)
	})
	rule()
	if entered && len(groups) > 0 {
		ui.After(func() { w.revealBookmark(groups[0].tab, groups[0].lines[0]) })
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).PadY(4).Children(func() {
		for _, group := range groups {
			ui.KeyInt(group.tab.id)
			ui.Column().FillWidth().Shrink(0).MarginBottom(8).Children(func() {
				ui.Row().FillWidth().PadX(8).PadY(6).Gap(6).Items(ui.Center).Background(muted).Children(func() {
					ui.Icon(lucide.Bookmark).Size(14, 14).Shrink(0).Color(ink)
					ui.Text(group.title).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Basis(0).Grow(1)
					ui.Text(strconv.Itoa(len(group.lines))).FontSize(12).Color(mutedInk)
				})
				for i, line := range group.lines {
					ui.KeyInt(line)
					number, text := strconv.Itoa(line+1), group.texts[i]
					if text == "" {
						text = tr("(blank line)")
					}
					row := ui.ButtonBase(trf("Line %s", number)).FillWidth().PadX(8).PadY(6).Gap(8).Items(ui.Start).Justify(ui.Start).
						Hover(ui.Look{}.Background(accent)).Focus(focusLook())
					row.Children(func() {
						ui.Row().MinWidth(28).Shrink(0).Justify(ui.End).Children(func() { ui.Text(number).FontSize(12).Color(mutedInk) })
						ui.Text(text).FontSize(12).Mono().Color(ink).Ellipsis().Basis(0).Grow(1)
					})
					if row.Clicked() {
						ui.After(func() { w.revealBookmark(group.tab, line) })
					}
				}
			})
		}
		if total == 0 {
			empty := tr("Bookmarks from all open SQL tabs appear here. Click the bookmark gutter beside a line number to add one.")
			if strings.TrimSpace(p.search.Text()) != "" {
				empty = tr("No matching bookmarks")
			}
			ui.Wrap(empty).FillWidth().PadX(16).PadY(32).FontSize(12).LineHeight(24).Color(mutedInk)
		}
	})
}
