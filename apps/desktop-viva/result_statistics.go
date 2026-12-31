package main

import (
	"math/big"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui/datagrid"
)

// metricNames are the statistics of a selection, in the order the web client has them.
var metricNames = []string{"Sum", "Average", "Median", "Minimum", "Maximum", "Numeric count", "Distinct numbers", "Cells", "Rows"}

var metricIndexes = []int{0, 1, 2, 3, 4, 5, 6, 7, 8}

// statistics are of the numbers in the selected cells, digit for digit: a sum of
// bigints or numerics must not lose what a double has no room for. They follow
// summarizeSelection in gridSelection.ts of the web client.
type statistics struct {
	cells, rows int
	numbers     []*big.Rat // in order
	scale       int        // the most decimals one of them has
}

// averageDecimals are the least decimals an average is worked out to, and moreDecimals
// how many it has beyond those of its numbers.
const averageDecimals, moreDecimals = 12, 4

// statistics are those of the selection, and false when no cells are selected.
func (view *resultGrid) statistics() (statistics, bool) {
	selection := &view.grid.Selection
	if len(selection.Rows()) > 0 {
		return statistics{}, false
	}
	area := selection.Area()
	if len(area) == 0 {
		return statistics{}, false
	}
	if view.summed.valid && view.summed.version == view.set.version && slices.Equal(view.summed.area, area) {
		return view.summed.statistics, true
	}
	found := statistics{cells: area.Cells()}
	rows := map[int]bool{}
	area.Each(func(cell datagrid.Cell) bool {
		rows[cell.Row] = true
		if v := view.set.at(cell); v.kind == numberValue || v.kind == textValue {
			found.add(v.text)
		}
		return true
	})
	found.rows = len(rows)
	slices.SortFunc(found.numbers, (*big.Rat).Cmp)
	view.summed.valid, view.summed.version, view.summed.area, view.summed.statistics = true, view.set.version, area, found
	return found, true
}

func (s *statistics) add(text string) {
	text = strings.TrimSpace(text)
	if len(text) >= maxSortedDigits || !numberText.MatchString(text) {
		return
	}
	mantissa, exponent, _ := strings.Cut(strings.ToLower(text), "e")
	shift, err := strconv.Atoi(exponent)
	if exponent != "" && (err != nil || shift > maxSortedDigits || shift < -maxSortedDigits) {
		return
	}
	number, ok := new(big.Rat).SetString(text)
	if !ok {
		return
	}
	_, decimals, _ := strings.Cut(mantissa, ".")
	s.scale = max(s.scale, len(decimals)-shift)
	s.numbers = append(s.numbers, number)
}

// values are the statistics as text, in the order of metricNames.
func (s *statistics) values() []string {
	none := "—"
	average, median, least, most := none, none, none, none
	sum := new(big.Rat)
	distinct := 0
	for i, number := range s.numbers {
		sum.Add(sum, number)
		if i == 0 || number.Cmp(s.numbers[i-1]) != 0 {
			distinct++
		}
	}
	if count := len(s.numbers); count > 0 {
		half := big.NewRat(1, 2)
		mid := new(big.Rat).Set(s.numbers[count/2])
		if count%2 == 0 {
			mid.Add(mid, s.numbers[count/2-1]).Mul(mid, half)
		}
		mean := new(big.Rat).Quo(sum, big.NewRat(int64(count), 1))
		average = decimalText(mean, max(s.scale+moreDecimals, averageDecimals))
		median = decimalText(mid, s.scale+1)
		least, most = decimalText(s.numbers[0], s.scale), decimalText(s.numbers[count-1], s.scale)
	}
	return []string{
		decimalText(sum, s.scale), average, median, least, most,
		strconv.Itoa(len(s.numbers)), strconv.Itoa(distinct), strconv.Itoa(s.cells), strconv.Itoa(s.rows),
	}
}

// decimalText writes a number with at most scale decimals. A fraction has its
// thousands separated, as the web client writes them in English.
func decimalText(number *big.Rat, scale int) string {
	text := number.FloatString(scale)
	whole, decimals, _ := strings.Cut(text, ".")
	if decimals = strings.TrimRight(decimals, "0"); decimals == "" {
		if whole == "-0" {
			return "0"
		}
		return whole
	}
	sign := ""
	if whole[0] == '-' {
		sign, whole = "-", whole[1:]
	}
	for at := len(whole) - 3; at > 0; at -= 3 {
		whole = whole[:at] + "," + whole[at:]
	}
	return sign + whole + "." + decimals
}
