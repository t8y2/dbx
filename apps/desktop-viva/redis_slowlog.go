package main

import (
	"cmp"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type slowLogEntry struct {
	ID      uint64  `json:"id"`
	Time    int64   `json:"timestamp"`
	Micros  uint64  `json:"duration_micros"`
	Command string  `json:"command"`
	Client  *string `json:"client_addr"`
	Name    *string `json:"client_name"`
}

type redisMaster struct {
	Host string `json:"host"`
	Port int    `json:"port"`
}

func (e redisMaster) String() string {
	return fmt.Sprintf("%s:%d", e.Host, e.Port)
}

// The columns of the slow log.
type slowLogColumn uint8

const (
	slowLogID slowLogColumn = iota
	slowLogTime
	slowLogDuration
	slowLogCommand
	slowLogClient
	slowLogName
)

// redisSlowLog are the commands that took a server long (RedisSlowlogPanel.vue).
type redisSlowLog struct {
	page       *redisPage
	count      string
	nodes      []redisMaster // of a cluster, which has a log each
	node       redisMaster
	asked      bool // for the nodes
	loading    bool
	entries    []slowLogEntry
	sort       slowLogColumn
	descending bool
	list       ui.ListState
	open       bool // the dialog with one entry
	chosen     slowLogEntry
	text       sqlView
}

func (s *redisSlowLog) cluster() bool { return s.page.look().Mode == clusterRedis }

// show asks for the nodes of a cluster, to choose from.
func (s *redisSlowLog) show() {
	if s.asked || !s.cluster() {
		return
	}
	s.asked = true
	w, at := s.page.workspace, redisPlaceOf(s.page.at)
	w.background.run(func() func() {
		var nodes []redisMaster
		err := w.core.call("redis.nodes", at, &nodes)
		return func() {
			s.nodes, s.asked = nodes, err == nil // or it asks again the next time
			w.report(err)
		}
	})
}

func (s *redisSlowLog) query() {
	w := s.page.workspace
	var node *redisMaster
	if s.cluster() {
		if s.node.Host == "" {
			w.toast(tr("Please select a node first"))
			return
		}
		node = &s.node
	}
	count, err := strconv.Atoi(strings.TrimSpace(s.count))
	if err != nil {
		count = 100
	}
	count = min(max(count, 1), 10_000)
	s.count, s.loading = strconv.Itoa(count), true
	request := struct {
		redisPlace
		Count int          `json:"count"`
		Node  *redisMaster `json:"node,omitempty"`
	}{redisPlaceOf(s.page.at), count, node}
	w.background.run(func() func() {
		var entries []slowLogEntry
		err := w.core.call("redis.slowLog", request, &entries)
		return func() {
			s.loading = false
			if err != nil {
				w.report(errors.New(trf("Failed to fetch slow log: %s", err)))
				return
			}
			s.entries, s.sort, s.descending = entries, slowLogID, false
			s.arrange()
		}
	})
}

func (s *redisSlowLog) sortBy(column slowLogColumn) {
	s.descending = s.sort == column && !s.descending
	s.sort = column
	s.arrange()
}

func (s *redisSlowLog) arrange() {
	// What has no name comes last in both directions.
	text := func(a, b *string) int {
		switch {
		case a == nil && b == nil:
			return 0
		case a == nil:
			return 1
		case b == nil:
			return -1
		}
		return s.turned(compareLocale(*a, *b))
	}
	slices.SortStableFunc(s.entries, func(a, b slowLogEntry) int {
		switch s.sort {
		case slowLogTime:
			return s.turned(cmp.Compare(a.Time, b.Time))
		case slowLogDuration:
			return s.turned(cmp.Compare(a.Micros, b.Micros))
		case slowLogCommand:
			return s.turned(compareLocale(a.Command, b.Command))
		case slowLogClient:
			return text(a.Client, b.Client)
		case slowLogName:
			return text(a.Name, b.Name)
		}
		return s.turned(cmp.Compare(a.ID, b.ID))
	})
}

func (s *redisSlowLog) turned(order int) int {
	if s.descending {
		return -order
	}
	return order
}

func (e *slowLogEntry) time() string {
	if e.Time <= 0 {
		return "NIL"
	}
	return time.Unix(e.Time, 0).Format("2006-01-02 15:04:05")
}

func orNil(text *string) string {
	if text == nil {
		return "NIL"
	}
	return *text
}

func (s *redisSlowLog) declare() {
	ui.Row().FillWidth().Shrink(0).Height(41).PadX(12).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.3)).DrawOver(drawLowerEdge).Children(func() {
		label := func(text string) { ui.Text(tr(text)).FontSize(12).Weight(gfx.WeightMedium).Shrink(0).Color(ink) }
		label("Count")
		submitted := ui.TextField(&s.count, tr("Count"), tr("Count")).Width(80).Height(28).FontSize(12).Submitted()
		if s.cluster() {
			label("Node")
			ui.Select(&s.node, s.nodes, redisMaster.String).Label(tr("Node")).Placeholder(tr("Select a node")).MinWidth(140).Height(28).FontSize(12)
		}
		ui.Spacer()
		if (enabled(pageButton("Query", &lucide.Search, primaryButton), !s.loading).Clicked() || submitted) && !s.loading {
			ui.After(s.query)
		}
	})
	if len(s.entries) == 0 {
		if s.loading {
			ui.Row().FillWidth().Basis(0).Grow(1).Center().Children(func() { ui.Spinner().Size(20, 20) })
		} else {
			declareSmallNotice(tr("Click Query to fetch slow log entries"))
		}
	} else {
		s.declareTable()
	}
	s.declareEntry()
}

