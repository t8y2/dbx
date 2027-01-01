package main

import (
	"cmp"
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type kafkaGroup struct {
	ID         string          `json:"groupId"`
	State      string          `json:"state"`
	Members    *int64          `json:"memberCount"`
	Topics     []string        `json:"topics"`
	Lag        *int64          `json:"totalLag"`
	KnowsLag   bool            `json:"lagAvailable"`
	Partitions []kafkaGroupLag `json:"partitions"`
	Error      string          `json:"error"`
}

type kafkaGroupLag struct {
	Topic     string  `json:"topic"`
	Partition int     `json:"partition"`
	Leader    string  `json:"leaderHost"`
	Consumer  *string `json:"consumerHost"`
	Committed *int64  `json:"currentOffset"`
	End       *int64  `json:"endOffset"`
	Lag       *int64  `json:"lag"`
}

// kafkaGroups lists the groups of consumers of a cluster, and how far behind each is
// (KafkaConsumerGroupsPanel.vue).
type kafkaGroups struct {
	page     *mqPage
	request  mqRequest
	all      []kafkaGroup
	shown    []int
	search   string
	selected string
	split    ui.SplitterState
	table    mqTable
	lags     mqTable
}

func newKafkaGroups(p *mqPage) *kafkaGroups {
	return &kafkaGroups{page: p, table: mqTable{name: "kafka groups"}, lags: mqTable{name: "kafka lags"}}
}

func (g *kafkaGroups) load() {
	mqRead(g.page, &g.request, "mq.kafkaGroups", nil, func(snapshot struct {
		Groups []kafkaGroup `json:"groups"`
	}) {
		g.all = snapshot.Groups
		// Those that are behind most come first, and those nobody knows that of last.
		slices.SortFunc(g.all, func(a, b kafkaGroup) int {
			if a.KnowsLag != b.KnowsLag {
				if a.KnowsLag {
					return -1
				}
				return 1
			}
			return cmp.Or(cmp.Compare(lagOf(b.Lag), lagOf(a.Lag)), compareLocale(a.ID, b.ID))
		})
		g.arrange()
	})
}

func lagOf(lag *int64) int64 {
	if lag == nil {
		return 0
	}
	return *lag
}

func (g *kafkaGroups) arrange() {
	word := strings.ToLower(strings.TrimSpace(g.search))
	g.shown = g.shown[:0]
	found := false
	for i := range g.all {
		group := &g.all[i]
		if strings.Contains(strings.ToLower(group.ID), word) || slices.ContainsFunc(group.Topics, func(topic string) bool { return strings.Contains(strings.ToLower(topic), word) }) {
			g.shown = append(g.shown, i)
			found = found || group.ID == g.selected
		}
	}
	if !found && len(g.shown) > 0 {
		g.selected = g.all[g.shown[0]].ID
	}
}

func (g *kafkaGroups) declare() {
	mqBar("Consumer Groups", func() {
		if mqSearch(&g.search, "Search group or topic").Changed() {
			g.arrange()
			g.table.list.ScrollIntoView(0)
			ui.Canvas().RequestFrame()
		}
		if len(g.all) > 0 {
			ui.Text(fmt.Sprintf("%d / %d", len(g.shown), len(g.all))).FontSize(13).Color(mutedInk)
		}
		ui.Spacer()
		mqRefresh(&g.request, g.load)
	})
	switch {
	case g.request.failure != "":
		mqFailure(g.request.failure)
		return
	case g.request.busy && len(g.all) == 0:
		mqNotice(tr("Loading consumer groups..."))
		return
	case len(g.all) == 0:
		mqNotice(tr("No consumer groups"))
		return
	case len(g.shown) == 0:
		mqNotice(tr("No matching consumer groups"))
		return
	}
	i := slices.IndexFunc(g.all, func(group kafkaGroup) bool { return group.ID == g.selected })
	mqPanes(&g.split, 0.5, g.declareTable, func() {
		if i >= 0 {
			g.declareGroup(&g.all[i])
		}
	})
}

// mqPanes are two parts of a panel with a line between them that moves. share is what the
// upper one has at first.
func mqPanes(split *ui.SplitterState, share float32, upper, lower func()) {
	if split.Pos == 0 && split.Ratio == 0 {
		split.Ratio = share
	}
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
		ui.Column().FillWidth().Height(split.Pos).Shrink(0).Clip().Children(upper)
		ui.SplitterBase(split).Mins(100, 100).Label(tr("Resize panel")).SplitterThickness(5).Draw(func(d *ui.DrawContext) {
			line := hairline
			if d.State.Hovered || d.State.Pressed {
				line = primaryInk
			}
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + 2, Width: d.Rect.Width, Height: 1}, line)
		})
		ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Clip().Children(lower)
	})
}

