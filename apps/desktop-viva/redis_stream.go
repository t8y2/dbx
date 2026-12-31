package main

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type streamEntry struct {
	ID     string        `json:"id"`
	Fields []streamField `json:"fields"`
}

type streamField struct {
	Field string `json:"field"`
	Value string `json:"value"`
}

// entriesOfRedis reads the entries of a stream from a cursor on.
func (core *coreSession) entriesOfRedis(ref redisKeyRef, cursor string, newest bool) (part valuePart, err error) {
	request := struct {
		redisKeyRef
		Cursor *string `json:"cursor"`
		Newest bool    `json:"newestFirst"`
	}{redisKeyRef: ref, Newest: newest}
	if cursor != "" {
		request.Cursor = &cursor
	}
	return part, core.call("redis.entries", request, &part)
}

// streamCount is a number of the server, which is text when JavaScript could not hold it.
type streamCount string

func (c *streamCount) UnmarshalJSON(data []byte) error {
	if text := strings.Trim(string(data), `"`); text != "null" {
		*c = streamCount(text)
	}
	return nil
}

func (c streamCount) text() string {
	n, err := strconv.Atoi(string(c))
	if err != nil {
		return firstText(string(c), "-")
	}
	return grouped(n)
}

// span is a number of milliseconds in the units that fit it.
func (c streamCount) span() string {
	n, err := strconv.ParseInt(string(c), 10, 64)
	switch seconds := n / 1000; {
	case err != nil:
		return "-"
	case n < 1000:
		return trf("%d ms", n)
	case seconds < 10:
		return fmt.Sprintf("%.1f s", float64(n)/1000)
	case seconds < 60:
		return fmt.Sprintf("%.0f s", float64(n)/1000)
	case seconds < 3600:
		return fmt.Sprintf("%dm %ds", seconds/60, seconds%60)
	case seconds < 86400:
		return fmt.Sprintf("%dh %dm", seconds/3600, seconds/60%60)
	default:
		return fmt.Sprintf("%dd %dh", seconds/86400, seconds/3600%24)
	}
}

type streamGroup struct {
	Name      redisBlob   `json:"name"`
	Consumers streamCount `json:"consumers"`
	Pending   streamCount `json:"pending"`
	Last      string      `json:"last_delivered_id"`
	Read      streamCount `json:"entries_read"`
	Lag       streamCount `json:"lag"`
}

type streamConsumer struct {
	Name     redisBlob   `json:"name"`
	Pending  streamCount `json:"pending"`
	Idle     streamCount `json:"idle_ms"`
	Inactive streamCount `json:"inactive_ms"`
}

type pendingEntry struct {
	ID         string      `json:"id"`
	Idle       streamCount `json:"idle_ms"`
	Deliveries streamCount `json:"deliveries"`
}

// streamPart is a list that is read by itself.
type streamPart[T any] struct {
	items   []T
	loads   int
	loading bool
	loaded  bool
	failure string
	next    string
}

// read asks for the list, or for what follows with a cursor. A newer question drops the
// answer to an older one.
func (p *streamPart[T]) read(w *workspace, more bool, ask func(cursor string) ([]T, string, error)) {
	p.loads++
	p.loading, p.failure = true, ""
	load, cursor := p.loads, ""
	if more {
		cursor = p.next
	}
	w.background.run(func() func() {
		items, next, err := ask(cursor)
		return func() {
			if p.loads != load {
				return
			}
			if p.loading = false; err != nil {
				p.failure = err.Error()
				return
			}
			if more {
				items = append(p.items, items...)
			}
			p.items, p.next, p.loaded = items, next, true
		}
	})
}

// streamPane shows the entries of a stream, and who reads them.
type streamPane struct {
	viewer  *keyViewer
	runs    int
	entries []streamEntry
	next    string
	more    bool
	newest  bool
	list    ui.ListState
	under   *streamField // the field the pointer is on

	readers  bool // the consumer groups are shown, not the entries
	groups   streamPart[streamGroup]
	group    *streamGroup
	members  streamPart[streamConsumer]
	consumer *streamConsumer
	pending  streamPart[pendingEntry]
}

