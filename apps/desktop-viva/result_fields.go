package main

import (
	"cmp"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// fieldDialog tells about the values of each column of a result.
type fieldDialog struct {
	open    bool
	search  ui.Field
	from    *[]value // the first row of the result it was worked out for
	sampled int      // rows, from the first
	columns []fieldColumn
	chosen  int // place in the result
	facts   fieldFacts
	of      int // the column facts are about, counted from one
}

type fieldColumn struct {
	index, filled int
	name, typed   string
}

// The most that is looked at: the window waits for it.
const (
	sampledRows, sampledCells = 10_000, 500_000
	sampledText               = 4_000_000 // bytes of a column
)

// sampleFields counts the values of the columns in the same first rows of each, so that
// their fill rates compare. A column with too much text is left out.
func sampleFields(result *queryResult) (columns []fieldColumn, rows int) {
	rows = min(len(result.Rows), sampledRows, max(sampledCells/max(len(result.Columns), 1), 1))
	for i, name := range result.Columns {
		column, size := fieldColumn{index: i, name: name}, 0
		if i < len(result.ColumnTypes) {
			column.typed = result.ColumnTypes[i]
		}
		for _, row := range result.Rows[:rows] {
			if row[i].kind != nullValue {
				column.filled++
				size += len(row[i].text)
			}
		}
		if size <= sampledText {
			columns = append(columns, column)
		}
	}
	return columns, rows
}

// fieldFacts are about the values of one column.
type fieldFacts struct {
	filled, distinct, empty int
	numeric                 bool
	zeros                   int
	least, most             string // empty unless it is numeric
	length                  string // the mean of a text, empty for another type
	frequent                []valueCount
}

type valueCount struct {
	value value
	count int
}

func describeField(rows [][]value, column int, typeName string) fieldFacts {
	kind := typeKindOf(typeName)
	facts := fieldFacts{numeric: kind == integerType || kind == numericType}
	places := map[value]int{}
	var counts []valueCount
	var least, most *sortKey
	characters := 0
	for _, row := range rows {
		v := row[column]
		if v.kind == nullValue {
			continue
		}
		facts.filled++
		at, ok := places[v]
		if !ok {
			at = len(counts)
			places[v], counts = at, append(counts, valueCount{value: v})
		}
		counts[at].count++
		if v.text == "" {
			facts.empty++
		}
		switch {
		case facts.numeric:
			key := sortKey{kind: v.kind, text: v.text, number: numberOf(v)}
			if key.number != nil && key.number.Sign() == 0 {
				facts.zeros++
			}
			if least == nil || key.compare(*least) < 0 {
				least = &key
			}
			if most == nil || key.compare(*most) > 0 {
				most = &key
			}
		case kind == stringType:
			characters += utf8.RuneCountInString(v.text)
		}
	}
	facts.distinct = len(counts)
	if least != nil {
		facts.least, facts.most = least.text, most.text
	}
	if kind == stringType && facts.filled > 0 {
		facts.length = trimmedNumber(float64(characters) / float64(facts.filled))
	}
	slices.SortStableFunc(counts, func(a, b valueCount) int { return cmp.Compare(b.count, a.count) })
	facts.frequent = counts[:min(len(counts), 10)]
	return facts
}

// trimmedNumber has two decimals at most.
func trimmedNumber(n float64) string {
	return strings.TrimSuffix(strings.TrimRight(strconv.FormatFloat(n, 'f', 2, 64), "0"), ".")
}

func (d *fieldDialog) show(result *queryResult) {
	*d = fieldDialog{open: true, from: &result.Rows[0]}
	d.columns, d.sampled = sampleFields(result)
}

func (d *fieldDialog) declare(p *resultPane) {
	current := p.current()
	if !d.open || current == nil || len(current.result.Rows) == 0 {
		return
	}
	result := &current.result
	if d.from != &result.Rows[0] { // it was read again
		chosen := d.chosen
		d.show(result)
		d.chosen = chosen
	}
	query := strings.ToLower(strings.TrimSpace(d.search.Text()))
	var shown []fieldColumn
	active := -1
	for _, column := range d.columns {
		if !strings.Contains(strings.ToLower(column.name), query) {
			continue
		}
		if active < 0 || column.index == d.chosen {
			active = len(shown)
		}
		shown = append(shown, column)
	}
	share := func(count int) string { return trimmedNumber(float64(count)/float64(d.sampled)*100) + "%" }
	small := func(text string, tint gfx.Color) ui.Box {
		return ui.Text(text).FontSize(12).FontFace(gridFace).Color(tint)
	}
	ui.Key("field statistics")
	dismissed, closed := dialog{title: tr("Field statistics"), width: 860}.declare(func() {
		ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
			ui.Wrap(fieldScope(d.sampled, len(result.Rows))).FontSize(14).LineHeight(20).Color(mutedInk).Basis(0).Grow(1)
			if textButton(tr("Save · Data quality report (HTML)"), outlineButton, nil).Shrink(0).Disabled(len(d.columns) == 0).Clicked() {
				ui.After(func() { d.saveReport(p) })
			}
		})
		ui.Row().FillWidth().Height(400).MarginTop(12).Radius(8).Border(1, hairline).Clip().Children(func() {
			ui.Column().WidthPercent(32).Shrink(0).FillHeight().Background(barFill).Children(func() {
				ui.Column().FillWidth().Pad(8).Gap(8).Children(func() {
					ui.TextField(&d.search, tr("Search columns..."), tr("Search columns...")).FillWidth().Height(28).FontSize(12)
					ui.Row().FillWidth().PadX(4).Children(func() {
						small(tr("Column"), mutedInk).Weight(gfx.WeightMedium)
						ui.Spacer()
						small(tr("Fill rate"), mutedInk).Weight(gfx.WeightMedium)
					})
				})
				rule()
				ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
					for i, column := range shown {
						ui.KeyInt(column.index)
						tint := ink
						row := ui.ButtonBase(column.name).FillWidth().Height(48).PadX(12).Gap(8).Items(ui.Center).Hover(ui.Look{}.Background(muted))
						if i == active {
							tint = primaryInk
							row.Background(primaryInk.WithAlpha(0.1))
						}
						row.Children(func() {
							ui.Column().Basis(0).Grow(1).Gap(1).Children(func() {
								small(column.name, tint).Weight(gfx.WeightMedium).Ellipsis()
								small(fmt.Sprintf("#%d · %s", column.index+1, cmp.Or(column.typed, "—")), mutedInk).FontSize(10).Ellipsis()
							})
							ui.Column().Shrink(0).Gap(4).Items(ui.End).Children(func() {
								small(share(column.filled), tint)
								meter(56, 4, 2, float32(column.filled)/float32(d.sampled), mutedInk.WithAlpha(mutedInk.Alpha*0.15), primaryInk.WithAlpha(0.7))
							})
						})
						if row.Clicked() {
							d.chosen = column.index
						}
						ui.Key("line" + strconv.Itoa(column.index))
						rule()
					}
				})
			})
			ui.Row().Width(1).FillHeight().Background(hairline).Shrink(0)
			if active < 0 {
				ui.Column().Basis(0).Grow(1).FillHeight().Items(ui.Center).Justify(ui.Center).Children(func() { small(tr("No columns found"), mutedInk) })
				return
			}
			column := shown[active]
			if d.of != column.index+1 {
				d.facts, d.of = describeField(result.Rows[:d.sampled], column.index, column.typed), column.index+1
			}
			ui.KeyInt(column.index)
			ui.Scroll().Basis(0).Grow(1).FillHeight().Children(func() {
				ui.Column().FillWidth().Pad(16).Gap(16).Children(func() { d.declareFacts(column, share, small) })
			})
		})
		ui.Row().Height(24)
	}, nil)
	if dismissed || closed {
		d.open = false
	}
}

