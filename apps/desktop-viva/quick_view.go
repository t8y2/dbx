package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The colors of the entry the keyboard is at, and of the letters that match.
var chosenFill, chosenEdge, markFill gfx.Color

var _ = themed(func(pick shades) {
	chosenEdge = pick(gfx.RGB(0, 114, 213), gfx.RGB(112, 179, 247))
	chosenFill = pick(chosenEdge.WithAlpha(0.12), chosenEdge.WithAlpha(0.16))
	markFill = pick(gfx.RGB(217, 139, 9).WithAlpha(0.14), gfx.RGB(240, 187, 59).WithAlpha(0.16))
})

const quickRowHeight = 53

var quickCategoryNames = [quickCategories]struct {
	label string
	icon  gfx.Icon
}{
	{"All", lucide.Layers}, {"Connections", lucide.Cable}, {"Databases", lucide.Database},
	{"Objects", lucide.Table2}, {"Fields", lucide.Layers}, {"SQL files", lucide.FileCode}, {"File content", lucide.Search}, {"Commands", lucide.Terminal},
}

func (q *quickOpen) declare(w *workspace) {
	if !q.open {
		return
	}
	q.update(w)
	var items []quickResult
	content := q.category == quickFileContent
	if content {
		q.updateContent(w)
		q.counts[quickFileContent] = len(q.content.matches)
		q.at = min(max(q.at, 0), max(len(q.content.matches)-1, 0))
	} else if q.home() {
		for _, item := range w.quickHome(q.scope) {
			items = append(items, quickResult{quickItem: item})
		}
	} else {
		items = q.matching()
	}
	if !content {
		q.at = min(max(q.at, 0), max(len(items)-1, 0))
	}

	frame := ui.PageBounds()
	top := max(24, (frame.Height-720)/2)
	ui.Key("quick open")
	ui.Part("scope")
	scope := ui.ID()
	ui.Part("dismiss")
	dismiss := ui.ID()
	ui.Part("close")
	closing := ui.ID()
	var picked *quickItem
	var other bool // the second way to it
	var match *fileMatch
	box := ui.Dialog(ui.DialogSpec{
		Title: "Quick open", Bare: true, Width: min(1152, frame.Width-32), Top: top, Backdrop: scrim,
		Scope: scope, DismissID: dismiss, CloseID: closing,
	})
	box.Body(func() {
		if q.content.setting {
			q.declareSearchFolders(w, min(555, frame.Height-top-24-52-53))
			q.declareClose(closing)
			return
		}
		if q.declareField(w, items) {
			if at, ok := q.contentMatch(); content && ok {
				match = &at
			} else if !content && len(items) > 0 {
				picked = &items[q.at].quickItem
			}
		}
		switch {
		case q.source.on:
			q.declareSourceHint(w)
		case !content:
			q.declareHints()
		}
		q.declareCategories()
		// The page is as tall as what is found, up to the bottom of the window.
		room := frame.Height - top - 24 - 56 - 46 - 39 - 2
		height := min(max(q.height(items), 452), room)
		if content {
			height = min(452, room)
			if len(q.content.matches) > 0 {
				height = room
			}
		} else if q.source.on || q.home() || len(parseQuickQuery(q.field.Text()).filters) > 0 {
			height = min(height, room-33)
		}
		ui.Row().FillWidth().Height(height).Children(func() {
			q.declareScope(w)
			ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(func() {
				if content {
					if clicked := q.declareMatches(w); clicked != nil {
						at := *clicked
						match = &at
					}
				} else if q.home() {
					picked = q.declareHome(w, items, picked)
				} else {
					picked = q.declareResults(w, items, picked)
				}
			})
			if content && frame.Width >= 1024 && len(q.content.matches) > 0 {
				q.declareFilePreview(w)
			} else if frame.Width >= 1024 {
				if pressed, second := q.declarePreview(w, items); pressed || second {
					picked, other = &items[q.at].quickItem, second
				}
			}
		})
		q.declareFooter(w, len(items))
		q.declareClose(closing)
	})
	canvas := ui.Canvas()
	switch {
	case match != nil:
		at := *match
		ui.After(func() { w.openMatch(at) })
	case q.content.setting && canvas.Clicked(dismiss): // Escape
		w.leaveSearchFolders()
	case picked != nil:
		item := *picked
		ui.After(func() { w.openQuickItem(item, other) })
	case canvas.Clicked(dismiss) || canvas.Clicked(closing):
		q.close()
	}
}