func (s *streamPane) show(data *valueData) {
	s.runs++
	s.entries, s.next, s.more = nil, "", false
	if data.Kind == "stream" {
		s.entries, s.next = data.Entries, data.next()
	}
}

func (s *streamPane) loadMore() {
	if s.next == "" || s.more || s.viewer.loading {
		return
	}
	s.more = true
	w, run, ref, next, newest := s.viewer.page.workspace, s.runs, s.viewer.ref(), s.next, s.newest
	w.background.run(func() func() {
		part, err := w.core.entriesOfRedis(ref, next, newest)
		return func() {
			if s.runs != run {
				return
			}
			if s.more = false; err != nil {
				w.report(err)
				return
			}
			s.entries, s.next = append(s.entries, part.Entries...), part.next()
		}
	})
}

// refresh reads what is shown about the groups again.
func (s *streamPane) refresh() {
	if !s.readers || s.viewer.value.Data.Kind != "stream" {
		return
	}
	s.readGroups()
	if s.group != nil {
		s.readMembers()
	}
	if s.consumer != nil {
		s.readPending(false)
	}
}

type streamGroupRef struct {
	redisKeyRef
	Group    string  `json:"group"`
	Consumer *string `json:"consumer"`
	Cursor   *string `json:"cursor"`
}

func (s *streamPane) readGroups() {
	w, ref := s.viewer.page.workspace, s.viewer.ref()
	s.groups.read(w, false, func(string) (groups []streamGroup, _ string, err error) {
		return groups, "", w.core.call("redis.groups", ref, &groups)
	})
}

func (s *streamPane) readMembers() {
	w, ref := s.viewer.page.workspace, streamGroupRef{redisKeyRef: s.viewer.ref(), Group: s.group.Name.Raw}
	s.members.read(w, false, func(string) (members []streamConsumer, _ string, err error) {
		return members, "", w.core.call("redis.consumers", ref, &members)
	})
}

func (s *streamPane) readPending(more bool) {
	w, ref := s.viewer.page.workspace, streamGroupRef{redisKeyRef: s.viewer.ref(), Group: s.group.Name.Raw, Consumer: &s.consumer.Name.Raw}
	s.pending.read(w, more, func(cursor string) ([]pendingEntry, string, error) {
		if cursor != "" {
			ref.Cursor = &cursor
		}
		var page struct {
			Entries []pendingEntry `json:"entries"`
			Next    *string        `json:"next_cursor"`
		}
		err := w.core.call("redis.pending", ref, &page)
		if page.Next == nil {
			return page.Entries, "", err
		}
		return page.Entries, *page.Next, err
	})
}

func (s *streamPane) openGroup(group *streamGroup) {
	s.group, s.consumer = group, nil
	s.members = streamPart[streamConsumer]{loads: s.members.loads + 1}
	s.pending = streamPart[pendingEntry]{loads: s.pending.loads + 1}
	if group != nil {
		s.readMembers()
	}
}

func (s *streamPane) openConsumer(consumer *streamConsumer) {
	s.consumer = consumer
	s.pending = streamPart[pendingEntry]{loads: s.pending.loads + 1}
	if consumer != nil {
		s.readPending(false)
	}
}

// entryTime is when an entry was added, which its ID begins with.
func entryTime(id string) string {
	head, _, ok := strings.Cut(id, "-")
	n, err := strconv.ParseInt(head, 10, 64)
	if !ok || err != nil || n > 8_640_000_000_000_000 {
		return ""
	}
	return streamTime(time.UnixMilli(n))
}

func streamTime(at time.Time) string { return at.Local().Format("01/02/2006, 15:04:05") }

