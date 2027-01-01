package main

import (
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// profileNode is a part of a search that was profiled; see elasticsearchProfile.ts.
type profileNode struct {
	Type        string             `json:"type"`
	Description string             `json:"description"`
	Time        float64            `json:"timeInNanos"`
	Self        float64            `json:"selfTimeInNanos"`
	Phases      map[string]float64 `json:"breakdown"`
	Share       float64            `json:"costShare"`
	Critical    bool               `json:"isCriticalPath"`
	Children    []*profileNode     `json:"children"`

	depth  int
	folded bool
	phases []string // the longest first
}

type profileShard struct {
	ID       string       `json:"id"`
	Tree     *profileNode `json:"tree"`
	Time     float64      `json:"totalTimeInNanos"`
	Searches int          `json:"searchCount"`

	count int // of the nodes
}

// profilePane shows where the time of a search went, when its request asked for that.
type profilePane struct {
	asked  *statementResult // the result whose answer was looked at, or is
	shards []*profileShard
	shard  int
	folded bool // or unfolded, all of them
	list   ui.ListState
	rows   []*profileNode
}

// Nodes as deep as this begin folded.
const profileFolds = 4

// follow looks for a profile in the answer of a result that is new.
func (v *profilePane) follow(w *workspace, r *statementResult) {
	if r == v.asked {
		return
	}
	*v = profilePane{asked: r}
	if r == nil || !speaksElastic(r.grid.databaseType) {
		return
	}
	body := r.result.Body
	if _, text, ok := r.answer(); ok {
		body = text
	}
	if !strings.Contains(body, `"profile"`) {
		return
	}
	w.background.run(func() func() {
		var shards []*profileShard
		err := w.core.call("elastic.profile", map[string]string{"body": body}, &shards)
		for _, shard := range shards {
			shard.count = shard.Tree.prepare(0)
		}
		return func() {
			if err == nil && v.asked == r {
				v.shards = shards
				v.arrange()
			}
		}
	})
}

// prepare counts the nodes of a tree.
func (n *profileNode) prepare(depth int) int {
	n.depth, n.folded = depth, depth >= profileFolds
	n.phases = slices.SortedFunc(maps.Keys(n.Phases), func(a, b string) int {
		if n.Phases[a] != n.Phases[b] {
			if n.Phases[a] > n.Phases[b] {
				return -1
			}
			return 1
		}
		return strings.Compare(a, b)
	})
	count := 1
	for _, child := range n.Children {
		count += child.prepare(depth + 1)
	}
	return count
}

func (n *profileNode) fold(folded bool) {
	n.folded = folded
	for _, child := range n.Children {
		child.fold(folded)
	}
}

// arrange lists the nodes that are shown.
func (v *profilePane) arrange() {
	v.rows = nil
	var add func(n *profileNode)
	add = func(n *profileNode) {
		v.rows = append(v.rows, n)
		if !n.folded {
			for _, child := range n.Children {
				add(child)
			}
		}
	}
	if v.shard < len(v.shards) {
		add(v.shards[v.shard].Tree)
	}
}

func (v *profilePane) declare() {
	shard := v.shards[v.shard]
	paneBar(func() {
		paneBadge(lucide.Gauge)
		ui.Text(tr("Profile")).FontSize(12).Weight(gfx.WeightMedium)
		if len(v.shards) > 1 {
			ui.Scroll().MarginLeft(4).Height(28).Basis(0).Grow(1).MaxWidth(float32(len(v.shards))*146 + 4).WheelSideways().Children(func() {
				ui.Row().Height(28).Pad(2).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.45)).Children(func() {
					for i, one := range v.shards {
						ui.KeyInt(i)
						if paneChoice(one.ID, i == v.shard).Tooltip(tr("Shard")).Clicked() && i != v.shard {
							v.shard = i
							v.arrange()
						}
					}
				})
			})
		}
		ui.Row().Height(21).Shrink(0).PadX(8).Radius(11).Border(1, hairline).Background(paper).Items(ui.Center).Children(func() {
			text := profileTime(shard.Time)
			if shard.Searches > 1 {
				text += " · " + trf("%d searches", shard.Searches)
			}
			ui.Text(text).FontSize(11).Mono().Color(mutedInk)
		})
		ui.Spacer()
		for _, all := range []struct {
			label  string
			icon   gfx.Icon
			folded bool
		}{{"Collapse all", lucide.ChevronsUp, true}, {"Expand all", lucide.ChevronsDown, false}} {
			if paneTool(all.label, all.icon, true) {
				shard.Tree.fold(all.folded)
				v.folded = true
				v.arrange()
			}
		}
	})
	rule()
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().Pad(12).Children(func() {
			if shard.count > 80 && !v.folded {
				ui.Row().FillWidth().MarginBottom(8).PadX(12).PadY(8).Radius(4).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
					ui.Wrap(trf("Large profile: deep nodes start collapsed (%d nodes)", shard.count)).FontSize(11).Color(mutedInk)
				})
			}
			for i, node := range v.rows {
				ui.KeyInt(i)
				v.declareNode(node)
			}
		})
	})
}