// meter is a bar that is filled to a share.
func meter(width, height, radius, share float32, ground, fill gfx.Color) {
	bar := ui.Row().Height(height).Radius(radius).Background(ground)
	if width > 0 {
		bar.Width(width).Shrink(0)
	} else {
		bar.Basis(0).Grow(1)
	}
	bar.Children(func() { ui.Row().FillHeight().WidthPercent(share * 100).Radius(radius).Background(fill) })
}

func (d *fieldDialog) declareFacts(column fieldColumn, share func(int) string, small func(string, gfx.Color) ui.Box) {
	facts := &d.facts
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		ui.Text(column.name).FontSize(16).Weight(gfx.WeightSemibold).Shrink(1).Ellipsis()
		small(column.typed, mutedInk).Shrink(0)
	})
	list := [][2]string{{"NOT NULL", strconv.Itoa(facts.filled)}, {"NULL", strconv.Itoa(d.sampled - facts.filled)}, {"Distinct non-NULL", strconv.Itoa(facts.distinct)}}
	if facts.numeric {
		list = append(list, [2]string{"Zeros", strconv.Itoa(facts.zeros)})
	} else {
		list = append(list, [2]string{"Empty string", strconv.Itoa(facts.empty)})
	}
	for _, one := range [][2]string{{"Mean length", facts.length}, {"Minimum", facts.least}, {"Maximum", facts.most}} {
		if one[1] != "" {
			list = append(list, one)
		}
	}
	ui.Column().FillWidth().Gap(12).Children(func() {
		for from := 0; from < len(list); from += 3 {
			ui.KeyInt(from)
			ui.Row().FillWidth().Gap(16).Items(ui.Start).Children(func() {
				for i := from; i < from+3; i++ {
					ui.KeyInt(i)
					ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
						if i < len(list) {
							small(list[i][0], mutedInk)
							ui.Wrap(shortened(list[i][1])).FontSize(14).FontFace(gridFace).Weight(gfx.WeightSemibold).OverflowWrap(ui.OverflowWrapAnywhere).FillWidth()
						}
					})
				}
			})
		}
	})
	if len(facts.frequent) == 0 {
		return
	}
	rule()
	ui.Column().FillWidth().Gap(8).Children(func() {
		small("Top 10 values by count (% of sample)", mutedInk).Weight(gfx.WeightMedium)
		for i, one := range facts.frequent {
			ui.KeyInt(i)
			ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
				if one.value.text == "" {
					ui.Text(tr("Empty string")).FontSize(12).Italic().Color(mutedInk).WidthPercent(35).Shrink(0).Ellipsis()
				} else {
					ui.Text(shortened(one.value.text)).FontSize(12).Mono().WidthPercent(35).Shrink(0).Ellipsis()
				}
				meter(0, 8, 2, float32(one.count)/float32(d.sampled), muted, primaryInk.WithAlpha(0.75))
				ui.Row().Width(96).Shrink(0).Children(func() {
					small(strconv.Itoa(one.count), ink)
					ui.Spacer()
					small(share(one.count), mutedInk)
				})
			})
		}
	})
}

// shortened is the start of a long value.
func shortened(text string) string {
	if runes := []rune(text); len(runes) > 120 {
		return string(runes[:120]) + "…"
	}
	return text
}
