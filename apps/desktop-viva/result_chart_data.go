package main

import (
	"cmp"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/ui/plot"
)

// These follow chartData.ts of the web client.

// chartNumber is a value as a number, or NaN.
func chartNumber(v value) float64 {
	if v.kind != numberValue && v.kind != textValue {
		return math.NaN()
	}
	number, err := strconv.ParseFloat(strings.TrimSpace(v.text), 64)
	if err != nil || math.IsInf(number, 0) {
		return math.NaN()
	}
	return number
}

// numberColumns are the columns with a number in one of the rows.
func numberColumns(result *queryResult) []int {
	var columns []int
	for column := range result.Columns {
		if slices.ContainsFunc(result.Rows, func(row []value) bool { return !math.IsNaN(chartNumber(row[column])) }) {
			columns = append(columns, column)
		}
	}
	return columns
}

// timeUnit is what a number that is a time counts. Without one its size tells.
type timeUnit string

const (
	autoUnit timeUnit = "auto"
	seconds  timeUnit = "s"
	millis   timeUnit = "ms"
	micros   timeUnit = "us"
	nanos    timeUnit = "ns"
)

var epochNumber = regexp.MustCompile(`^[+-]?\d+(\.\d+)?$`)

// chartTimes are the ways databases write a moment. A fraction of a second and a zone
// may follow the last two.
var chartTimes = []string{"2006-01-02", "2006-01-02 15:04", "2006-01-02 15:04:05", "2006-01-02 15:04:05Z07:00", "2006-01-02 15:04:05Z07"}

// chartTime is a value as milliseconds since 1970, or NaN.
func chartTime(v value, unit timeUnit) float64 {
	text := strings.TrimSpace(v.text)
	if v.kind != numberValue && v.kind != textValue || text == "" {
		return math.NaN()
	}
	if v.kind == numberValue || epochNumber.MatchString(text) {
		return epochMillis(chartNumber(v), unit)
	}
	text = strings.Replace(text, "T", " ", 1)
	for i, layout := range chartTimes {
		zone := time.Local
		if i == 0 {
			zone = time.UTC // as a browser reads a day without a time
		}
		if at, err := time.ParseInLocation(layout, text, zone); err == nil {
			return float64(at.UnixMilli()) + float64(at.Nanosecond()%1e6)/1e6
		}
	}
	return math.NaN()
}

func epochMillis(number float64, unit timeUnit) float64 {
	if unit == autoUnit {
		switch size := math.Abs(number); {
		case size >= 1e17:
			unit = nanos
		case size >= 1e14:
			unit = micros
		case size >= 1e11:
			unit = millis
		case size >= 1e8:
			unit = seconds
		}
	}
	switch unit {
	case seconds:
		return number * 1e3
	case millis:
		return number
	case micros:
		return number / 1e3
	case nanos:
		return number / 1e6
	}
	return math.NaN()
}

// chartLabel names a column, with its place when another has the same name.
func chartLabel(columns []string, index int) string {
	for i, name := range columns {
		if i != index && name == columns[index] {
			return name + " #" + strconv.Itoa(index+1)
		}
	}
	return columns[index]
}

// maxChartSeries is the most series a grouped chart has.
const maxChartSeries = 24

// chartGroup is the rows with one value in the column a chart is grouped by.
type chartGroup struct {
	name string
	rows []int
}

// chartGroups is false when each group having perGroup series would be too many.
func chartGroups(rows [][]value, column, perGroup int) ([]chartGroup, bool) {
	var groups []chartGroup
	found, names := map[value]int{}, map[string]bool{}
	for i, row := range rows {
		at, ok := found[row[column]]
		if !ok {
			if at = len(groups); (at+1)*max(perGroup, 1) > maxChartSeries {
				return nil, false
			}
			label := cmp.Or(row[column].String(), `""`)
			name := label
			for n := 2; names[name]; n++ {
				name = label + " (" + strconv.Itoa(n) + ")"
			}
			found[row[column]], names[name] = at, true
			groups = append(groups, chartGroup{name: name})
		}
		groups[at].rows = append(groups[at].rows, i)
	}
	return groups, true
}

