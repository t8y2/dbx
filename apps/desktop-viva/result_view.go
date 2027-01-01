package main

import (
	"math/big"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/ui/datagrid"
)

// rowStatus is which rows the grid shows, by what is to be done with them.
type rowStatus uint8

const (
	allRows rowStatus = iota
	changedRows
	editedRows
	newRows
	deletedRows
)

func (s rowStatus) String() string {
	return [...]string{"All rows", "Changed", "Updated Items", "New Items", "Deleted Items"}[s]
}

// columnSort is the order of a result by one of its columns.
type columnSort struct {
	column     int
	descending bool
	// local sorts the rows that were read; otherwise the database sorts all of them.
	local bool
}

// resultView is what of a result the grid shows and in which order.
type resultView struct {
	status rowStatus
	sort   *columnSort
	// values are, for a column with a filter, the values it lets through.
	values map[int]map[value]bool
	// conditions are, for a column, what its values have to be.
	conditions map[int]*condition
	choosing   bool   // the list of statuses is open
	search     string // a text that the rows have, as foldedText gives it
}

func (v *resultView) filtered() bool {
	return v.status != allRows || len(v.values) > 0 || len(v.conditions) > 0 || v.search != ""
}

// arrange works out the order of the rows after a change of the view or the drafts.
func (set *resultSet) arrange() {
	set.version++
	sorted := set.view.sort != nil && set.view.sort.local
	if !sorted && !set.view.filtered() {
		set.order = nil
		if set.anchored() {
			set.order = set.withAdded(numbersTo(len(set.result.Rows)))
		}
		return
	}
	edited := map[int]bool{}
	for cell := range set.drafts.cells {
		edited[cell.Row] = true
	}
	order := []int{}
	for row, values := range set.result.Rows {
		shown := true
		switch deleted := set.drafts.deleted[row]; set.view.status {
		case changedRows:
			shown = deleted || edited[row]
		case editedRows:
			shown = edited[row] && !deleted
		case deletedRows:
			shown = deleted
		case newRows:
			shown = false
		}
		for column, allowed := range set.view.values {
			shown = shown && column < len(values) && allowed[values[column]]
		}
		for column, wanted := range set.view.conditions {
			shown = shown && column < len(values) && wanted.holds(values[column], set.typeOf(column))
		}
		if shown && set.view.search != "" {
			shown = false
			for column := range set.width() {
				shown = shown || holdsFolded(set.valueAt(datagrid.Cell{Row: row, Column: set.column(column)}).searched(), set.view.search)
			}
		}
		if shown {
			order = append(order, row)
		}
	}
	if sorted {
		sortRows(order, set.result.Rows, *set.view.sort, set.typeOf(set.view.sort.column))
	}
	if set.view.status != editedRows && set.view.status != deletedRows {
		order = set.withAdded(order)
	}
	set.order = order
}

// typeOf is the type of a result column: as the driver names it, or the table.
func (set *resultSet) typeOf(column int) string {
	if column < len(set.result.ColumnTypes) && set.result.ColumnTypes[column] != "" {
		return set.result.ColumnTypes[column]
	}
	return set.typeName(column)
}

// maxSortedDigits bounds the numbers read for a sort: an exponent can make a short
// text a number of a billion digits, and no column holds longer ones.
const maxSortedDigits = 400

// sortKey is a value read once for a sort.
type sortKey struct {
	kind   valueKind
	text   string
	number *big.Rat
	time   *time.Time
}

// sortRows orders rows by a column as dataGridSort.ts of the web client does: NULLs
// last either way, numbers by value, dates by instant and before other text, and text
// with the numbers in it by value. Rows that tie keep their order.
func sortRows(order []int, rows [][]value, by columnSort, typeName string) {
	numeric := typeName == "" || isNumeric(typeName)
	keys := make(map[int]sortKey, len(order))
	for _, row := range order {
		v := rows[row][by.column]
		key := sortKey{kind: v.kind, text: v.text}
		if v.kind == numberValue || numeric && v.kind == textValue {
			key.number = numberOf(v)
		}
		if v.kind == textValue && key.number == nil {
			key.time = instant(v.text)
		}
		keys[row] = key
	}
	slices.SortStableFunc(order, func(a, b int) int {
		left, right := keys[a], keys[b]
		switch {
		case left.kind == nullValue || right.kind == nullValue:
			if left.kind == right.kind {
				return 0
			} else if left.kind == nullValue {
				return 1
			}
			return -1
		}
		compared := left.compare(right)
		if by.descending {
			return -compared
		}
		return compared
	})
}

// numberOf reads a value as a number, digit for digit; nil when it is none.
func numberOf(v value) *big.Rat {
	text := strings.TrimSpace(v.text)
	if !numberText.MatchString(text) || len(text) >= maxSortedDigits {
		return nil
	}
	number, _ := new(big.Rat).SetString(strings.TrimSuffix(text, "."))
	return number
}

func (k sortKey) compare(other sortKey) int {
	switch {
	case k.number != nil && other.number != nil:
		return k.number.Cmp(other.number)
	case k.time != nil && other.time != nil:
		return k.time.Compare(*other.time)
	case k.time != nil:
		return -1
	case other.time != nil:
		return 1
	}
	return compareNatural(k.text, other.text)
}

// instant reads a whole text as a date, or a date and time, of a database.
func instant(text string) *time.Time {
	text = strings.Replace(strings.TrimSpace(text), "T", " ", 1)
	if len(text) < 10 || text[4] != '-' {
		return nil
	}
	for _, layout := range []string{
		"2006-01-02", "2006-01-02 15:04", "2006-01-02 15:04:05", "2006-01-02 15:04:05Z07:00",
		"2006-01-02 15:04:05-07", "2006-01-02 15:04:05-0700", "2006-01-02 15:04:05 Z07:00",
	} {
		if read, err := time.Parse(layout, text); err == nil {
			return &read
		}
	}
	return nil
}