func (s *streamPane) declare() {
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(16).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		tab := func(label string, on bool) bool {
			button := ui.ButtonBase(label).FillHeight().PadX(12).Shrink(1).MinWidth(0).Center().Focus(focusLook())
			tint := mutedInk
			if on {
				tint = ink
				button.DrawOver(func(d *ui.DrawContext) {
					d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + d.Rect.Height - 2, Width: d.Rect.Width, Height: 2}, ink)
				})
			}
			button.Children(func() { ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(tint).Ellipsis() })
			return button.Clicked()
		}
		if tab(tr("Stream Data"), !s.readers) {
			s.readers = false
			ui.Canvas().RequestFrame()
		}
		if tab(tr("Consumer Groups"), s.readers && s.group == nil) {
			ui.After(func() {
				s.readers = true
				s.openGroup(nil)
				if !s.groups.loaded && !s.groups.loading {
					s.readGroups()
				}
			})
		}
		if !s.readers {
			ui.Spacer()
			label, icon, hint := "Oldest first", lucide.ArrowUp, "Sort descending"
			if s.newest {
				label, icon, hint = "Newest first", lucide.ArrowDown, "Sort ascending"
			}
			button := ui.ButtonBase(tr(label)).Height(28).PadX(8).Gap(4).Shrink(0).Center().Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(hint))
			button.Children(func() {
				ui.Icon(icon).Size(12, 12).Color(ink)
				ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
			})
			if enabled(button, !s.viewer.loading && !s.more).Clicked() {
				ui.After(func() {
					s.newest = !s.newest
					s.list.ScrollTo(0, ui.ListStart)
					s.viewer.load(nil)
				})
			}
			return
		}
		if s.group != nil {
			ui.Row().Width(1).Height(16).MarginSides(0, 4, 0, 4).Background(hairline)
			ui.Key("group")
			if tab(displayBytes(s.group.Name.bytes()), s.consumer == nil) {
				ui.After(func() { s.openConsumer(nil) })
			}
			if s.consumer != nil {
				ui.Key("consumer")
				tab(displayBytes(s.consumer.Name.bytes()), true)
			}
		}
	})
	switch {
	case !s.readers:
		s.declareEntries()
	case s.group == nil:
		s.declareGroups()
	default:
		s.declareGroup()
	}
}

func (s *streamPane) declareEntries() {
	ui.List(&s.list, len(s.entries), func(listed ui.ListRow) {
		entry := &s.entries[listed.Index]
		listed.Element.FillWidth().DrawOver(drawLowerEdge).Children(func() {
			ui.Column().FillWidth().PadX(16).PadY(8).Children(func() {
				ui.Row().FillWidth().Gap(8).PadBottom(4).Children(func() {
					ui.Text(entry.ID).FontSize(12).Mono().Color(mutedInk)
					if at := entryTime(entry.ID); at != "" {
						ui.Text(at).FontSize(12).Mono().Color(mutedInk)
					}
				})
				for i := range entry.Fields {
					ui.KeyInt(i)
					s.declareField(&entry.Fields[i])
				}
			})
		})
	}).Label(tr("Entries")).FillWidth().Basis(0).Grow(1)
	if s.next != "" {
		ui.Row().FillWidth().Shrink(0).Pad(8).DrawOver(drawUpperEdge).Children(func() {
			if enabled(xsButton("Load more entries", nil), !s.more && !s.viewer.loading).FillWidth().Clicked() {
				ui.After(s.loadMore)
			}
		})
	}
}

