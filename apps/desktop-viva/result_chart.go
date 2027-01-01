package main

import (
	"fmt"
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/plot"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// chartLooks is how the user wants charts drawn. It is kept with the layout.
type chartLooks struct {
	Values  bool     `json:"values"`
	Markers bool     `json:"markers"`
	Step    bool     `json:"step"`
	Unit    timeUnit `json:"timeUnit"`
}

// chartPane is the chart of the result on screen.
type chartPane struct {
	chartChoice
	from    *[]value // the first row it was made from, which tells results apart
	rows    int
	numbers []int // columns
	smooth  *bool // nil rounds lines over categories

	// made is what the data was worked out for.
	made    chartChoice
	spec    plot.Spec
	problem chartProblem
	plot    plot.Plot
	tight   bool // the bar has no room for all names

	menus    struct{ x, y, group bool }
	settings bool
	// looks and round are what the switches of the settings show.
	looks chartLooks
	round bool
}

// follow takes up a result that is new to the chart, and reports whether it has numbers.
func (c *chartPane) follow(current *statementResult) bool {
	if current == nil || !current.hasRows() || len(current.result.Rows) == 0 {
		return false
	}
	result := &current.result
	if first := &result.Rows[0]; c.from != first || c.rows != len(result.Rows) {
		c.from, c.rows, c.numbers, c.made = first, len(result.Rows), numberColumns(result), chartChoice{}
		c.group, c.named, c.x, c.ys = -1, false, 0, nil
		for i := range result.Columns {
			if !slices.Contains(c.numbers, i) {
				c.x = i
				break
			}
		}
		if len(c.numbers) > 0 {
			c.ys = c.numbers[:1:1]
		}
	}
	return len(c.numbers) > 0
}

func (c *chartPane) smoothed() bool {
	if c.smooth != nil {
		return *c.smooth
	}
	return c.kind == plot.Lines && !c.time
}

func same(a, b chartChoice) bool {
	return a.kind == b.kind && a.x == b.x && slices.Equal(a.ys, b.ys) && a.group == b.group && a.named == b.named && a.time == b.time && a.log == b.log && a.unit == b.unit
}

func (p *resultPane) declareChart(current *statementResult) {
	c, w := &p.chart, p.tab.workspace
	result, looks := &current.result, w.panes.layout.Chart
	c.unit = looks.Unit
	oneRow := c.kind == plot.Lines && len(result.Rows) == 1 && len(c.numbers) > 1
	if !oneRow {
		c.named = false
	}
	var groupable []int
	if c.kind != plot.Pie && !c.named && len(result.Rows) > 1 {
		for i := range result.Columns {
			if i != c.x && !slices.Contains(c.ys, i) {
				groupable = append(groupable, i)
			}
		}
	}
	if !slices.Contains(groupable, c.group) {
		c.group = -1
	}
	c.tight = p.tight
	c.declareBar(result, looks, oneRow, groupable)
	rule()
	if !same(c.made, c.chartChoice) {
		c.spec, c.problem = c.plotted(result)
		c.made = c.chartChoice
		c.made.ys = slices.Clone(c.ys)
	}
	ui.Column().FillWidth().Basis(0).Grow(1).Pad(8).Clip().Children(func() { // long names on the axis reach over its ends
		switch c.problem {
		case noTimes:
			ui.Column().Fill().Gap(12).Items(ui.Center).Justify(ui.Center).Children(func() {
				ui.Wrap(tr("The current X column has no recognizable time values, so the time axis cannot be shown. Pick another column or switch X back to category.")).
					FontSize(14).LineHeight(20).Color(mutedInk).TextCenter().MaxWidth(900)
				if textButton(tr("Back to category"), outlineButton, nil).Background(muted).Clicked() {
					c.time = false
				}
			})
		case tooManyGroups:
			centered(trf("Groups and Y columns produce more than %d series. Reduce the number of groups or Y columns.", maxChartSeries))
		case noChartProblem:
			spec := c.spec
			spec.Label, spec.Values, spec.Markers, spec.Step, spec.Smooth = "Chart", looks.Values, looks.Markers, looks.Step, c.smoothed()
			spec.Text, spec.Axis, spec.Line = ink.WithAlpha(ink.Alpha*0.8), mutedInk, hairline
			c.plot.View(spec).Fill()
		}
	})
	c.declareSettings(w, looks)
}

// declareBar chooses the kind of the chart and its columns.
func (c *chartPane) declareBar(result *queryResult, looks chartLooks, oneRow bool, groupable []int) {
	height := float32(35)
	if oneRow || len(groupable) > 0 {
		height = 40
	}
	quiet := func(text string) { ui.Text(tr(text)).FontSize(12).Color(mutedInk).Shrink(0) }
	divide := func(height float32) { ui.Row().Width(1).Height(height).Background(hairline).Shrink(0) }
	name := func(column int) string { return chartLabel(result.Columns, column) }
	ui.Row().FillWidth().Height(height).Shrink(0).PadX(12).Gap(12).Items(ui.Center).Background(barFill).Children(func() {
		ui.Row().Gap(6).Items(ui.Center).Shrink(0).Children(func() {
			quiet("Type")
			ui.Row().Gap(2).Children(func() {
				for i, label := range []string{"Bar", trIn("chart.line", "Line"), "Pie"} {
					ui.KeyInt(i)
					button := chartButton(label, c.kind == plot.Kind(i))
					if button.Clicked() {
						c.kind = plot.Kind(i)
					}
				}
			})
		})
		divide(16)
		if !c.named {
			ui.Row().Gap(6).Items(ui.Center).Shrink(0).Children(func() {
				quiet("X")
				columns := make([]int, len(result.Columns))
				for i := range columns {
					columns[i] = i
				}
				if column, ok := chartSelect(&c.menus.x, "X", c.x, columns, name); ok {
					c.x = column
				}
			})
			divide(16)
		}
		ui.Row().Gap(6).Items(ui.Center).Shrink(0).Children(func() {
			if c.named {
				quiet(trIn("grid.columnVisibility", "Columns"))
			} else {
				quiet("Y")
			}
			label := "0"
			if len(c.ys) > 0 {
				if label = name(c.ys[0]); len(c.ys) > 1 {
					label += fmt.Sprintf(" +%d", len(c.ys)-1)
				}
			}
			trigger := chartTrigger("Y", label, gfx.WeightMedium)
			if trigger.Clicked() {
				c.menus.y = !c.menus.y
			}
			ui.Menu(trigger, &c.menus.y, func(menu *ui.MenuItems) {
				smallMenu(menu)
				menu.WidthRange(224, 0)
				for _, column := range c.numbers {
					at := slices.Index(c.ys, column)
					if !menu.Item(name(column)).Checked(at >= 0).Toggled() {
						continue
					}
					if at < 0 {
						c.ys = append(slices.Clone(c.ys), column)
					} else {
						c.ys = slices.Delete(slices.Clone(c.ys), at, at+1)
					}
				}
			})
		})
		if len(groupable) > 0 {
			divide(height)
			ui.Row().Gap(6).Items(ui.Center).Shrink(0).Children(func() {
				if !c.tight {
					quiet("Group by column")
				}
				if column, ok := chartSelect(&c.menus.group, "Group by column", c.group, append([]int{-1}, groupable...), func(column int) string {
					if column < 0 {
						return tr("No grouping")
					}
					return name(column)
				}); ok {
					c.group = column
				}
			})
		}
		divide(16)
		if oneRow && chartButton("Column names on X axis", c.named).Clicked() {
			c.named = !c.named
		}
		ui.Spacer()
		settings := planTool
		if c.tight {
			settings = bareButton
		}
		if settings("Settings", lucide.Settings2, ink).Clicked() {
			c.settings = true
			c.looks, c.round = looks, c.smoothed()
		}
	})
}

func chartButton(label string, on bool) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(24).PadX(9).Shrink(0).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(accent)).
		Children(func() { ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium) })
	if on {
		button.Background(muted)
	}
	return button
}