// sharedSlots gives the rows of all groups with the same label one place on the axis. A
// label that comes twice in a group has two.
func sharedSlots(labels []string, groups []chartGroup) (names []string, slots []int) {
	slots = make([]int, len(labels))
	places := map[string][]int{}
	for _, group := range groups {
		seen := map[string]int{}
		for _, row := range group.rows {
			label := labels[row]
			if seen[label] == len(places[label]) {
				places[label] = append(places[label], -1)
			}
			slots[row] = seen[label]
			seen[label]++
		}
	}
	for row, label := range labels { // in the order of the rows, not of the groups
		place := &places[label][slots[row]]
		if *place < 0 {
			*place = len(names)
			names = append(names, label)
		}
		slots[row] = *place
	}
	return names, slots
}

// chartChoice is what of a result a chart shows.
type chartChoice struct {
	kind  plot.Kind
	x     int
	ys    []int
	group int // column, or -1
	// named has the names of the columns along the axis, for a result of one row.
	named bool
	time  bool
	log   bool
	unit  timeUnit
}

type chartProblem uint8

const (
	noChartProblem chartProblem = iota
	nothingChosen
	noTimes
	tooManyGroups
)

// plotted is the data of a chart, or why there is none.
func (c chartChoice) plotted(result *queryResult) (plot.Spec, chartProblem) {
	spec := plot.Spec{Kind: c.kind, Log: c.log, Time: c.time && c.kind != plot.Pie && !c.named}
	columns, rows := result.Columns, result.Rows
	if len(c.ys) == 0 {
		return spec, nothingChosen
	}
	if c.named {
		line := plot.Series{Name: tr("Value")}
		for i, column := range slices.Sorted(slices.Values(c.ys)) {
			spec.Categories = append(spec.Categories, chartLabel(columns, column))
			line.Points = append(line.Points, plot.Point{X: float64(i), Y: chartNumber(rows[0][column])})
		}
		spec.Series = []plot.Series{line}
		return spec, noChartProblem
	}
	places := make([]float64, len(rows))
	labels := make([]string, len(rows))
	for i, row := range rows {
		if places[i] = float64(i); spec.Time {
			places[i] = chartTime(row[c.x], c.unit)
		} else if row[c.x].kind != nullValue {
			labels[i] = row[c.x].String()
		}
	}
	if spec.Time && !slices.ContainsFunc(places, func(at float64) bool { return !math.IsNaN(at) }) {
		return spec, noTimes
	}
	if c.group >= 0 && c.kind != plot.Pie {
		groups, ok := chartGroups(rows, c.group, len(c.ys))
		if !ok {
			return spec, tooManyGroups
		}
		if !spec.Time {
			names, slots := sharedSlots(labels, groups)
			spec.Categories = names
			for i, slot := range slots {
				places[i] = float64(slot)
			}
		}
		for _, group := range groups {
			for _, y := range c.ys {
				line := plot.Series{Name: group.name}
				if len(c.ys) > 1 {
					line.Name += " · " + chartLabel(columns, y)
				}
				for _, row := range group.rows {
					if point := (plot.Point{X: places[row], Y: chartNumber(rows[row][y])}); !math.IsNaN(point.X) && !math.IsNaN(point.Y) {
						line.Points = append(line.Points, point)
					}
				}
				slices.SortStableFunc(line.Points, func(a, b plot.Point) int { return cmp.Compare(a.X, b.X) })
				spec.Series = append(spec.Series, line)
			}
		}
		return spec, noChartProblem
	}
	if !spec.Time {
		spec.Categories = labels
	}
	for _, y := range c.ys {
		line := plot.Series{Name: chartLabel(columns, y), Points: make([]plot.Point, 0, len(rows))}
		for i, row := range rows {
			number := chartNumber(row[y])
			if math.IsNaN(number) {
				number = 0
			}
			line.Points = append(line.Points, plot.Point{X: places[i], Y: number})
		}
		spec.Series = append(spec.Series, line)
	}
	return spec, noChartProblem
}
