package main

import (
	"math"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/vivaui/viva/ui/plot"
)

func TestValuesBecomeNumbersAndTimes(t *testing.T) {
	for _, v := range []value{{}, {kind: boolValue, text: "true"}, text(""), text("a"), text("Infinity")} {
		if !math.IsNaN(chartNumber(v)) || !math.IsNaN(chartTime(v, autoUnit)) {
			t.Errorf("%+v is a number or a time", v)
		}
	}
	if chartNumber(text(" 12.5 ")) != 12.5 {
		t.Error("a number in a text is not found")
	}
	noon := float64(time.Date(2026, 3, 1, 12, 0, 0, 0, time.Local).UnixMilli())
	for written, want := range map[string]float64{
		"2026-03-01 12:00:00": noon, "2026-03-01T12:00": noon, "2026-03-01 12:00:00.2505": noon + 250.5,
		"1970-01-01 01:00:00+01": 0, "1970-01-01 00:00:01Z": 1000, "1970-01-02": 86400e3,
		"946684800": 946684800e3, "1700000000123": 1700000000123, "1700000000123456": 1700000000123.456,
	} {
		if at := chartTime(text(written), autoUnit); math.Abs(at-want) > 0.001 {
			t.Errorf("%s is %v, want %v", written, at, want)
		}
	}
	if chartTime(text("42"), seconds) != 42e3 || !math.IsNaN(chartTime(text("42"), autoUnit)) || !math.IsNaN(chartTime(text("13:00"), autoUnit)) {
		t.Error("42 is a time without its unit, or an hour is a moment")
	}
}

func TestAGroupedChartSharesItsCategories(t *testing.T) {
	result := &queryResult{Columns: []string{"day", "who", "n", "n"}, Rows: [][]value{
		{text("mon"), text("ann"), text("1"), text("10")},
		{text("mon"), {}, text("2"), text("20")},
		{text("tue"), text("ann"), text("3"), text("x")},
		{text("mon"), text("ann"), text("4"), text("40")},
	}}
	spec, problem := chartChoice{x: 0, ys: []int{2, 3}, group: 1}.plotted(result)
	if problem != noChartProblem || !slices.Equal(spec.Categories, []string{"mon", "tue", "mon"}) {
		t.Fatalf("problem %d, categories %q", problem, spec.Categories)
	}
	want := []plot.Series{
		{Name: "ann · n #3", Points: []plot.Point{{X: 0, Y: 1}, {X: 1, Y: 3}, {X: 2, Y: 4}}},
		{Name: "ann · n #4", Points: []plot.Point{{X: 0, Y: 10}, {X: 2, Y: 40}}},
		{Name: "NULL · n #3", Points: []plot.Point{{X: 0, Y: 2}}},
		{Name: "NULL · n #4", Points: []plot.Point{{X: 0, Y: 20}}},
	}
	if !reflect.DeepEqual(spec.Series, want) {
		t.Errorf("the series are %+v", spec.Series)
	}
	many := &queryResult{Columns: []string{"a", "b"}}
	for i := range 25 {
		many.Rows = append(many.Rows, []value{text(string(rune('a' + i))), text("1")})
	}
	if _, problem := (chartChoice{x: 0, ys: []int{1}, group: 0}).plotted(many); problem != tooManyGroups {
		t.Error("25 series are not too many")
	}
	if _, problem := (chartChoice{x: 0, ys: []int{1}, group: -1, time: true}).plotted(many); problem != noTimes {
		t.Error("letters are times")
	}
}

func TestAChartStartsWithTheFirstText(t *testing.T) {
	current := &statementResult{}
	current.result = queryResult{Columns: []string{"id", "name", "size"}, Rows: [][]value{{text("1"), text("a"), text("2")}}}
	var c chartPane
	if !c.follow(current) || c.x != 1 || !slices.Equal(c.ys, []int{0}) {
		t.Errorf("the chart has column %d against %v", c.x, c.ys)
	}
	c.kind, c.named, c.ys = plot.Lines, true, []int{2, 0}
	spec, _ := c.plotted(&current.result)
	if !slices.Equal(spec.Categories, []string{"id", "size"}) || spec.Series[0].Points[1].Y != 2 {
		t.Errorf("one row is drawn as %+v", spec)
	}
	current.result.Rows = [][]value{{text("a"), text("b"), {}}}
	if c.follow(current) {
		t.Error("a result without numbers has a chart")
	}
}