// declareClose is the button in the corner of the dialog.
func (q *quickOpen) declareClose(closing gfx.ID) {
	shut := ui.ButtonBase(tr("Close")).Hit(closing, tr("Close")).Absolute().Top(8).Right(8).Size(28, 28).Center().Radius(6).
		Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	shut.Children(func() { ui.Icon(lucide.X).Size(16, 16).Color(ink) })
}

// height is how tall the page would like to be.
func (q *quickOpen) height(items []quickResult) float32 {
	if q.home() {
		return 509
	}
	return 28 + float32(len(items))*quickRowHeight
}

// declareField reports Enter. Enter with the primary key takes the second way at once: it
// is a key the field does not know.
func (q *quickOpen) declareField(w *workspace, items []quickResult) (submitted bool) {
	count := len(items)
	if q.category == quickFileContent {
		count = len(q.content.matches)
	}
	ui.Row().FillWidth().Height(56).Shrink(0).PadX(16).Gap(12).Items(ui.Center).PadBottom(1).Draw(drawLineBelow).Children(func() {
		ui.Icon(lucide.Command).Size(20, 20).Color(mutedInk)
		hint := "Search objects, fields, comments, SQL files, or commands…"
		if q.source.on {
			hint = "Procedure source"
		} else if q.category == quickFileContent {
			hint = "Search within file contents…"
		}
		field := ui.TextFieldBase(&q.field, tr(hint), tr(hint)).AutoFocus().Basis(0).Grow(1).Height(32).FontSize(14).PlaceholderColor(mutedInk)
		if q.source.typing {
			field.RequestFocus()
			q.source.typing = false
		}
		move := listKeys(func(step int) { q.at, q.reveal = min(max(q.at+step, 0), max(count-1, 0)), true })
		field.OnKey(func(event gfx.KeyEvent) gfx.EventResult {
			if event.Key == gfx.KeyEnter && event.Modifiers == ui.Primary && !event.Release {
				if q.at < len(items) {
					w.openQuickItem(items[q.at].quickItem, true)
				}
				return gfx.EventResult{Handled: true, Repaint: true}
			}
			return move(event)
		})
		for i := range quickCategories {
			if field.Shortcut(ui.Primary, strconv.Itoa(int(i)+1)) {
				ui.After(func() { q.choose(i) })
			}
		}
		submitted = field.Submitted()
		q.declareModeButtons(w)
		if _, offered := q.sourcePlace(w); offered {
			q.declareSourceButton(w)
		} else {
			ui.Slot().Width(24) // the button that closes the dialog
		}
	})
	return submitted
}

// declareHints tells of the filters, or shows those that are typed.
func (q *quickOpen) declareHints() {
	filters := parseQuickQuery(q.field.Text()).filters
	typed := strings.TrimSpace(q.field.Text()) != ""
	if typed && len(filters) == 0 {
		return
	}
	ui.Row().FillWidth().Height(33).Shrink(0).PadX(16).Gap(6).Items(ui.Center).PadBottom(1).Draw(drawLineBelow).Children(func() {
		if len(filters) == 0 {
			ui.Text(tr("Supports kind:column, db:analytics, schema:public, comment:user, file:report, source:remote, category:files")).FontSize(12).Color(mutedInk).Ellipsis()
			return
		}
		ui.Text(trIn("quickOpen.filterLabel", "Filters")).FontSize(12).Color(mutedInk).MarginRight(4)
		for i, filter := range filters {
			ui.KeyInt(i)
			ui.Row().Height(20).PadX(8).Items(ui.Center).Radius(10).Background(muted).Children(func() {
				ui.Text(tr(filter.key) + ":" + filter.value).FontSize(12).Color(ink)
			})
		}
	})
}

