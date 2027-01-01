package main

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"github.com/vivaui/viva/ui/datagrid"
)

// queryResult is the part of a DBX QueryResult the page uses.
type queryResult struct {
	Columns      []string        `json:"columns"`
	ColumnTypes  []string        `json:"column_types"`
	Rows         [][]value       `json:"rows"`
	AffectedRows uint64          `json:"affected_rows"`
	ExecutionMS  float64         `json:"execution_time_ms"`
	Truncated    bool            `json:"truncated"`
	Messages     []serverMessage `json:"messages"`
	Body         string          `json:"elasticsearch_raw_body"` // the answer the rows were taken from

	// shortened are the cells that hold only the start of their value.
	shortened map[datagrid.Cell]bool
	// locators are where the server keeps each row of a table without a key.
	locators []value
}

// serverMessage is what the server said while a statement ran.
type serverMessage struct {
	Severity string `json:"severity"`
	Message  string `json:"message"`
	Code     string `json:"code"`
	Detail   string `json:"detail"`
	Hint     string `json:"hint"`
}

type tableColumn struct {
	Name            string `json:"name"`
	DataType        string `json:"data_type"`
	Default         string `json:"column_default"`
	PrimaryKey      bool   `json:"is_primary_key"`
	Extra           string `json:"extra"`
	Comment         string `json:"comment"`
	Precision       int    `json:"numeric_precision"`
	Scale           int    `json:"numeric_scale"`
	CharacterLength int    `json:"character_maximum_length"`
	Nullable        bool   `json:"is_nullable"`
	// EnumValues are the values of an enum column, when the server lists them.
	EnumValues []string `json:"enum_values"`

	fixed bool // it tells something of the row that cannot be changed
}

type tableIndex struct {
	Columns []string `json:"columns"`
	Unique  bool     `json:"is_unique"`
	Primary bool     `json:"is_primary"`
}

// resultSource is the table a query reads, as query.describe returns it.
type resultSource struct {
	Editability struct {
		Editable bool `json:"editable"`
		Analysis *struct {
			SelectStar  bool `json:"selectStar"`
			MultiSource bool `json:"multiSource"`
			Columns     []struct {
				SourceName string `json:"sourceName"`
			} `json:"columns"`
		} `json:"analysis"`
	} `json:"editability"`
	Table   *resultTable `json:"table"`
	Indexes []tableIndex `json:"indexes"`
	// Addressed says that the core can find the rows, whichever columns are in the result.
	Addressed bool `json:"addressed"`
	// Unkeyed is a table without a key of its own. The user can have named one.
	Unkeyed bool `json:"unkeyed"`
	// DeletesOnly is a table of which rows can be deleted, and nothing else changed.
	DeletesOnly bool `json:"deletesOnly"`
}

// resultTable is the table of a result. DBX core takes it back as it gave it to
// write to the table, with more than is read here.
type resultTable struct {
	Database string        `json:"database"`
	Schema   string        `json:"schema"`
	Name     string        `json:"tableName"`
	Columns  []tableColumn `json:"columns"`
	// PrimaryKeys are the columns that tell the rows apart.
	PrimaryKeys []string `json:"primaryKeys"`
	raw         json.RawMessage
}

func (t *resultTable) UnmarshalJSON(data []byte) error {
	type plain resultTable
	t.raw = slices.Clone(data)
	return json.Unmarshal(data, (*plain)(t))
}

// drafts are the changes of a result that are not in the database: cells changed in
// the rows it returned, rows of them to delete, and rows added after them. A saved step is never changed, so
// Undo keeps the ones before it by reference.
type drafts struct {
	cells map[datagrid.Cell]value
	// touched is the cells in the order they were changed, which is the order their
	// statements are in. It may name cells that have no draft any more.
	touched []datagrid.Cell
	added   []addedRow
	// deleted are rows of the result, by their place in it.
	deleted map[int]bool
}