// chartTrigger is a button that opens a list, with what is chosen.
func chartTrigger(name, chosen string, weight float32) ui.Box {
	return ui.ButtonBase(tr(name)).Height(24).MaxWidth(192).PadX(6).Gap(6).Shrink(0).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Children(func() {
		ui.Text(chosen).FontSize(12).Weight(weight).Ellipsis().Shrink(1)
		ui.Icon(ChevronDown).Size(16, 16).Color(mutedInk)
	})
}

func chartSelect(open *bool, name string, chosen int, choices []int, label func(int) string) (choice int, ok bool) {
	trigger := chartTrigger(name, label(chosen), 0)
	if trigger.Clicked() {
		*open = !*open
	}
	ui.Menu(trigger, open, func(menu *ui.MenuItems) {
		smallMenu(menu)
		for _, one := range choices {
			if menu.Item(label(one)).Chosen(one == chosen).Clicked() {
				choice, ok = one, true
			}
		}
	})
	return choice, ok
}

func (c *chartPane) declareSettings(w *workspace, looks chartLooks) {
	if !c.settings {
		return
	}
	ui.Key("chart settings")
	kept := &c.looks
	if c.round != c.smoothed() && !looks.Step {
		c.smooth = new(bool)
		*c.smooth = c.round
	}
	dismissed, closed := dialog{title: tr("Settings"), width: 448}.declare(func() {
		row := func(label string, control func()) {
			ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
				ui.Text(tr(label)).FontSize(12).Color(mutedInk).Basis(0).Grow(1)
				control()
			})
		}
		note := func(text string) {
			ui.Wrap(tr(text)).FontSize(11).LineHeight(18).Color(mutedInk).FillWidth()
		}
		ui.Column().FillWidth().Gap(16).Children(func() {
			row("X-Axis Type", func() {
				if c.named {
					ui.Text(tr("Category")).FontSize(14).Color(faint(ink, false))
					return
				}
				axisChoice("X-Axis Type", &c.time, []bool{false, true}, map[bool]string{false: "Category", true: "Time"})
			})
			if c.named {
				note("Column names as X always uses a category axis.")
			}
			row("Timestamp unit", func() {
				axisChoice("Timestamp unit", &kept.Unit, []timeUnit{autoUnit, seconds, millis, micros, nanos}, map[timeUnit]string{
					autoUnit: "Auto (by magnitude)", seconds: "Seconds", millis: "Milliseconds", micros: "Microseconds", nanos: "Nanoseconds",
				})
			})
			note("The time axis uses milliseconds; microsecond/nanosecond values are drawn as fractional milliseconds and nanosecond precision may be limited by floating-point precision.")
			row("Y-Axis Type", func() {
				axisChoice("Y-Axis Type", &c.log, []bool{false, true}, map[bool]string{false: "Linear", true: "Logarithmic"})
			})
			flip := func(label string, on *bool) ui.Box { return ui.Switch(on, "").Label(tr(label)).Size(32, 18) }
			row("Smooth Line", func() {
				if looks.Step { // steps are not rounded
					flip("Smooth Line", new(bool)).Disabled(true)
					return
				}
				flip("Smooth Line", &c.round)
			})
			row("Step line", func() { flip("Step line", &kept.Step) })
			row("Show data points", func() { flip("Show data points", &kept.Markers) })
			row("Show Values", func() { flip("Show Values", &kept.Values) })
		})
		ui.Row().Height(24)
	}, nil)
	if *kept != looks {
		chosen := *kept
		ui.After(func() { w.keepLayout(func(l *layout) { l.Chart = chosen }) })
	}
	if dismissed || closed {
		c.settings = false
	}
}

func axisChoice[T comparable](label string, value *T, choices []T, names map[T]string) {
	ui.Select(value, choices, func(choice T) string { return tr(names[choice]) }).Label(tr(label)).Width(128).Height(32).Shrink(0)
}