func (s *streamPane) declareField(field *streamField) {
	v := s.viewer
	row := ui.ButtonBase(trf("View %s", field.Field)).FillWidth().Height(24).Gap(12).Items(ui.Center).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.6)))
	hovered := s.under == field
	view := false
	row.Children(func() {
		cell := func(text string, share float32, tint gfx.Color) {
			ui.Row().Basis(0).Grow(share).MinWidth(0).Children(func() {
				ui.Text(onOneLine(firstPart(text))).FontSize(14).Mono().Color(tint).Ellipsis().Shrink(1).MinWidth(0)
			})
		}
		cell(field.Field, 0.35, blue500)
		cell(field.Value, 1, mutedInk)
		view = rowTool("View full value", lucide.Eye, ink, hovered, true).Clicked()
		if rowTool("Copy member", lucide.Copy, ink, hovered, true).Clicked() {
			v.page.workspace.copyText(printableText(field.Value))
		}
	})
	if state := row.StateWithin(); state.Hovered || state.FocusVisible {
		if s.under != field {
			s.under = field
			ui.Canvas().RequestFrame()
		}
	} else if s.under == field {
		s.under = nil
		ui.Canvas().RequestFrame()
	}
	if view || row.Clicked() {
		ui.After(func() { v.rows.member.start(v, "stream", field.Field, []byte(field.Value), false) })
	}
}

// declarePart shows a list, or why it is not there.
func declarePart[T any](p *streamPart[T], failed, empty string, retry func(), rows func()) {
	if p.failure != "" {
		ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(8).Items(ui.Center).Background(danger.WithAlpha(0.05)).Children(func() {
			ui.Wrap(tr(failed) + ": " + p.failure).FontSize(12).Color(danger).Basis(0).Grow(1)
			if plainButton(tr("Retry"), danger).Clicked() {
				ui.After(retry)
			}
		})
	}
	switch {
	case len(p.items) > 0:
		rows()
	case p.loading:
		ui.Row().FillWidth().PadY(24).Gap(8).Center().Children(func() {
			ui.Spinner().Size(14, 14)
			ui.Text(tr("Loading...")).FontSize(12).Color(mutedInk)
		})
	case p.failure == "":
		ui.Row().FillWidth().PadY(24).Center().Children(func() { ui.Text(tr(empty)).FontSize(12).Color(mutedInk) })
	}
}

// streamCell is a column of the tables about groups.
type streamCell struct {
	heading string
	share   float32
	right   bool
}

func declareStreamRow(cells []streamCell, texts []string, row ui.Box) ui.Box {
	return row.FillWidth().Height(36).PadX(12).Gap(20).Items(ui.Center).Children(func() {
		for i, cell := range cells {
			box := ui.Row().Basis(0).Grow(cell.share).MinWidth(0)
			if cell.right {
				box.Justify(ui.End)
			}
			box.Children(func() {
				text := ui.Text(texts[i]).FontSize(14).Color(ink).Ellipsis().EllipsisTooltip(true).Shrink(1).MinWidth(0)
				if !cell.right {
					text.Mono()
				}
			})
		}
	})
}

func declareStreamHeadings(cells []streamCell) {
	ui.Row().FillWidth().Height(29).Shrink(0).PadX(12).Gap(20).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.7)).Children(func() {
		for _, cell := range cells {
			box := ui.Row().Basis(0).Grow(cell.share).MinWidth(0)
			if cell.right {
				box.Justify(ui.End)
			}
			box.Children(func() { ui.Text(tr(cell.heading)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis() })
		}
	})
}

var (
	groupCells    = []streamCell{{"Group", 2, false}, {"Consumers", 1, true}, {"Pending", 1, true}, {"Last Delivered ID", 2, false}, {"Entries Read", 1, true}, {"Lag", 1, true}}
	consumerCells = []streamCell{{"Consumer", 1, false}, {"Pending", 1, true}, {"Idle", 1, true}, {"Inactive", 1, true}}
	pendingCells  = []streamCell{{"Entry ID", 44, false}, {"Last Delivered", 36, false}, {"Deliveries", 20, true}}
)