func (q *quickOpen) declareCategories() {
	ui.Row().FillWidth().Height(46).Shrink(0).PadX(16).Gap(4).Items(ui.Center).PadBottom(1).Background(muted.WithAlpha(muted.Alpha * 0.2)).Draw(drawLineBelow).Children(func() {
		for i, category := range quickCategoryNames {
			ui.KeyInt(i)
			active := q.category == quickCategory(i)
			tint, count := mutedInk, muted
			button := ui.ButtonBase(tr(category.label)).Height(29).Shrink(0).PadX(10).Gap(6).Items(ui.Center).Radius(6)
			if active {
				tint, count = paper, paper.WithAlpha(0.15)
				button.Background(ink)
			} else {
				button.Hover(ui.Look{}.Background(muted))
			}
			button.Children(func() {
				ui.Icon(category.icon).Size(14, 14).Color(tint)
				ui.Text(tr(category.label)).FontSize(12).Color(tint)
				ui.Row().Height(17).PadX(6).Items(ui.Center).Radius(8.5).Background(count).Children(func() {
					ui.Text(strconv.Itoa(q.counts[i])).FontSize(10).Color(tint)
				})
			})
			if button.Clicked() {
				ui.After(func() { q.choose(quickCategory(i)) })
			}
		}
		if ui.PageBounds().Width < 1000 {
			return // there is no room for the keys
		}
		ui.Spacer()
		quickHint(quickKeys(), "Switch category", 11)
		quickHint("↵", "Open", 11)
	})
}

// quickHint is a key and what it does.
func quickHint(key, does string, size float32) { keysHint(tr(key), does, size) }

// keysHint is quickHint for keys that are written already, as those of a shortcut are.
func keysHint(keys, does string, size float32) {
	ui.Row().Gap(4).Shrink(0).Items(ui.Center).MarginLeft(8).Children(func() {
		height, pad := float32(17), float32(6)
		if size > 11 {
			height, pad = 22, 8
		}
		ui.Row().Height(height).PadX(pad).Items(ui.Center).Radius(4).Background(muted).Children(func() {
			ui.Text(keys).FontSize(size).Mono().Color(mutedInk)
		})
		ui.Text(tr(does)).FontSize(size).Color(mutedInk)
	})
}

// quickHeading is a small title of a part of the dialog.
func quickHeading(text string) ui.Box {
	return ui.Text(text).FontSize(11).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk)
}

// declareScope is the column on the left: which connections to search, and filters to add.
func (q *quickOpen) declareScope(w *workspace) {
	ui.Column().Width(190).Shrink(0).FillHeight().Pad(12).PadRight(13).Draw(func(d *ui.DrawContext) {
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X + d.Rect.Width - 1, Y: d.Rect.Y, Width: 1, Height: d.Rect.Height}, hairline)
	}).Children(func() {
		ui.Row().FillWidth().Height(16).PadX(4).Items(ui.Center).Children(func() {
			quickHeading(strings.ToUpper(tr("Search scope"))).Bold()
			ui.Spacer()
			ui.Icon(lucide.Server).Size(14, 14).Color(mutedInk)
		})
		choices := []string{""}
		for _, c := range w.connections {
			choices = append(choices, c.ID)
		}
		content := q.category == quickFileContent // which no connection has a part in
		if !content {
			ui.Select(&q.scope, choices, func(id string) string {
				if id == "" {
					return tr("All connections")
				}
				return w.connectionName(id)
			}).Label(tr("Search scope")).FillWidth().Height(32).FontSize(12).MarginTop(8)
		}
		quickHeading(tr("Current connections")).MarginLeft(4).MarginTop(12).MarginBottom(8)
		for i, c := range w.connections[:min(len(w.connections), 8)] {
			ui.KeyInt(i)
			row := ui.ButtonBase(c.Name).FillWidth().Height(32).MarginBottom(4).PadX(8).Gap(8).Items(ui.Center).Justify(ui.Start).Radius(6).Hover(ui.Look{}.Background(muted))
			row.Children(func() {
				dot := ui.Slot().Size(10, 10).Shrink(0).Radius(5)
				if w.inUse(c.ID) {
					dot.Background(gfx.RGB(0, 188, 125))
				} else {
					dot.Border(1, mutedInk)
				}
				ui.Text(c.Name).FontSize(12).Color(ink).Ellipsis().Basis(0).Grow(1)
				ui.Icon(lucide.ChevronRight).Size(12, 12).Color(mutedInk)
			})
			if row.Clicked() && !content {
				q.scope = c.ID
			}
		}
		if len(w.connections) == 0 {
			ui.Text(tr("No connections")).FontSize(12).Color(mutedInk).MarginLeft(4).MarginY(16)
		}
		ui.Slot().FillWidth().Height(1).Shrink(0).MarginTop(16).MarginBottom(12).Background(hairline)
		if q.source.on {
			return // it has none
		}
		quickHeading(tr("Quick filters")).MarginLeft(4).MarginBottom(8)
		for _, token := range []string{"kind:column", "kind:table", "kind:file", "source:remote"} {
			ui.Key(token)
			row := ui.ButtonBase(tr(token)).FillWidth().Height(28).MarginBottom(4).PadX(8).Items(ui.Center).Justify(ui.Start).Radius(6).Hover(ui.Look{}.Background(muted))
			row.Children(func() { ui.Text(tr(token)).FontSize(12).Color(mutedInk) })
			if row.Clicked() {
				ui.After(func() { q.addToken(token) })
			}
		}
	})
}

