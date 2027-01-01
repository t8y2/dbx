package main

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
)

// The boosts of conditions, as in sqlCompletion.ts: above single columns, and what is said by
// a key above what only names say.
const (
	catalogKeyBoost   = 6000
	namedKeyBoost     = 2800
	sharedKeyBoost    = 2700
	sharedColumnBoost = 2650
	anyKeyBoost       = 1650
)

// joinConditions offers what ON compares: by foreign keys, and by the names of columns.
func (s *suggester) joinConditions() {
	if s.context.previous != "ON" || len(s.context.tables) < 2 {
		return
	}
	last := s.context.tables[len(s.context.tables)-1]
	right := s.joined(last)
	for _, table := range s.context.tables[:len(s.context.tables)-1] {
		left := s.joined(table)
		said := map[string]bool{}
		s.keyConditions(left, right, said)
		s.keyConditions(right, left, said)
		s.namedConditions(left, right, said)
	}
}

// joinedTable is a table of a join with what is known of it, which may be nothing.
type joinedTable struct {
	tableReference
	called string
	tableColumns
}

func (s *suggester) joined(table tableReference) joinedTable {
	joined := joinedTable{tableReference: table, called: table.name}
	if table.alias != "" {
		joined.called = table.alias
	}
	if object := s.index.table(table.schema, table.name, s.preferredSchema()); object != nil && !table.common {
		joined.tableColumns = *s.workspace.metadata.tableColumns(s.workspace, s.at, object)
	}
	return joined
}

func (t *joinedTable) column(name string) *columnDetails {
	at := slices.IndexFunc(t.Columns, func(column columnDetails) bool { return strings.EqualFold(column.Name, name) })
	if at < 0 {
		return nil
	}
	return &t.Columns[at]
}

// written is a column with its table, as it is written.
func (t *joinedTable) written(column *columnDetails) string {
	if column.Apply != "" {
		return t.called + "." + column.Apply
	}
	return t.called + "." + column.Name
}

func (s *suggester) keyConditions(from, to joinedTable, said map[string]bool) {
	for _, key := range from.ForeignKeys {
		if strings.EqualFold(key.RefTable, to.name) {
			condition := fmt.Sprintf("%s.%s = %s.%s", from.called, key.Column, to.called, key.RefColumn)
			said[pairOf(key.Column, key.RefColumn, from.called)] = true
			s.add(completion{kind: snippetCompletion, label: condition, detail: "JOIN condition from foreign key", apply: condition}, catalogKeyBoost)
		}
	}
}

// pairOf is two columns whichever of them comes first; first is the table of column.
func pairOf(column, other, first string) string {
	return strings.ToLower(first + "\x00" + column + "\x00" + other)
}

// namedConditions are what the names of columns say when they are of the same type.
func (s *suggester) namedConditions(left, right joinedTable, said map[string]bool) {
	some := len(said) > 0
	offer := func(a, b *columnDetails, boost float64) {
		if a == nil || b == nil || joinFamily(a.DataType) != joinFamily(b.DataType) || said[pairOf(a.Name, b.Name, left.called)] || said[pairOf(b.Name, a.Name, right.called)] {
			return
		}
		said[pairOf(a.Name, b.Name, left.called)] = true
		some = some || boost >= sharedKeyBoost
		condition := left.written(a) + " = " + right.written(b)
		s.add(completion{kind: snippetCompletion, label: condition, detail: "JOIN condition", apply: condition}, boost)
	}
	leftID, rightID := left.column("id"), right.column("id")
	offer(leftID, right.column(singular(left.name)+"_id"), namedKeyBoost)
	offer(left.column(singular(right.name)+"_id"), rightID, namedKeyBoost)
	isKey := func(column *columnDetails) bool { return strings.HasSuffix(strings.ToLower(column.Name), "_id") }
	for i := range left.Columns {
		column := &left.Columns[i]
		if strings.EqualFold(column.Name, "id") {
			continue // every table has one, and they have nothing to do with each other
		}
		boost := float64(sharedColumnBoost)
		if isKey(column) {
			boost = sharedKeyBoost
		}
		offer(column, right.column(column.Name), boost)
	}
	if some {
		return
	}
	for i := range left.Columns {
		if isKey(&left.Columns[i]) {
			offer(&left.Columns[i], rightID, anyKeyBoost)
		}
	}
	for i := range right.Columns {
		if isKey(&right.Columns[i]) {
			offer(leftID, &right.Columns[i], anyKeyBoost)
		}
	}
}

// joinFamilies are types whose values can be compared to each other.
var joinFamilies = []struct {
	name  string
	types *regexp.Regexp
}{
	{"uuid", regexp.MustCompile(`\b(uuid|uniqueidentifier)\b`)},
	{"number", regexp.MustCompile(`\b(bigint|int8|integer|int|int4|smallint|int2|tinyint|serial|bigserial|number|numeric|decimal)\b`)},
	{"text", regexp.MustCompile(`\b(char|text|clob|string|varchar|nvarchar|nchar|character)\b`)},
	{"boolean", regexp.MustCompile(`\b(bool|boolean|bit)\b`)},
	{"time", regexp.MustCompile(`\b(date|time|timestamp|datetime)\b`)},
}

func joinFamily(dataType string) string {
	dataType = strings.ToLower(dataType)
	for _, family := range joinFamilies {
		if family.types.MatchString(dataType) {
			return family.name
		}
	}
	base, _ := splitType(dataType)
	return base
}

// singular is what one row of a table is called, when the table has an English plural.
func singular(table string) string {
	table = strings.ToLower(table)
	if stem, ok := strings.CutSuffix(table, "ies"); ok && stem != "" {
		return stem + "y"
	}
	for _, end := range []string{"ses", "xes", "zes", "ches", "shes"} {
		if strings.HasSuffix(table, end) && table != end {
			if end == "ses" && !strings.HasSuffix(table, "sses") && !strings.HasSuffix(table, "uses") {
				break // a case, not a cas
			}
			return strings.TrimSuffix(table, "es")
		}
	}
	if strings.HasSuffix(table, "ss") || strings.HasSuffix(table, "us") {
		return table
	}
	return strings.TrimSuffix(table, "s")
}
