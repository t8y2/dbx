package main

import (
	"cmp"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// objectRow is a row of the object browser. What it shows and how rows are found, sorted
// and nested follows objectBrowserRows.ts.
type objectRow struct {
	browserObject
	id         string
	label      string // the name with the signature of a routine
	rank       int    // its place in the order of the names, which the core knows
	parent     *objectRow
	partitions int
	depth      int
}

// objectColumn is a column of the object browser and of the database browser, by the name
// the web client stores it under.
type objectColumn string

const (
	objectNameColumn objectColumn = "name"
	objectTypeColumn objectColumn = "type"
	rowsColumn       objectColumn = "estimatedRows"
	sizeColumn       objectColumn = "totalBytes"
	createdColumn    objectColumn = "created_at"
	updatedColumn    objectColumn = "updated_at"
	charsetColumn    objectColumn = "characterSet"
	collationColumn  objectColumn = "collation"
	commentColumn    objectColumn = "comment"
)

var objectKindNames = map[objectKind]string{
	tableKind: "Table", viewKind: "View", materializedViewKind: "Materialized View", procedureKind: "Procedure",
	functionKind: "Function", triggerKind: "Trigger", eventKind: "Events", sequenceKind: "Sequence",
	packageKind: "Package", packageBodyKind: "Package Body", typeObjectKind: "Type", collectionKind: "Collection",
}

// browserKinds are the kinds the browser can be narrowed to, in the order it offers them.
var browserKinds = []objectKind{
	tableKind, collectionKind, viewKind, materializedViewKind, procedureKind, functionKind, triggerKind, eventKind, sequenceKind, packageKind,
	typeObjectKind,
}

func (r *objectRow) is(kind objectKind) bool {
	if r.isMongoView() {
		return kind == "" || kind == viewKind
	}
	return kind == "" || r.Kind == kind || kind == packageKind && r.Kind == packageBodyKind || kind == typeObjectKind && r.Kind == "TYPE_BODY"
}

var partitionName = regexp.MustCompile(`^(.+)_p\d{4,}$`)

// objectRows makes rows of what the core lists, in the order of their names, and finds
// the tables that partitions belong to.
func objectRows(objects []browserObject, schema string) []*objectRow {
	rows := make([]*objectRow, len(objects))
	tables := map[string]*objectRow{}
	key := func(schema, name string) string { return strings.ToLower(schema + "\x00" + name) }
	seen := map[string]int{}
	for i, object := range objects {
		row := &objectRow{browserObject: object, label: object.Name, rank: i}
		row.Schema = cmp.Or(row.Schema, schema)
		if object.Kind == functionKind || object.Kind == procedureKind {
			row.label += "(" + object.Signature + ")"
		}
		row.id = fmt.Sprintf("%s:%s:%s", row.Schema, row.label, row.Kind)
		if seen[row.id]++; seen[row.id] > 1 {
			row.id += ":" + strconv.Itoa(seen[row.id])
		}
		if object.Kind == tableKind {
			tables[key(row.Schema, row.Name)] = row
		}
		rows[i] = row
	}
	for _, row := range rows {
		if row.Kind != tableKind {
			continue
		}
		name := row.ParentName
		if match := partitionName.FindStringSubmatch(row.Name); name == "" && match != nil {
			name = match[1]
		}
		if parent := tables[key(cmp.Or(row.ParentSchema, row.Schema), name)]; name != "" && parent != nil && parent != row {
			row.parent = parent
			parent.partitions++
		}
	}
	return rows
}

// addStatistics gives the tables their sizes. A name that only differs in case is taken
// for the same when no other does.
func addStatistics(rows []*objectRow, statistics []objectStatistics, schema string) {
	exact, folded := map[string]*objectStatistics{}, map[string]*objectStatistics{}
	for i := range statistics {
		s := &statistics[i]
		key := cmp.Or(s.Schema, schema) + "\x00" + s.Name
		exact[key] = s
		if _, twice := folded[strings.ToLower(key)]; twice {
			s = nil
		}
		folded[strings.ToLower(key)] = s
	}
	for _, row := range rows {
		if row.Kind != tableKind && row.Kind != collectionKind {
			continue
		}
		key := row.Schema + "\x00" + row.Name
		if s := cmp.Or(exact[key], folded[strings.ToLower(key)]); s != nil {
			row.rows, row.bytes = s.Rows, s.Bytes
			row.CreatedAt, row.UpdatedAt = cmp.Or(s.CreatedAt, row.CreatedAt), cmp.Or(s.UpdatedAt, row.UpdatedAt)
		}
	}
}

// objectMatcher tells whether a row has what is searched for in its name or comment. A
// name is also found without its underscores, and /pattern/ is a regular expression.
func objectMatcher(query string) func(*objectRow) bool {
	query = strings.TrimSpace(query)
	if query == "" {
		return func(*objectRow) bool { return true }
	}
	if end := strings.LastIndexByte(query, '/'); query[0] == '/' && end > 0 && strings.Trim(query[end+1:], "dgimsuvy") == "" {
		if pattern, err := regexp.Compile("(?i)" + query[1:end]); err == nil {
			return func(row *objectRow) bool { return pattern.MatchString(row.label) || pattern.MatchString(row.Comment) }
		}
	}
	query = strings.ToLower(query)
	return func(row *objectRow) bool {
		name := strings.ToLower(row.label)
		return strings.Contains(name, query) || strings.Contains(strings.ReplaceAll(name, "_", ""), query) ||
			strings.Contains(strings.ToLower(row.Comment), query)
	}
}

// objectView is what the browser narrows its rows to and how it orders them.
type objectView struct {
	kind       objectKind // "" is all
	query      string
	sort       objectColumn
	descending bool
	expanded   map[string]bool
}

// arrange returns the rows to show, each table before its partitions, which show when it
// is expanded. A search also shows the tables around what it finds.
func (v *objectView) arrange(rows []*objectRow) []*objectRow {
	matches := objectMatcher(v.query)
	searching := strings.TrimSpace(v.query) != ""
	partitions := map[*objectRow][]*objectRow{}
	found, around := map[*objectRow]bool{}, map[*objectRow]bool{}
	var roots []*objectRow
	for _, row := range rows {
		if !row.is(v.kind) {
			continue
		}
		if row.parent != nil {
			partitions[row.parent] = append(partitions[row.parent], row)
		} else {
			roots = append(roots, row)
		}
		if searching && matches(row) {
			found[row] = true
			for parent := row.parent; parent != nil && !around[parent]; parent = parent.parent {
				around[parent] = true
			}
		}
	}
	var shown []*objectRow
	var add func(siblings []*objectRow, depth int, all bool)
	add = func(siblings []*objectRow, depth int, all bool) {
		slices.SortStableFunc(siblings, v.compare)
		for _, row := range siblings {
			if !all && !found[row] && !around[row] {
				continue
			}
			row.depth = depth
			shown = append(shown, row)
			if searching || v.expanded[row.id] {
				add(partitions[row], depth+1, !searching || found[row])
			}
		}
	}
	add(roots, 0, !searching)
	return shown
}

// startsDescending reports whether the first click on a column's heading shows the largest
// or the latest first.
func (c objectColumn) startsDescending() bool {
	return c == rowsColumn || c == sizeColumn || c == createdColumn || c == updatedColumn
}

func (v *objectView) compare(a, b *objectRow) int {
	order := 0
	number := func(x, y *int64) int {
		if x == nil || y == nil {
			return v.missing(x == nil, y == nil)
		}
		return cmp.Compare(*x, *y)
	}
	text := func(x, y string) int {
		if x == "" || y == "" {
			return v.missing(x == "", y == "")
		}
		return compareNatural(x, y)
	}
	switch v.sort {
	case objectTypeColumn:
		order = strings.Compare(string(a.Kind), string(b.Kind))
		if a.Kind == collectionKind {
			order = strings.Compare(a.TableType, b.TableType)
		}
	case rowsColumn:
		order = number(a.rows, b.rows)
	case sizeColumn:
		order = number(a.bytes, b.bytes)
	case createdColumn:
		order = text(a.CreatedAt, b.CreatedAt)
	case updatedColumn:
		order = text(a.UpdatedAt, b.UpdatedAt)
	case commentColumn:
		order = text(a.Comment, b.Comment)
	default:
		order = a.rank - b.rank
	}
	if v.descending {
		order = -order
	}
	return cmp.Or(order, a.rank-b.rank)
}

// missing orders values that are not there after those that are, in both directions.
func (v *objectView) missing(a, b bool) int {
	order := 0
	switch {
	case a && !b:
		order = 1
	case b && !a:
		order = -1
	}
	if v.descending {
		return -order
	}
	return order
}

var (
	fraction = regexp.MustCompile(`\.\d+($|[+-]\d{2}(:?\d{2})?$)`)
	zone     = regexp.MustCompile(`(Z|[+-]\d{2}(:?\d{2})?)$`)
)

func formatSize(bytes *int64) string {
	if bytes == nil {
		return ""
	}
	units := []string{"B", "KB", "MB", "GB", "TB", "PB"}
	size, unit := float64(max(*bytes, 0)), 0
	for ; size >= 1024 && unit < len(units)-1; unit++ {
		size /= 1024
	}
	decimals := 2
	if unit == 0 || size >= 100 {
		decimals = 0
	} else if size >= 10 {
		decimals = 1
	}
	return strconv.FormatFloat(size, 'f', decimals, 64) + " " + tr(units[unit])
}

// text is what the row shows in a column.
func (r *objectRow) text(column objectColumn) string {
	switch column {
	case objectNameColumn:
		return r.label
	case objectTypeColumn:
		switch {
		case r.isMongoView():
			return tr(objectKindNames[viewKind])
		case r.Kind == collectionKind && r.TableType == "TIMESERIES":
			return tr("Time Series")
		}
		return tr(objectKindNames[r.Kind])
	case rowsColumn:
		return formatCount(r.rows)
	case sizeColumn:
		return formatSize(r.bytes)
	case createdColumn:
		return shortTime(r.CreatedAt)
	case updatedColumn:
		return shortTime(r.UpdatedAt)
	}
	return r.Comment
}

// formula finds text that a spreadsheet would calculate.
var formula = regexp.MustCompile(`^ *[=+\-@\t\r]`)

// exactNumber finds an exact number, which is safe although it starts like a formula.
var exactNumber = regexp.MustCompile(`^ *-\d{1,15}(\.\d+)?$`)

// spreadsheetText writes rows with a line of headings as spreadsheets paste them.
func spreadsheetText(headings []string, count int, cell func(row, column int) string) string {
	quote := func(text string) string {
		if formula.MatchString(text) && !exactNumber.MatchString(text) {
			text = "'" + text
		}
		if strings.ContainsAny(text, "\t\r\n\"") {
			return `"` + strings.ReplaceAll(text, `"`, `""`) + `"`
		}
		return text
	}
	fields := make([]string, len(headings))
	for i, heading := range headings {
		fields[i] = quote(heading)
	}
	lines := []string{strings.Join(fields, "\t")}
	for row := range count {
		for column := range fields {
			fields[column] = quote(cell(row, column))
		}
		lines = append(lines, strings.Join(fields, "\t"))
	}
	return strings.Join(lines, "\n")
}

// shortTime is a time of the server to the second, without its zone.
func shortTime(text string) string {
	text = strings.Replace(strings.TrimSpace(text), "T", " ", 1)
	return zone.ReplaceAllString(fraction.ReplaceAllString(text, "$1"), "")
}