func (w *workspace) inUse(id string) bool { return slices.Contains(w.open, id) }

// choose shows one category. Do it between paints, as the list is of the one before.
func (q *quickOpen) choose(category quickCategory) {
	if q.source.on && category != allQuick && category != quickObjects {
		q.setSource(target{}, false)
	}
	if category == quickFileContent || q.category == quickFileContent {
		q.source.typing = true // a button of the mode has taken the keyboard
	}
	q.category, q.at = category, 0
}

func (q *quickOpen) addToken(token string) {
	text := strings.TrimSpace(q.field.Text() + " " + token)
	q.field.SetText(text)
	q.field.Select(len([]rune(text)), len([]rune(text)))
}

// declareHome is the page before anything is typed.
func (q *quickOpen) declareHome(w *workspace, items []quickResult, picked *quickItem) *quickItem {
	ui.Scroll().Fill().Children(func() {
		ui.Column().FillWidth().Pad(20).Children(func() {
			ui.Row().Height(28).Gap(8).Items(ui.Center).Children(func() {
				ui.Icon(lucide.Search).Size(20, 20).Color(mutedInk)
				ui.Text(tr("Continue working")).FontSize(18).Bold().Color(ink)
			})
			ui.Text(tr("Start with the current connection, recent files, or frequently used database objects.")).FontSize(12).LineHeight(16).Color(mutedInk).MarginTop(4)
			ui.Slot().Height(20)
			for row := 0; row < len(quickCards); row += 2 {
				ui.Key("cards " + strconv.Itoa(row))
				ui.Row().FillWidth().Gap(8).MarginBottom(8).Children(func() {
					for i := row; i < row+2; i++ {
						ui.KeyInt(i)
						if declareQuickCard(i, 82-16*float32(row/2)) {
							ui.After(func() {
								if token := quickCards[i].token; token != "" {
									q.addToken(token)
								} else {
									q.choose(quickFileContent)
								}
							})
						}
					}
				})
			}
			if len(items) == 0 {
				ui.Text(tr("No recent work yet. Start with one of the shortcuts above.")).FontSize(12).Color(mutedInk).FillWidth().TextCenter().MarginTop(20).PadY(16)
				return
			}
			quickHeading(strings.ToUpper(tr("Recent and current context"))).Bold().MarginTop(12)
			for i, part := range []struct {
				label string
				has   func(quickKind) bool
			}{
				{"Connections", func(k quickKind) bool { return k == quickConnection }},
				{"Recent files", func(k quickKind) bool { return k == quickSaved }},
				{"Recent objects", func(k quickKind) bool {
					return k != quickConnection && k != quickSaved && k.category() != quickCommands
				}},
				{"Recent commands", func(k quickKind) bool { return k.category() == quickCommands }},
			} {
				var places []int
				for at := range items {
					if part.has(items[at].Kind) {
						places = append(places, at)
					}
				}
				if len(places) == 0 {
					continue
				}
				ui.KeyInt(i)
				ui.Column().FillWidth().MarginTop(16).Children(func() {
					ui.Row().FillWidth().PadX(4).MarginBottom(6).Children(func() {
						quickHeading(tr(part.label))
						ui.Spacer()
						quickHeading(strconv.Itoa(len(places)))
					})
					for row := 0; row < len(places); row += 2 {
						ui.KeyInt(row)
						ui.Row().FillWidth().Gap(4).MarginBottom(4).Children(func() {
							for column := range 2 {
								ui.KeyInt(column)
								cell := ui.Row().Basis(0).Grow(1).MinWidth(0)
								if at := row + column; at < len(places) {
									cell.Children(func() {
										if q.declareHomeItem(w, &items[places[at]].quickItem, places[at]) {
											picked = &items[places[at]].quickItem
										}
									})
								}
							}
						})
					}
				})
			}
		})
	})
	return picked
}