func (s *streamPane) declareGroups() {
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		declarePart(&s.groups, "Failed to load consumer groups", "No consumer groups", s.readGroups, func() {
			declareStreamHeadings(groupCells)
			for i := range s.groups.items {
				ui.KeyInt(i)
				group := &s.groups.items[i]
				name := displayBytes(group.Name.bytes())
				row := ui.ButtonBase(trf("Open %s", name)).DrawOver(drawLowerEdge).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.5)))
				texts := []string{name, group.Consumers.text(), group.Pending.text(), group.Last, group.Read.text(), group.Lag.text()}
				if declareStreamRow(groupCells, texts, row).Clicked() {
					ui.After(func() { s.openGroup(group) })
				}
			}
		})
	})
}

// declareFigures shows three numbers large.
func declareFigures(figures [3][2]string) {
	ui.Row().FillWidth().Shrink(0).Radius(8).Border(1, hairline).Clip().Background(paper).Children(func() {
		for _, figure := range figures {
			ui.Column().Basis(0).Grow(1).PadX(12).PadY(10).Gap(4).Children(func() {
				ui.Text(tr(figure[0])).FontSize(12).Color(mutedInk)
				ui.Text(figure[1]).FontSize(18).Weight(gfx.WeightSemibold).Color(ink)
			})
		}
	})
}

func (s *streamPane) declareGroup() {
	section := func(title string, count int, loading bool, content func()) {
		ui.Column().FillWidth().Shrink(0).Radius(8).Border(1, hairline).Clip().Background(paper).Children(func() {
			ui.Row().FillWidth().Height(40).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
				ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
				if count > 0 {
					ui.Row().Height(20).PadX(6).Radius(10).Background(muted).Items(ui.Center).Children(func() { ui.Text(grouped(count)).FontSize(10).Color(ink) })
				}
				if loading {
					ui.Spinner().Size(14, 14)
				}
			})
			content()
		})
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		ui.Column().FillWidth().Pad(12).Gap(12).Children(func() {
			if c := s.consumer; c != nil {
				declareFigures([3][2]string{{"Pending", c.Pending.text()}, {"Idle", c.Idle.span()}, {"Inactive", c.Inactive.span()}})
				section("Pending Entries", len(s.pending.items), s.pending.loading, func() {
					declarePart(&s.pending, "Failed to load pending entries", "No pending entries", func() { s.readPending(false) }, func() {
						declareStreamHeadings(pendingCells)
						for i, entry := range s.pending.items {
							ui.KeyInt(i)
							last := "-"
							if idle, err := strconv.ParseInt(string(entry.Idle), 10, 64); err == nil {
								last = streamTime(time.Now().Add(-time.Duration(idle) * time.Millisecond))
							}
							declareStreamRow(pendingCells, []string{entry.ID, last, entry.Deliveries.text()}, ui.Row().DrawOver(drawLowerEdge))
						}
					})
					if s.pending.next != "" {
						ui.Row().FillWidth().Pad(8).Children(func() {
							if enabled(xsButton("Load more pending entries", nil), !s.pending.loading).FillWidth().Clicked() {
								ui.After(func() { s.readPending(true) })
							}
						})
					}
				})
				return
			}
			declareFigures([3][2]string{{"Consumers", s.group.Consumers.text()}, {"Pending", s.group.Pending.text()}, {"Lag", s.group.Lag.text()}})
			section("Consumers", len(s.members.items), s.members.loading, func() {
				declarePart(&s.members, "Failed to load consumers", "No consumers", s.readMembers, func() {
					declareStreamHeadings(consumerCells)
					for i := range s.members.items {
						ui.KeyInt(i)
						consumer := &s.members.items[i]
						name := displayBytes(consumer.Name.bytes())
						row := ui.ButtonBase(trf("Open consumer details: %s", name)).DrawOver(drawLowerEdge).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
						if declareStreamRow(consumerCells, []string{name, consumer.Pending.text(), consumer.Idle.span(), consumer.Inactive.span()}, row).Clicked() {
							ui.After(func() { s.openConsumer(consumer) })
						}
					}
				})
			})
		})
	})
}