type addedRow struct {
	values  []value
	touched bool
	copyOf  int // the row of the result it was copied from, counted from one
}

// resultSet is a result with its drafts and what is known of the table it came from.
//
// The grid shows its rows in an order of its own when they are sorted or filtered. A
// row of the grid is a row in that order; the drafts are kept by the row's place in
// the result, where added rows follow the last one.
type resultSet struct {
	result queryResult
	view   resultView
	// asText is the text that the bytes of a column are edited as, when they are text.
	asText func(column int, v value) (string, bool)
	// order is the place in the result of each row of the grid; nil is all of them as
	// they came.
	order []int
	// columns is the place in the result of each column of the grid; nil is all of them
	// as they came.
	columns []int
	// table holds, for each result column, its column in the table; nil until the
	// metadata arrives, and for a column that is not one of the table's.
	table    []*tableColumn
	source   *resultTable
	indexes  map[string]indexKind
	editable bool
	fixed    bool // only to delete rows
	full     bool // no rows can be added
	agreed   bool // to delete those of a server that cannot take it back
	// saving holds the drafts still while they are being written.
	saving bool

	drafts     drafts
	undo, redo []drafts
	version    int // counts the changes of the drafts
}

type indexKind uint8

const (
	noIndex indexKind = iota
	plainIndex
	uniqueIndex
	primaryIndex
)

// describe attaches the metadata of the table. Rows can be edited when the table's
// primary key is in the result to find them by.
func (set *resultSet) describe(source resultSource) {
	analysis := source.Editability.Analysis
	set.table = make([]*tableColumn, len(set.result.Columns))
	set.indexes = map[string]indexKind{}
	set.editable, set.source = false, source.Table
	if analysis == nil || analysis.MultiSource || source.Table == nil {
		return
	}
	named := map[string]*tableColumn{}
	keys, found := 0, 0
	for i := range source.Table.Columns {
		column := &source.Table.Columns[i]
		named[strings.ToLower(column.Name)] = column
		if column.PrimaryKey {
			keys++
		}
	}
	for i, name := range set.result.Columns {
		if !analysis.SelectStar {
			if len(analysis.Columns) != len(set.result.Columns) {
				return
			}
			name = analysis.Columns[i].SourceName
		}
		if column := named[strings.ToLower(name)]; column != nil {
			set.table[i] = column
			if column.PrimaryKey {
				found++
			}
		}
	}
	mark := func(name string, kind indexKind) {
		name = strings.ToLower(strings.TrimSpace(name))
		set.indexes[name] = max(set.indexes[name], kind)
	}
	for _, column := range source.Table.Columns {
		if column.PrimaryKey {
			mark(column.Name, primaryIndex)
		}
	}
	if source.Unkeyed {
		for _, name := range source.Table.PrimaryKeys {
			mark(name, primaryIndex) // which the user named
		}
	}
	for _, index := range source.Indexes {
		kind := plainIndex
		if index.Primary {
			kind = primaryIndex
		} else if index.Unique {
			kind = uniqueIndex
		}
		for _, name := range index.Columns {
			mark(name, kind)
		}
	}
	set.fixed = source.DeletesOnly
	set.editable = source.Editability.Editable && (source.Addressed || keys > 0 && found >= keys)
}

// indexOf is the strongest index a result column's table column is in.
func (set *resultSet) indexOf(column int) indexKind {
	if column < len(set.table) && set.table[column] != nil {
		return set.indexes[strings.ToLower(set.table[column].Name)]
	}
	return noIndex
}

func (set *resultSet) rows() int {
	if set.order != nil {
		return len(set.order)
	}
	return len(set.result.Rows) + len(set.drafts.added)
}

// place is where a row of the grid is in the result.
func (set *resultSet) place(row int) int {
	if set.order != nil && row >= 0 && row < len(set.order) {
		return set.order[row]
	}
	return row
}