func (g *kafkaGroups) declareTable() {
	g.table.columns = []mqColumn{
		{name: "Group ID", width: 280, least: 160, grows: 1}, {name: "State", width: 130, least: 80}, {name: "Members", width: 110, least: 80},
		{name: "Topics", width: 240, least: 140, grows: 1}, {name: "Total lag", width: 120, least: 90, right: true},
	}
	g.table.declare(g.page.workspace, tr("Consumer Groups"), len(g.shown), 42, func(i int, row ui.ListRow) {
		group := &g.all[g.shown[i]]
		row.Element.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
		if group.ID == g.selected {
			row.Element.Background(primaryInk.WithAlpha(0.08))
		}
		if row.Element.Clicked() {
			g.selected = group.ID
			g.lags.list.ScrollIntoView(0)
			ui.Canvas().RequestFrame()
		}
	}, func(i, column int) {
		group := &g.all[g.shown[i]]
		switch column {
		case 0:
			mqCellText(group.ID).Weight(gfx.WeightMedium)
			if group.Error != "" {
				ui.Icon(lucide.TriangleAlert).Size(14, 14).Shrink(0).Color(amber500).Hit(ui.ID(), tr("Some metrics are unavailable")).Tooltip(group.Error)
			}
		case 1:
			mqBadge(firstText(group.State, "UNKNOWN"), blue500)
		case 2:
			mqCellText(mqOptional(group.Members))
		case 3:
			mqQuietText(orDash(strings.Join(group.Topics, ", ")))
		case 4:
			if !group.KnowsLag {
				mqQuietText("-")
				return
			}
			g.declareLag(group.Lag)
		}
	})
}

func (g *kafkaGroups) declareLag(lag *int64) {
	text := mqCellText(mqOptional(lag))
	if lagOf(lag) > 0 {
		text.Color(amber500).Weight(gfx.WeightMedium)
	}
}

func (g *kafkaGroups) declareGroup(group *kafkaGroup) {
	p := g.page
	ui.Row().FillWidth().Height(52).Shrink(0).PadX(16).Gap(8).Items(ui.Center).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
			ui.Text(group.ID).FontSize(14).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
			ui.Text(tr("Partition lag details")).FontSize(12).Color(mutedInk)
		})
		if group.Error != "" {
			mqBadge(tr("Some metrics are unavailable"), amber500).Hit(ui.ID(), tr("Some metrics are unavailable")).Tooltip(group.Error)
		}
		if mqAction("Delete Group", dangerButton).Clicked() {
			id := group.ID
			ui.After(func() {
				// The group is deleted by its name, whatever the topic is.
				ref := mqTopicRef{Persistent: true}
				p.ask("Delete Group", trf("Delete consumer group \"%s\"? This removes its committed offsets across all topics.", id), mqOperation("Delete consumer group", "group", id),
					"mq.deleteSubscription", map[string]any{"topic": ref, "sub": id, "force": false}, g.load)
			})
		}
	})
	if len(group.Partitions) == 0 {
		mqNotice(tr("No committed offsets or assigned partitions"))
		return
	}
	g.lags.columns = []mqColumn{
		{name: "Topic", width: 200, least: 120, grows: 1}, {name: "Partition", width: 80, least: 60, right: true}, {name: "Consumer host", width: 170, least: 100}, {name: "Leader host", width: 170, least: 100},
		{name: "Committed offset", width: 130, least: 80, right: true}, {name: "Log end offset", width: 120, least: 80, right: true}, {name: "Lag", said: trIn("mqKafkaConsumerGroups.lag", "Lag"), width: 100, least: 60, right: true},
	}
	g.lags.declare(p.workspace, tr("Partition lag details"), len(group.Partitions), 40, nil, func(i, column int) {
		lag := &group.Partitions[i]
		switch column {
		case 0:
			about := trf("Open subscriptions for %s", lag.Topic)
			link := ui.ButtonBase(about).MinWidth(0).Radius(2).Tooltip(about).Focus(focusLook())
			tint := primaryInk
			link.Children(func() { ui.Text(lag.Topic).FontSize(13).Weight(gfx.WeightMedium).Color(tint).Ellipsis() })
			if link.Clicked() {
				topic := mqTopic{Name: lag.Topic, Short: lag.Topic, Persistent: true}
				ui.After(func() {
					p.topic, p.subscription = &topic, ""
					p.show(mqSubscriptionsSide)
				})
			}
		case 1:
			mqCellText(fmt.Sprint(lag.Partition))
		case 2:
			host := ""
			if lag.Consumer != nil {
				host = *lag.Consumer
			}
			mqQuietText(orDash(host))
		case 3:
			mqQuietText(orDash(lag.Leader))
		case 4:
			mqCellText(mqOptional(lag.Committed))
		case 5:
			mqCellText(mqOptional(lag.End))
		case 6:
			g.declareLag(lag.Lag)
		}
	})
}