func (v *profilePane) declareNode(n *profileNode) {
	// The parts of a node stand behind a line at its left.
	ui.Row().FillWidth().Children(func() {
		for range n.depth {
			ui.Row().Width(13).FillHeight().Shrink(0).Justify(ui.End).Children(func() { ui.Row().Width(1).FillHeight().Background(hairline) })
			ui.Row().Width(8).Shrink(0)
		}
		ui.Column().Basis(0).Grow(1).MinWidth(0).PadTop(1).Children(func() {
			v.declareTimes(n)
			if n.folded || len(n.phases) == 0 {
				return
			}
			ui.Flow().FillWidth().MarginLeft(32).MarginTop(1).MarginBottom(1).Gap(4).Children(func() {
				ui.Text(strings.ToUpper(tr("Phases"))).FontSize(10).LineHeight(19).Color(mutedInk)
				for _, phase := range n.phases {
					ui.Key(phase)
					ui.Row().Height(19).PadX(4).Radius(4).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.6)).Children(func() {
						ui.Text(phase + ":" + profileTime(n.Phases[phase])).FontSize(10).Mono().Color(ink.WithAlpha(0.8))
					})
				}
			})
		})
	})
}

func (v *profilePane) declareTimes(n *profileNode) {
	line := ui.Row().FillWidth().Height(30).Shrink(0).PadX(8).Gap(4).Radius(4).Border(1, hairline).Items(ui.Center)
	if n.Critical {
		line.Border(1, criticalTint.line).Background(criticalTint.fill.WithAlpha(0.04))
	}
	line.Children(func() {
		if len(n.Children) > 0 {
			icon := lucide.ChevronDown
			if n.folded {
				icon = lucide.ChevronRight
			}
			if ui.ButtonBase(n.Type).Size(20, 20).MarginLeft(-4).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(muted)).
				Children(func() { ui.Icon(icon).Size(12, 12).Color(ink.WithAlpha(0.8)) }).Clicked() {
				n.folded = !n.folded
				ui.After(v.arrange)
			}
		} else {
			ui.Row().Size(20, 20).Shrink(0)
		}
		ui.Row().Height(20).PadX(4).Shrink(0).Radius(4).Background(muted).Items(ui.Center).Children(func() {
			ui.Text(n.Type).FontSize(12).Mono().Weight(gfx.WeightMedium)
		})
		ui.Text(n.Description).FontSize(12).Color(ink.WithAlpha(0.7)).Ellipsis().Basis(0).Grow(1).MinWidth(0).Hit(ui.ID(), n.Description).Tooltip(n.Description)
		ui.Text(fmt.Sprintf("self %s", profileTime(n.Self))).FontSize(12).Color(ink.WithAlpha(0.8)).Shrink(0).Hit(ui.ID(), tr("Self")).Tooltip(tr("Self"))
		ui.Text(fmt.Sprintf("total %s", profileTime(n.Time))).FontSize(12).Color(mutedInk).Shrink(0).Hit(ui.ID(), tr("Total")).Tooltip(tr("Total"))
		color, chip := heat(n.Share)
		if n.Self <= 0 {
			color, chip = mutedInk, unknownHeat
		}
		ui.Row().Width(96).Shrink(0).Gap(4).Items(ui.Center).Children(func() {
			ui.Row().Basis(0).Grow(1).Height(6).Radius(3).Background(muted).Clip().Draw(func(d *ui.DrawContext) {
				bar := d.Rect
				bar.Width *= float32(min(n.Share, 1))
				d.Canvas.Rounded(bar, 3, color)
			})
			ui.Row().PadX(4).Height(14).Shrink(0).Radius(4).Items(ui.Center).Background(chip.fill).Children(func() {
				ui.Text(share(n.Share)).FontSize(10).Mono().Weight(gfx.WeightSemibold).Color(chip.ink)
			}).Hit(ui.ID(), tr("Self time excludes children; the bar shows the share of the shard's total query time.")).Tooltip(tr("Self time excludes children; the bar shows the share of the shard's total query time."))
		})
		if n.Critical {
			ui.Row().PadX(4).Height(19).Shrink(0).Radius(4).Border(1, criticalTint.line).Background(criticalTint.fill).Items(ui.Center).Hit(ui.ID(), tr("Critical path")).Tooltip(tr("Critical path")).Children(func() {
				ui.Text(tr("Critical")).FontSize(10).Weight(gfx.WeightSemibold).Color(criticalTint.ink)
			})
		}
	})
}

var criticalTint tint

var _ = themed(func(pick shades) {
	orange := gfx.RGB(255, 105, 0)
	criticalTint = tint{orange.WithAlpha(0.35), orange.WithAlpha(0.1), pick(gfx.RGB(202, 53, 0), gfx.RGB(255, 184, 106))}
})

func share(of float64) string {
	if of *= 100; of >= 10 {
		return strconv.FormatFloat(of, 'f', 0, 64) + "%"
	}
	return strconv.FormatFloat(of, 'f', 1, 64) + "%"
}

// profileTime is a time as formatProfileNanos of the web client writes it.
func profileTime(time float64) string {
	for _, unit := range []struct {
		name  string
		nanos float64
		whole float64 // from here on without decimals
		most  int     // of them otherwise
	}{{"s", 1e9, 1e18, 2}, {"ms", 1e6, 100, 1}, {"µs", 1e3, 100, 1}} {
		if time >= unit.nanos {
			value, decimals := time/unit.nanos, unit.most
			if value >= unit.whole {
				decimals = 0
			}
			text := strconv.FormatFloat(value, 'f', decimals, 64)
			if decimals > 0 {
				text = strings.TrimRight(strings.TrimRight(text, "0"), ".")
			}
			return text + unit.name
		}
	}
	return fmt.Sprintf("%sns", strconv.FormatFloat(max(time, 0), 'f', -1, 64))
}