func (s *redisSlowLog) declareTable() {
	ui.Row().FillWidth().Height(25).Shrink(0).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Text(tr("Slow Log")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		ui.Text(trf("(%d entries)", len(s.entries))).FontSize(12).Color(mutedInk)
		if s.loading {
			ui.Spinner().Size(12, 12)
		}
	})
	columns := []struct {
		name  string
		width float32 // or what is left
	}{{"ID", 64}, {"Timestamp", 160}, {"Duration (μs)", 96}, {"Command", 0}, {"Client", 128}, {"Client Name", 128}}
	if !slices.ContainsFunc(s.entries, func(e slowLogEntry) bool { return e.Client != nil || e.Name != nil }) {
		columns = columns[:slowLogClient]
	}
	cell := func(i int, content func()) {
		box := ui.Row().Shrink(0).Items(ui.Center).PadRight(8)
		if width := columns[i].width; width > 0 {
			box.Width(width)
		} else {
			box.Basis(0).Grow(1).MinWidth(0)
		}
		box.Children(content)
	}
	ui.Row().FillWidth().Height(28).Shrink(0).PadX(12).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.2)).DrawOver(drawLowerEdge).Children(func() {
		for i, column := range columns {
			ui.Key(column.name)
			cell(i, func() {
				name := tr(column.name)
				if s.sort == slowLogColumn(i) {
					if name += " ↑"; s.descending {
						name = tr(column.name) + " ↓"
					}
				}
				button := ui.ButtonBase(trf("Sort by %s", tr(column.name))).Radius(2).Focus(focusLook())
				tint := mutedInk
				if button.State().Hovered {
					tint = ink
				}
				button.Children(func() { ui.Text(name).FontSize(12).Weight(gfx.WeightMedium).Color(tint).Ellipsis() })
				if button.Clicked() {
					ui.After(func() { s.sortBy(slowLogColumn(i)) })
				}
			})
		}
	})
	ui.List(&s.list, len(s.entries), func(row ui.ListRow) {
		entry := &s.entries[row.Index]
		row.Element.FillWidth().Height(32).PadX(12).Items(ui.Center).DrawOver(drawLowerEdge).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.3))).Children(func() {
			texts := []string{strconv.FormatUint(entry.ID, 10), entry.time(), strconv.FormatUint(entry.Micros, 10), onOneLine(firstPart(entry.Command)), orNil(entry.Client), orNil(entry.Name)}
			for i := range columns {
				ui.KeyInt(i)
				cell(i, func() {
					text := ui.Text(texts[i]).FontSize(12).Color(mutedInk).Ellipsis().EllipsisTooltip(true)
					if column := slowLogColumn(i); column == slowLogTime || column == slowLogCommand {
						text.Color(ink).Mono()
					} else if column == slowLogDuration {
						text.Mono()
					}
				})
			}
		})
		if row.Element.Clicked() {
			s.open, s.chosen = true, *entry
		}
	}).Label(tr("Slow Log")).FillWidth().Basis(0).Grow(1)
}

func (s *redisSlowLog) declareEntry() {
	if !s.open {
		return
	}
	e := &s.chosen
	dismissed, closed := dialog{name: "Slow log entry", title: trf("Slow Log Entry #%d", e.ID), width: 672}.declare(func() {
		ui.Column().FillWidth().PadBottom(8).Gap(8).Children(func() {
			for _, fact := range [][2]string{{"ID", strconv.FormatUint(e.ID, 10)}, {"Timestamp", e.time()}, {"Duration (μs)", trf("%d μs", e.Micros)}, {"Command", e.Command}, {"Client", orNil(e.Client)}, {"Client Name", orNil(e.Name)}} {
				ui.Key(fact[0])
				ui.Row().FillWidth().Gap(12).Items(ui.Start).Children(func() {
					ui.Text(tr(fact[0])).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk).Width(84).Shrink(0)
					if fact[0] == "Command" {
						ui.Column().Basis(0).Grow(1).MinWidth(0).Height(min(192, max(48, float32(strings.Count(fact[1], "\n")+1+len(fact[1])/80)*18+16))).Radius(4).Pad(8).Background(muted).Children(func() {
							s.text.declare("Command", fact[1], dialectFor("")).Fill()
						})
						return
					}
					ui.Wrap(fact[1]).FontSize(12).LineHeight(16).Mono().Color(ink).Basis(0).Grow(1).MinWidth(0).OverflowWrap(ui.OverflowWrapAnywhere)
				})
			}
		})
	}, nil)
	if dismissed || closed {
		s.open = false
	}
}