// quickCards are ways to start a search: with a filter, or in the files.
var quickCards = []struct {
	token, title, hint string
	icon               gfx.Icon
}{
	{"kind:column", "Search fields and comments", "Find field names, table comments, and column comments", lucide.Layers},
	{"kind:object", "Search database objects", "Tables, views, functions, and schemas", lucide.Table2},
	{"", "Search file contents", "Locate code in SQL, Markdown, and text files", lucide.FileCode},
	{"source:remote", "Search connected databases", "Only query databases with an active connection", lucide.Server},
}

func declareQuickCard(i int, height float32) bool {
	card := quickCards[i]
	button := ui.ButtonBase(tr(card.title)).Column().Basis(0).Grow(1).Height(height).Pad(13).Items(ui.Start).Justify(ui.Center).Radius(8).Border(1, hairline).Background(paper).
		Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)).Border(ink.WithAlpha(0.3)))
	button.Children(func() {
		ui.Row().Height(20).Gap(8).Items(ui.Center).Children(func() {
			ui.Icon(card.icon).Size(16, 16).Color(mutedInk)
			ui.Text(tr(card.title)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		})
		ui.Wrap(tr(card.hint)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth().MarginTop(4)
	})
	return button.Clicked()
}

// follow makes the entry under a moving pointer the chosen one, and paints it so.
func (q *quickOpen) follow(row ui.Box, id gfx.ID, at int) {
	if event, ok := ui.Canvas().PointerOn(id); ok && event.Kind == gfx.PointerMove {
		q.at = at
	}
	if q.at != at {
		return
	}
	row.Draw(func(d *ui.DrawContext) {
		d.Canvas.Fill(d.Rect, chosenFill)
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 3, Height: d.Rect.Height}, chosenEdge)
	})
}

func (q *quickOpen) declareHomeItem(w *workspace, item *quickItem, at int) bool {
	id := ui.ID()
	row := ui.Row().FillWidth().Height(32).PadX(10).Gap(8).Items(ui.Center).Radius(6).HitWith(id, item.Name, gfx.HitOptions{Role: gfx.RoleOption, Selected: q.at == at})
	q.follow(row, id, at)
	row.Children(func() {
		icon := item.Kind.icon()
		if item.Kind == quickSaved {
			icon = lucide.FileCode
		} else if item.Kind != quickConnection && item.Kind != quickColumn {
			icon = lucide.Table2
		}
		ui.Icon(icon).Size(16, 16).Shrink(0).Color(mutedInk)
		ui.Text(item.Name).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis().Basis(0).Grow(1)
		ui.Text(w.connectionName(item.ConnectionID)).FontSize(10).Color(mutedInk).Ellipsis().MaxWidth(140)
	})
	return row.Clicked()
}

// declareResults is the list of what was found.
func (q *quickOpen) declareResults(w *workspace, items []quickResult, picked *quickItem) *quickItem {
	if len(items) == 0 {
		if q.source.failed != "" {
			ui.Wrap(q.source.failed).FontSize(14).LineHeight(20).Color(danger).FillWidth().Pad(16)
			return picked
		}
		text := "No results found"
		if q.searching > 0 && (q.category == allQuick || q.category == quickObjects || q.category == quickFields) {
			text = "Searching database objects…"
		} else if strings.TrimSpace(q.field.Text()) == "" {
			text = "Start typing to search"
		}
		ui.Text(tr(text)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth().TextCenter().MarginTop(32)
		return picked
	}
	list := ui.Scroll().Fill()
	list.Children(func() {
		for i := range items {
			if i == 0 || items[i].Kind.part() != items[i-1].Kind.part() {
				ui.Key("heading" + string(items[i].Kind))
				q.declareResultHeading(items[i].Kind.part())
			}
			ui.KeyInt(i)
			if q.declareResult(w, &items[i], i, list) {
				picked = &items[i].quickItem
			}
		}
		if total := q.counts[q.category]; total > len(items) {
			ui.Row().FillWidth().Height(40).PadX(16).Items(ui.Center).Children(func() {
				ui.Text(trf("Showing %d of %d results. Type to narrow further.", len(items), total)).FontSize(12).Color(mutedInk)
			})
		}
	})
	return picked
}

func (q *quickOpen) declareResultHeading(of quickCategory) {
	label, count := "Objects", q.counts[q.category]
	switch {
	case of == quickFiles:
		label, count = "SQL Files", q.counts[quickFiles]
	case of == quickCommands:
		label, count = "Commands", q.counts[quickCommands]
	case q.category == allQuick:
		count = q.counts[allQuick] - q.counts[quickFiles] - q.counts[quickCommands]
	}
	ui.Row().FillWidth().Height(29).Shrink(0).PadX(16).PadBottom(1).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.4)).Draw(drawLineBelow).Children(func() {
		quickHeading(strings.ToUpper(tr(label))).Bold()
		ui.Spacer()
		quickHeading(strconv.Itoa(count)).Bold()
	})
}