// column is where a column of the grid is in the result.
func (set *resultSet) column(column int) int {
	if set.columns != nil && column >= 0 && column < len(set.columns) {
		return set.columns[column]
	}
	return column
}

// width is how many columns the grid shows.
func (set *resultSet) width() int {
	if set.columns != nil {
		return len(set.columns)
	}
	return len(set.result.Columns)
}

func (set *resultSet) inResult(cell datagrid.Cell) datagrid.Cell {
	return datagrid.Cell{Row: set.place(cell.Row), Column: set.column(cell.Column)}
}

// added is the added row at a row of the grid, or nil.
func (set *resultSet) added(row int) *addedRow {
	if at := set.place(row) - len(set.result.Rows); at >= 0 && at < len(set.drafts.added) {
		return &set.drafts.added[at]
	}
	return nil
}

// deleted reports whether a row of the grid is one to delete.
func (set *resultSet) deleted(row int) bool { return set.drafts.deleted[set.place(row)] }

func (set *resultSet) original(cell datagrid.Cell) value {
	if cell = set.inResult(cell); cell.Row < len(set.result.Rows) {
		if row := set.result.Rows[cell.Row]; cell.Column < len(row) {
			return row[cell.Column]
		}
	}
	return value{}
}

// at is the value a cell shows: its draft, or what the database returned.
func (set *resultSet) at(cell datagrid.Cell) value { return set.valueAt(set.inResult(cell)) }

// valueAt is the value at a place in the result, which may be in an added row.
func (set *resultSet) valueAt(place datagrid.Cell) value {
	if added := place.Row - len(set.result.Rows); added >= 0 {
		if added < len(set.drafts.added) && place.Column < len(set.drafts.added[added].values) {
			return set.drafts.added[added].values[place.Column]
		}
		return value{}
	}
	if draft, ok := set.drafts.cells[place]; ok {
		return draft
	}
	if row := set.result.Rows[place.Row]; place.Column < len(row) {
		return row[place.Column]
	}
	return value{}
}

func (set *resultSet) dirty(cell datagrid.Cell) bool {
	_, ok := set.drafts.cells[set.inResult(cell)]
	return ok
}

func (set *resultSet) canEdit(cell datagrid.Cell) bool {
	return set.takesInput(set.column(cell.Column)) && !set.deleted(cell.Row) && !set.shortened(cell) && !set.names(cell)
}

// takesInput reports whether the cells of a column of the result can be changed.
func (set *resultSet) takesInput(column int) bool {
	return set.editable && !set.fixed && !set.saving && column < len(set.table) && set.table[column] != nil && !set.table[column].generated()
}

func (set *resultSet) typeName(column int) string {
	if described := set.described(column); described != nil {
		return described.DataType
	}
	return ""
}

// described is what the table says about a column of the result, or nil.
func (set *resultSet) described(column int) *tableColumn {
	if column >= 0 && column < len(set.table) {
		return set.table[column]
	}
	return nil
}

// editText is what the editor of a cell begins with. A NULL is edited as nothing.
func (set *resultSet) editText(cell datagrid.Cell) string {
	if text, ok := set.bytesText(cell); ok {
		return text
	}
	return set.at(cell).text
}

func (set *resultSet) bytesText(cell datagrid.Cell) (string, bool) {
	if set.asText == nil {
		return "", false
	}
	return set.asText(set.column(cell.Column), set.at(cell))
}

// change runs edit on a copy of the drafts and keeps it, as one step of Undo, when
// it changed them.
func (set *resultSet) change(edit func() bool) {
	before := set.drafts
	set.drafts = drafts{cells: maps.Clone(before.cells), touched: slices.Clone(before.touched), added: slices.Clone(before.added), deleted: maps.Clone(before.deleted)}
	if set.drafts.cells == nil {
		set.drafts.cells = map[datagrid.Cell]value{}
	}
	if set.drafts.deleted == nil {
		set.drafts.deleted = map[int]bool{}
	}
	if !edit() {
		set.drafts = before
		return
	}
	set.undo, set.redo = append(set.undo, before), nil
	set.arrange()
}

