package main

import (
	"fmt"
	"math/big"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// viewOptions are the settings of the results behind the wrench.
type viewOptions struct {
	open       bool
	freeze     bool // a copy of the setting, for its switch
	comparison tabComparison
}

func (p *resultPane) declareViewOptions() {
	current, o := p.current(), &p.options
	if p.tab.table != nil || !p.showsGrid(current) && !p.showsFailure(current) {
		return
	}
	button := paneButton("View options", func() { ui.Icon(lucide.Wrench).Size(16, 16).Color(ink) })
	if button.Clicked() {
		o.open, o.freeze = !o.open, prefs.FreezeFirst
	}
	w := p.tab.workspace
	ui.Popover(button, &o.open, ui.PopoverSpec{Width: 280, Align: ui.End, NoPadding: true}, func() {
		ui.Column().FillWidth().Children(func() {
			ui.Row().FillWidth().Height(32).PadX(12).Items(ui.Center).Background(barFill).Children(func() {
				ui.Text(tr("View options")).FontSize(12).Weight(gfx.WeightSemibold)
			})
			rule()
			ui.Row().FillWidth().Height(30).PadX(12).Gap(8).Items(ui.Center).Children(func() {
				ui.Icon(lucide.Snowflake).Size(14, 14).Color(mutedInk)
				ui.Text(tr("Freeze First Column Globally")).FontSize(12).Weight(gfx.WeightMedium).Basis(0).Grow(1)
				settingSwitch("Freeze First Column Globally", &o.freeze, 24, 14)
			})
			if o.freeze != prefs.FreezeFirst {
				w.keepPreferences(func(p *preferences) { p.FreezeFirst = o.freeze })
			}
			if p.comparable() && len(p.otherResults()) > 0 {
				row := ui.ButtonBase(tr("Compare query tabs")).FillWidth().Height(30).PadX(12).Gap(8).Items(ui.Center).Hover(ui.Look{}.Background(accent))
				row.Children(func() {
					ui.Icon(lucide.ArrowLeftRight).Size(14, 14).Color(mutedInk)
					ui.Text(tr("Compare query tabs")).FontSize(12).Weight(gfx.WeightMedium)
				})
				if row.Clicked() {
					o.open, o.comparison = false, tabComparison{open: true, chosen: map[string]bool{}}
				}
			}
		})
	})
}

// tabComparison counts which rows of the result are in that of another query tab.
type tabComparison struct {
	open    bool
	with    int // the ID of the other tab
	chosen  map[string]bool
	from    [2]*[]value // the rows that were compared
	outcome string
}

// comparable reports whether the pane shows rows of a query that can be compared.
func (p *resultPane) comparable() bool {
	current := p.current()
	return p.tab.table == nil && p.tab.documents == nil && !p.busy() && current != nil && current.hasRows()
}

// otherResults are the other query tabs with rows.
func (p *resultPane) otherResults() []*queryTab {
	var tabs []*queryTab
	for _, page := range p.tab.workspace.tabs {
		if tab, ok := page.(*queryTab); ok && tab != p.tab && tab.results.comparable() {
			tabs = append(tabs, tab)
		}
	}
	return tabs
}

func (p *resultPane) label() string {
	at := p.current().at
	parts := []string{p.tab.workspace.connectionName(at.ConnectionID)}
	if at.Database != "" {
		parts = append(parts, at.Database)
	}
	return strings.Join(append(parts, fullTitle(p.tab)), " / ")
}

// comparedColumns are the columns of the result that can be compared, by their names: the
// ones that are shown, have a name of their own and are not masked. While the connection
// has masks, a column that nobody knows the source of may be one of them.
func (view *resultGrid) comparedColumns() map[string]int {
	masked := map[string]bool{}
	for key, format := range formats.Columns {
		if format != nil && format.Kind == maskFormat && strings.HasPrefix(key, view.at.ConnectionID+"::") {
			masked[key] = true
		}
	}
	times := map[string]int{}
	for _, name := range view.set.result.Columns {
		times[name]++
	}
	columns := map[string]int{}
	for _, place := range view.shownColumns() {
		name := view.set.result.Columns[place]
		if strings.TrimSpace(name) == "" || times[name] > 1 {
			continue
		}
		keys := view.formatKeys(place)
		hidden := len(masked) > 0 && keys == nil
		for _, key := range keys {
			hidden = hidden || masked[key]
		}
		if !hidden {
			columns[name] = place
		}
	}
	return columns
}

// The most that is compared while the window waits.
const (
	comparedRows, comparedCells = 100_000, 200_000
	comparedText                = 8 << 20
)

// compareRows counts the rows that are in both lists, by the values in some columns of
// each. A row that is there twice counts twice. It is false when there is too much.
func compareRows(left, right [][]value, leftPlaces, rightPlaces []int) (matched int, ok bool) {
	rows := len(left) + len(right)
	if rows > comparedRows || rows*len(leftPlaces) > comparedCells {
		return 0, false
	}
	room := comparedText
	key := func(row []value, places []int) string {
		var b strings.Builder
		for _, place := range places {
			v := row[place]
			text := v.text
			if v.kind == numberValue { // 1.0 and 1 are one number
				if number, ok := new(big.Rat).SetString(text); ok {
					text = number.RatString()
				}
			}
			room -= len(text)
			fmt.Fprintf(&b, "%d:%d:%s", v.kind, len(text), text)
		}
		return b.String()
	}
	counts := map[string]int{}
	for _, row := range left {
		counts[key(row, leftPlaces)]++
	}
	for _, row := range right {
		if k := key(row, rightPlaces); counts[k] > 0 {
			counts[k]--
			matched++
		}
	}
	return matched, room >= 0
}

func (c *tabComparison) declare(p *resultPane) {
	if !c.open {
		return
	}
	if !p.comparable() {
		c.open = false
		return
	}
	tabs := p.otherResults()
	var other *resultPane
	ids := []int{0}
	labels := map[int]string{0: "Choose another query tab"}
	rows := func(pane *resultPane) [][]value { return pane.current().result.Rows }
	for _, tab := range tabs {
		ids = append(ids, tab.id)
		labels[tab.id] = trf("%s · Loaded rows %d", tab.results.label(), len(rows(&tab.results)))
		if tab.id == c.with {
			other = &tab.results
		}
	}
	var names []string
	var ours, theirs map[string]int
	if other != nil {
		ours, theirs = p.current().grid.comparedColumns(), other.current().grid.comparedColumns()
		for _, name := range p.current().result.Columns {
			if _, ok := ours[name]; ok {
				if _, ok := theirs[name]; ok {
					names = append(names, name)
				}
			}
		}
		if from := [2]*[]value{firstOf(rows(p)), firstOf(rows(other))}; c.from != from {
			c.from, c.outcome = from, ""
		}
	}
	var leftPlaces, rightPlaces []int
	for _, name := range names {
		if c.chosen[name] {
			leftPlaces, rightPlaces = append(leftPlaces, ours[name]), append(rightPlaces, theirs[name])
		}
	}
	ui.Key("compare query tabs")
	leave, compare := false, false
	dismissed, closed := dialog{title: tr("Compare query tabs"), width: 576}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Wrap(tr("Compare loaded rows by selected matching column names. Order and local filters are ignored. Duplicates count. No queries are run.")).
				FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			ui.Wrap(trf("%s · Loaded rows %d", p.label(), len(rows(p)))).FontSize(14).LineHeight(20).FillWidth()
			before := c.with
			ui.Select(&c.with, ids, func(id int) string { return tr(labels[id]) }).Label(tr("Choose another query tab")).FillWidth().Height(36)
			if c.with != before {
				c.outcome = ""
				clear(c.chosen)
			}
			switch {
			case len(names) > 0:
				ui.Scroll().FillWidth().MaxHeight(192).Radius(4).Border(1, hairline).Children(func() {
					ui.Flow().FillWidth().Pad(12).Gap(12).Children(func() {
						for _, name := range names {
							ui.Key(name)
							on := c.chosen[name]
							if ui.Checkbox(&on, name).Clicked() {
								c.chosen[name], c.outcome = !c.chosen[name], ""
							}
						}
					})
				})
			case other != nil:
				ui.Wrap(tr("No comparable columns. Check aliases, hidden fields, masks or truncation.")).FontSize(14).Color(mutedInk).FillWidth()
			}
			if c.outcome != "" {
				ui.Row().FillWidth().Pad(12).Radius(4).Background(muted).Children(func() { ui.Wrap(tr(c.outcome)).FontSize(14).FillWidth() })
			}
		})
	}, func() {
		ui.Spacer()
		leave = textButton(tr("Close"), outlineButton, nil).Clicked()
		compare = enabled(textButton(tr("Compare results"), primaryButton, nil), len(leftPlaces) > 0).Clicked()
	})
	if compare {
		c.outcome = "Results too large or incomplete. Narrow the query and check numeric precision."
		if matched, ok := compareRows(rows(p), rows(other), leftPlaces, rightPlaces); ok {
			c.outcome = trf("Matched %d · This tab only %d · Other tab only %d", matched, len(rows(p))-matched, len(rows(other))-matched)
		}
	}
	if leave || dismissed || closed {
		c.open = false
	}
}

func firstOf(rows [][]value) *[]value {
	if len(rows) == 0 {
		return nil
	}
	return &rows[0]
}