func (q *quickOpen) declareResult(w *workspace, item *quickResult, at int, list ui.Box) bool {
	id := ui.ID()
	row := ui.Row().FillWidth().Height(quickRowHeight).Shrink(0).PadX(16).PadBottom(1).Gap(12).Items(ui.Center).
		HitWith(id, item.Name, gfx.HitOptions{Role: gfx.RoleOption, Selected: q.at == at})
	q.follow(row, id, at)
	row.DrawOver(func(d *ui.DrawContext) {
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + d.Rect.Height - 1, Width: d.Rect.Width, Height: 1}, hairline.WithAlpha(hairline.Alpha*0.6))
	})
	if q.reveal && q.at == at {
		reveal(list, row, func() { q.reveal = false })
	}
	row.Children(func() {
		ui.Icon(item.Kind.icon()).Size(16, 16).Shrink(0).Color(mutedInk).MarginRight(-4)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
			ui.Row().Height(20).Items(ui.Center).Children(func() { declareMarked(item.Name, item.runes) })
			ui.Text(item.description(w)).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis()
		})
		ui.Row().Gap(4).Shrink(0).Items(ui.Center).Children(func() {
			ui.Row().Height(20).PadX(7).Items(ui.Center).Radius(4).Border(1, hairline).Children(func() {
				ui.Text(tr(quickSourceLabels[item.source()])).FontSize(10).Color(mutedInk)
			})
			ui.Row().Height(24).PadX(8).Items(ui.Center).Radius(4).Background(muted).Children(func() {
				ui.Text(item.badge(w)).FontSize(12).Color(mutedInk)
			})
		})
	})
	return row.Clicked()
}

// declareMarked is a name with some of its letters marked.
func declareMarked(name string, marks []int) {
	runes := []rune(name)
	for start := 0; start < len(runes); {
		marked := slices.Contains(marks, start)
		end := start + 1
		for end < len(runes) && slices.Contains(marks, end) == marked {
			end++
		}
		ui.KeyInt(start)
		text := ui.Text(string(runes[start:end])).FontSize(14).LineHeight(18).Color(ink)
		if marked {
			text.Bold().Background(markFill).Radius(3).Shrink(0)
		} else {
			text.Weight(gfx.WeightMedium).Ellipsis()
		}
		start = end
	}
}