// put drafts a value, inside change, and reports whether it changed the cell. The
// database's own value drops the draft.
func (set *resultSet) put(cell datagrid.Cell, next value) bool {
	if !set.canEdit(cell) || cell.Row >= set.rows() || next == set.at(cell) {
		return false
	}
	if added := set.added(cell.Row); added != nil {
		added.values = slices.Clone(added.values)
		added.values[set.column(cell.Column)], added.touched = next, true
		return true
	}
	place := set.inResult(cell)
	if next == set.original(cell) {
		delete(set.drafts.cells, place)
		return true
	}
	if _, ok := set.drafts.cells[place]; !ok {
		set.drafts.touched = append(slices.DeleteFunc(set.drafts.touched, func(cell datagrid.Cell) bool { return cell == place }), place)
	}
	set.drafts.cells[place] = next
	return true
}

// read is input as a value of a cell's column.
func (set *resultSet) read(cell datagrid.Cell, input string, mode inputMode) value {
	var original value
	if added := set.added(cell.Row); added != nil {
		original = added.values[set.column(cell.Column)]
	} else if cell.Row >= 0 { // before the first is a row about to be added
		original = set.original(cell)
	}
	return coerce(input, original, set.typeName(set.column(cell.Column)), mode)
}

func (set *resultSet) fill(area datagrid.Area, next func(datagrid.Cell) value) {
	set.change(func() bool {
		changed := false
		area.Each(func(cell datagrid.Cell) bool {
			changed = set.put(cell, next(cell)) || changed
			return true
		})
		return changed
	})
}

// commit applies the text of the cell editor. Text that was not changed leaves the
// value alone, so closing an editor never turns a number into text.
func (set *resultSet) commit(area datagrid.Area, input string) {
	if area.Cells() > 1 {
		set.fill(area, func(cell datagrid.Cell) value { return set.read(cell, input, bulkInput) })
	} else if input != set.editText(area[0].From) {
		set.fill(area, func(cell datagrid.Cell) value {
			if _, ok := set.bytesText(cell); ok {
				return hexValue([]byte(input))
			}
			return set.read(cell, input, typedInput)
		})
	}
}

func (set *resultSet) clear(area datagrid.Area) {
	set.fill(area, func(datagrid.Cell) value { return value{} })
}

// field is one value of a paste. A copy made in the grid pastes its NULLs back as
// NULL, which text alone cannot say.
type field struct {
	text string
	null bool
}

func (set *resultSet) readField(cell datagrid.Cell, input field) value {
	if input.null {
		return value{}
	}
	return set.read(cell, input.text, pastedInput)
}

func fieldsOf(text string) [][]field {
	rows := datagrid.ParseTSV(text)
	fields := make([][]field, len(rows))
	for i, row := range rows {
		for _, text := range row {
			fields[i] = append(fields[i], field{text: text})
		}
	}
	return fields
}

func copiedFields(rows [][]value) [][]field {
	fields := make([][]field, len(rows))
	for i, row := range rows {
		for _, v := range row {
			fields[i] = append(fields[i], field{v.text, v.kind == nullValue})
		}
	}
	return fields
}