// declarePreview describes the chosen entry and reports a press on its button.
func (q *quickOpen) declarePreview(w *workspace, items []quickResult) (picked, other bool) {
	side := ui.Column().Width(290).Shrink(0).FillHeight().PadSides(16, 16, 16, 17).Draw(func(d *ui.DrawContext) {
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 1, Height: d.Rect.Height}, hairline)
	})
	if len(items) == 0 {
		side.Items(ui.Center).Justify(ui.Center).Children(func() {
			ui.Icon(lucide.Server).Size(32, 32).Color(mutedInk.WithAlpha(0.3))
			ui.Text(tr("Select a result to inspect its database context")).FontSize(12).LineHeight(16).Color(mutedInk).MarginTop(12)
			ui.Text(tr("The preview shows what Enter will open")).FontSize(12).LineHeight(16).Color(mutedInk.WithAlpha(0.7)).MarginTop(4)
		})
		return false, false
	}
	item := &items[q.at]
	structure := w.changesTables(item.place())
	side.Children(func() {
		ui.Row().Height(16).Gap(8).Items(ui.Center).Children(func() {
			ui.Icon(lucide.Table2).Size(14, 14).Color(mutedInk)
			quickHeading(strings.ToUpper(item.badge(w))).Bold()
		})
		ui.Wrap(item.Name).FontSize(18).LineHeight(28).Bold().Color(ink).FillWidth().MarginTop(8)
		ui.Wrap(item.path(w, true)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth().MarginTop(4)
		ui.Column().FillWidth().MarginTop(16).Pad(13).Radius(8).Border(1, hairline).Background(paper.WithAlpha(0.7)).Children(func() {
			if item.Kind == quickProcedure && item.Comment != "" && item.Remote {
				ui.Wrap(item.Comment).FontSize(12).LineHeight(16).Mono().Color(ink).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
				ui.Slot().Height(8)
			}
			if item.Kind == quickColumn {
				quickHeading(strings.ToUpper(tr("Field information"))).FontSize(10)
				ui.Wrap(item.Name).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).FillWidth().MarginTop(4)
				if item.Comment != "" {
					ui.Wrap(item.Comment).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth().MarginTop(4)
				}
				ui.Slot().Height(8)
			}
			if item.Database != "" || item.Schema != "" {
				ui.Slot().FillWidth().Height(1).Background(hairline).MarginBottom(8)
				for i, fact := range [][2]string{{"Database", item.Database}, {"Schema", item.Schema}, {"Table", item.table()}} {
					if fact[1] == "" {
						continue
					}
					ui.KeyInt(i)
					ui.Row().FillWidth().Gap(8).MarginBottom(4).Children(func() {
						ui.Text(tr(fact[0])).FontSize(12).LineHeight(16).Color(mutedInk)
						ui.Spacer()
						ui.Text(fact[1]).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
					})
				}
				ui.Slot().Height(4)
			}
			ui.Slot().FillWidth().Height(1).Background(hairline).MarginBottom(8)
			ui.Row().Gap(8).Children(func() {
				ui.Text(tr("Source")).FontSize(12).LineHeight(16).Color(mutedInk)
				ui.Text(tr(quickSourceLabels[item.source()])).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink)
			})
		})
		action := tr(item.action(structure))
		button := ui.ButtonBase(action).FillWidth().Height(32).MarginTop(16).PadX(12).Items(ui.Center).Radius(6).Background(ink).Hover(ui.Look{}.Background(ink.WithAlpha(0.9)))
		button.Children(func() {
			ui.Text(action).FontSize(12).Weight(gfx.WeightMedium).Color(paper)
			ui.Spacer()
			ui.Icon(lucide.ChevronRight).Size(14, 14).Color(paper)
		})
		picked = button.Clicked()
		hint := tr("Enter to run the default action")
		if second := tr(item.other(structure)); second != "" {
			keys := keyHint("Mod+Enter")
			button := ui.ButtonBase(second).FillWidth().Height(34).MarginTop(8).Gap(8).Center().Radius(6).Border(1, hairline).Hover(ui.Look{}.Background(muted))
			button.Children(func() {
				ui.Text(second).FontSize(12).Color(mutedInk)
				ui.Text(keys).FontSize(10).Color(mutedInk.WithAlpha(0.7))
			})
			other = button.Clicked()
			hint = keys + " " + second
		}
		ui.Text(hint).FontSize(10).LineHeight(14).Color(mutedInk).FillWidth().TextCenter().MarginTop(8)
	})
	return picked, other
}

func (q *quickOpen) declareFooter(w *workspace, count int) {
	if !q.home() {
		count = q.counts[q.category]
	}
	if q.category == quickFileContent {
		count = len(q.content.matches)
	}
	ui.Row().FillWidth().Height(39).Shrink(0).PadX(16).PadTop(1).Gap(8).Items(ui.Center).Draw(func(d *ui.DrawContext) {
		d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: d.Rect.Width, Height: 1}, hairline)
	}).Children(func() {
		ui.Text(trf("%s results", strconv.Itoa(count))).FontSize(12).Color(mutedInk)
		if len(q.rest) > 0 && !q.home() && (q.category == allQuick || q.category == quickObjects || q.category == quickFields) {
			next := trf("Search next batch (%d scopes left)", len(q.rest))
			if ui.ButtonBase(next).Disabled(q.searching > 0).Children(func() {
				ui.Text(next).FontSize(12).Weight(gfx.WeightMedium).Color(faint(primaryInk, q.searching == 0))
			}).Clicked() {
				ui.After(func() { q.askNext(w, parseQuickQuery(q.field.Text()).term()) })
			}
		}
		ui.Spacer()
		quickHint("↑↓", "Navigate", 12)
		quickHint("⏎", "Select", 12)
		quickHint("ESC", "Close", 12)
		if keys := boundKeys["globalSearch"]; keys != "" && ui.PageBounds().Width >= 1024 {
			keysHint(keyHint(keys), "Global content search", 12)
		}
	})
}