// paste applies rows at the top left of the selection. One value fills the whole
// selection. Rows past the last one are added when every column from there on takes
// input, and columns past the last one are dropped. It returns how many rows were
// dropped because none could be added, as when whole columns are selected.
func (set *resultSet) paste(area datagrid.Area, rows [][]field, wholeColumns bool) (dropped int) {
	if len(rows) == 1 && len(rows[0]) == 1 {
		set.fill(area, func(cell datagrid.Cell) value { return set.readField(cell, rows[0][0]) })
		return 0
	}
	from := area[0].From
	columns, below := set.width(), set.rows()-from.Row
	grows := !wholeColumns && set.added(from.Row) == nil && !set.deleted(from.Row)
	for column := from.Column; column < columns; column++ {
		grows = grows && set.takesInput(set.column(column))
	}
	if !grows && len(rows) > below {
		rows, dropped = rows[:below], len(rows)-below
	}
	set.change(func() bool {
		changed := false
		for i, fields := range rows {
			fields = fields[:min(len(fields), columns-from.Column)]
			if i >= below {
				values := make([]value, len(set.result.Columns))
				for j, input := range fields {
					cell := datagrid.Cell{Row: -1, Column: from.Column + j}
					values[set.column(cell.Column)] = set.readField(cell, input)
				}
				set.drafts.added = append(set.drafts.added, addedRow{values: values, touched: true})
				changed = true
				continue
			}
			for j, input := range fields {
				cell := datagrid.Cell{Row: from.Row + i, Column: from.Column + j}
				changed = set.put(cell, set.readField(cell, input)) || changed
			}
		}
		return changed
	})
	return dropped
}

// grows reports whether rows can be added.
func (set *resultSet) grows() bool { return set.editable && !set.fixed && !set.full }

// addRow adds an empty row after the last and returns its place in the grid.
func (set *resultSet) addRow() int {
	if set.view.status == editedRows || set.view.status == deletedRows {
		set.view.status = allRows // or the row would not be seen
	}
	set.change(func() bool {
		set.drafts.added = append(set.drafts.added, addedRow{values: make([]value, len(set.result.Columns))})
		return true
	})
	return set.rows() - 1
}

// revert takes back the change of one cell, and an added row nothing was put in.
func (set *resultSet) revert(cell datagrid.Cell) {
	added := set.added(cell.Row)
	if set.saving || added == nil && !set.dirty(cell) {
		return
	}
	set.change(func() bool {
		if added == nil {
			delete(set.drafts.cells, set.inResult(cell))
			return true
		}
		if !added.touched {
			at := set.place(cell.Row) - len(set.result.Rows)
			set.drafts.added = slices.Delete(set.drafts.added, at, at+1)
			return true
		}
		return set.put(cell, value{})
	})
}

// deletable are the rows of the grid, among rows, that can be deleted.
func (set *resultSet) deletable(rows []int) []int {
	if !set.editable || set.saving {
		return nil
	}
	return slices.DeleteFunc(slices.Clone(rows), func(row int) bool { return row >= set.rows() || set.deleted(row) })
}

// deleteRows marks rows of the result as rows to delete, which drops the changes of
// their cells, and takes away added ones.
func (set *resultSet) deleteRows(rows []int) {
	set.change(func() bool {
		gone := map[int]bool{}
		for _, row := range rows {
			if place := set.place(row); place >= len(set.result.Rows) {
				gone[place-len(set.result.Rows)] = true
			} else {
				set.drafts.deleted[place] = true
			}
		}
		maps.DeleteFunc(set.drafts.cells, func(cell datagrid.Cell, _ value) bool { return set.drafts.deleted[cell.Row] })
		var kept []addedRow
		for i, added := range set.drafts.added {
			if !gone[i] {
				kept = append(kept, added)
			}
		}
		set.drafts.added = kept
		return len(rows) > 0
	})
}

// restoreRows keeps rows that were to be deleted.
func (set *resultSet) restoreRows(rows []int) {
	set.change(func() bool {
		restored := false
		for _, row := range rows {
			if place := set.place(row); set.drafts.deleted[place] {
				delete(set.drafts.deleted, place)
				restored = true
			}
		}
		return restored
	})
}

// discard drops every draft and the steps of Undo.
func (set *resultSet) discard() {
	set.drafts, set.undo, set.redo = drafts{}, nil, nil
	set.arrange()
}

func (set *resultSet) undoChange() {
	if last := len(set.undo) - 1; last >= 0 && !set.saving {
		set.redo = append(set.redo, set.drafts)
		set.drafts, set.undo = set.undo[last], set.undo[:last]
		set.arrange()
	}
}

func (set *resultSet) redoChange() {
	if last := len(set.redo) - 1; last >= 0 && !set.saving {
		set.undo = append(set.undo, set.drafts)
		set.drafts, set.redo = set.redo[last], set.redo[:last]
		set.arrange()
	}
}

// pending is how many rows have changes to save. An added row counts once something
// was put in it.
func (set *resultSet) pending() int {
	rows := map[int]bool{}
	for cell := range set.drafts.cells {
		rows[cell.Row] = true
	}
	count := len(rows) + len(set.drafts.deleted)
	for _, added := range set.drafts.added {
		if added.touched {
			count++
		}
	}
	return count
}

// block is the names and the values of the selected cells, for a copy, and false when
// they are not the same columns in every row.
func (set *resultSet) block(area datagrid.Area) ([]string, [][]value, bool) {
	rows, columns, ok := area.Block()
	if !ok {
		return nil, nil, false
	}
	names := make([]string, len(columns))
	for i, column := range columns {
		names[i] = set.result.Columns[set.column(column)]
	}
	block := make([][]value, 0, len(rows))
	for _, row := range rows {
		values := make([]value, 0, len(columns))
		for _, column := range columns {
			values = append(values, set.at(datagrid.Cell{Row: row, Column: column}))
		}
		block = append(block, values)
	}
	return names, block, true
}

// tableChanges are the drafts as grid.save takes them.
type tableChanges struct {
	Table   json.RawMessage `json:"tableMeta"`
	Columns []string        `json:"columns"`
	// SourceColumns names, for each column of the result, its column in the table.
	SourceColumns []*string    `json:"sourceColumns"`
	Rows          [][]value    `json:"rows"`
	Dirty         []changedRow `json:"dirtyRows"`
	Deleted       []int        `json:"deletedRows"`
	New           [][]value    `json:"newRows"`
}

// changedRow is written as [row, [[column, value], ...]].
type changedRow struct {
	row   int
	cells [][2]any
}

func (r changedRow) MarshalJSON() ([]byte, error) { return json.Marshal([2]any{r.row, r.cells}) }

// changes are the drafts to save. An added row nothing was put in is not one.
func (set *resultSet) changes() tableChanges {
	changes := tableChanges{
		Table: set.source.raw, Columns: set.result.Columns, Rows: set.result.Rows,
		SourceColumns: make([]*string, len(set.table)),
		Dirty:         []changedRow{}, New: [][]value{},
		Deleted: append([]int{}, slices.Sorted(maps.Keys(set.drafts.deleted))...),
	}
	for i, column := range set.table {
		if column != nil {
			changes.SourceColumns[i] = &column.Name
		}
	}
	places := map[int]int{} // of the rows in changes.Dirty
	for _, cell := range set.drafts.touched {
		draft, ok := set.drafts.cells[cell]
		if !ok {
			continue
		}
		at, ok := places[cell.Row]
		if !ok {
			at = len(changes.Dirty)
			places[cell.Row] = at
			changes.Dirty = append(changes.Dirty, changedRow{row: cell.Row})
		}
		changes.Dirty[at].cells = append(changes.Dirty[at].cells, [2]any{cell.Column, draft})
	}
	for _, added := range set.drafts.added {
		if added.touched {
			changes.New = append(changes.New, added.values)
		}
	}
	if len(set.result.locators) > 0 {
		name := "__DBX_ROWID" // the core's name of the column
		if keys := set.source.PrimaryKeys; len(keys) == 1 && strings.HasPrefix(keys[0], "__DBX_") {
			name = keys[0] // as a node of Neo4j has
		}
		changes.locate(name, set.result.locators)
	}
	return changes
}
