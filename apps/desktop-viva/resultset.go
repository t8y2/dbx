package main

import (
	"maps"
	"slices"
	"strings"

	"github.com/vivaui/viva/ui/datagrid"
)

// queryResult is the part of a DBX QueryResult the page uses.
type queryResult struct {
	Columns      []string  `json:"columns"`
	ColumnTypes  []string  `json:"column_types"`
	Rows         [][]value `json:"rows"`
	AffectedRows uint64    `json:"affected_rows"`
	ExecutionMS  float64   `json:"execution_time_ms"`
	Truncated    bool      `json:"truncated"`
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
}

type tableIndex struct {
	Columns []string `json:"columns"`
	Unique  bool     `json:"is_unique"`
	Primary bool     `json:"is_primary"`
}

// resultSource is the table a query reads, as dbx_viva_describe returns it.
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
	Columns []tableColumn `json:"columns"`
	Indexes []tableIndex  `json:"indexes"`
}

// drafts are the changes of a result that are not in the database: cells changed in
// the rows it returned, and rows added after them. A saved step is never changed, so
// Undo keeps the ones before it by reference.
type drafts struct {
	cells map[datagrid.Cell]value
	added []addedRow
}

type addedRow struct {
	values  []value
	touched bool
}

// resultSet is a result with its drafts and what is known of the table it came from.
type resultSet struct {
	result queryResult
	// table holds, for each result column, its column in the table; nil until the
	// metadata arrives, and for a column that is not one of the table's.
	table    []*tableColumn
	indexes  map[string]indexKind
	editable bool

	drafts     drafts
	undo, redo []drafts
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
	set.editable = false
	if analysis == nil || analysis.MultiSource {
		return
	}
	named := map[string]*tableColumn{}
	keys, found := 0, 0
	for i := range source.Columns {
		column := &source.Columns[i]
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
	for _, column := range source.Columns {
		if column.PrimaryKey {
			mark(column.Name, primaryIndex)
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
	set.editable = source.Editability.Editable && keys > 0 && found >= keys
}

// indexOf is the strongest index a result column's table column is in.
func (set *resultSet) indexOf(column int) indexKind {
	if column < len(set.table) && set.table[column] != nil {
		return set.indexes[strings.ToLower(set.table[column].Name)]
	}
	return noIndex
}

func (set *resultSet) rows() int { return len(set.result.Rows) + len(set.drafts.added) }

// added is the added row at a row of the grid, or nil.
func (set *resultSet) added(row int) *addedRow {
	if row -= len(set.result.Rows); row >= 0 && row < len(set.drafts.added) {
		return &set.drafts.added[row]
	}
	return nil
}

func (set *resultSet) original(cell datagrid.Cell) value {
	if cell.Row < len(set.result.Rows) {
		if row := set.result.Rows[cell.Row]; cell.Column < len(row) {
			return row[cell.Column]
		}
	}
	return value{}
}

// at is the value a cell shows: its draft, or what the database returned.
func (set *resultSet) at(cell datagrid.Cell) value {
	if added := set.added(cell.Row); added != nil {
		return added.values[cell.Column]
	}
	if draft, ok := set.drafts.cells[cell]; ok {
		return draft
	}
	return set.original(cell)
}

func (set *resultSet) dirty(cell datagrid.Cell) bool {
	_, ok := set.drafts.cells[cell]
	return ok
}

func (set *resultSet) canEdit(cell datagrid.Cell) bool {
	return set.editable && cell.Column < len(set.table) && set.table[cell.Column] != nil && !set.table[cell.Column].generated()
}

func (set *resultSet) typeName(column int) string {
	if column < len(set.table) && set.table[column] != nil {
		return set.table[column].DataType
	}
	return ""
}

// editText is what the editor of a cell begins with. A NULL is edited as nothing.
func (set *resultSet) editText(cell datagrid.Cell) string { return set.at(cell).text }

// change runs edit on a copy of the drafts and keeps it, as one step of Undo, when
// it changed them.
func (set *resultSet) change(edit func() bool) {
	before := set.drafts
	set.drafts = drafts{cells: maps.Clone(before.cells), added: slices.Clone(before.added)}
	if set.drafts.cells == nil {
		set.drafts.cells = map[datagrid.Cell]value{}
	}
	if !edit() {
		set.drafts = before
		return
	}
	set.undo, set.redo = append(set.undo, before), nil
}

// put drafts a value, inside change, and reports whether it changed the cell. The
// database's own value drops the draft.
func (set *resultSet) put(cell datagrid.Cell, next value) bool {
	if !set.canEdit(cell) || cell.Row >= set.rows() || next == set.at(cell) {
		return false
	}
	if added := set.added(cell.Row); added != nil {
		added.values = slices.Clone(added.values)
		added.values[cell.Column], added.touched = next, true
		return true
	}
	if next == set.original(cell) {
		delete(set.drafts.cells, cell)
	} else {
		set.drafts.cells[cell] = next
	}
	return true
}

// read is input as a value of a cell's column.
func (set *resultSet) read(cell datagrid.Cell, input string, mode inputMode) value {
	original := set.original(cell)
	if added := set.added(cell.Row); added != nil {
		original = added.values[cell.Column]
	}
	return coerce(input, original, set.typeName(cell.Column), mode)
}

func (set *resultSet) fill(area datagrid.Range, next func(datagrid.Cell) value) {
	set.change(func() bool {
		changed := false
		for row := area.From.Row; row <= area.To.Row; row++ {
			for column := area.From.Column; column <= area.To.Column; column++ {
				cell := datagrid.Cell{Row: row, Column: column}
				changed = set.put(cell, next(cell)) || changed
			}
		}
		return changed
	})
}

// commit applies the text of the cell editor. Text that was not changed leaves the
// value alone, so closing an editor never turns a number into text.
func (set *resultSet) commit(area datagrid.Range, input string) {
	if area.Cells() > 1 {
		set.fill(area, func(cell datagrid.Cell) value { return set.read(cell, input, bulkInput) })
	} else if input != set.editText(area.From) {
		set.fill(area, func(cell datagrid.Cell) value { return set.read(cell, input, typedInput) })
	}
}

func (set *resultSet) clear(area datagrid.Range) {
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
// input, and columns past the last one are dropped.
func (set *resultSet) paste(area datagrid.Range, rows [][]field) {
	if len(rows) == 1 && len(rows[0]) == 1 {
		set.fill(area, func(cell datagrid.Cell) value { return set.readField(cell, rows[0][0]) })
		return
	}
	columns := len(set.result.Columns)
	grows := set.added(area.From.Row) == nil
	for column := area.From.Column; column < columns; column++ {
		grows = grows && set.canEdit(datagrid.Cell{Row: area.From.Row, Column: column})
	}
	set.change(func() bool {
		changed := false
		for i, fields := range rows {
			row := area.From.Row + i
			if row >= set.rows() {
				if !grows {
					break
				}
				set.drafts.added = append(set.drafts.added, addedRow{values: make([]value, columns), touched: true})
				changed = true
			}
			for j, input := range fields[:min(len(fields), columns-area.From.Column)] {
				cell := datagrid.Cell{Row: row, Column: area.From.Column + j}
				changed = set.put(cell, set.readField(cell, input)) || changed
			}
		}
		return changed
	})
}

// addRow adds an empty row after the last and returns its place in the grid.
func (set *resultSet) addRow() int {
	set.change(func() bool {
		set.drafts.added = append(set.drafts.added, addedRow{values: make([]value, len(set.result.Columns))})
		return true
	})
	return set.rows() - 1
}

// revert takes back the change of one cell, and an added row nothing was put in.
func (set *resultSet) revert(cell datagrid.Cell) {
	added := set.added(cell.Row)
	if added == nil && !set.dirty(cell) {
		return
	}
	set.change(func() bool {
		if added == nil {
			delete(set.drafts.cells, cell)
			return true
		}
		if !added.touched {
			at := cell.Row - len(set.result.Rows)
			set.drafts.added = slices.Delete(set.drafts.added, at, at+1)
			return true
		}
		return set.put(cell, value{})
	})
}

func (set *resultSet) undoChange() {
	if last := len(set.undo) - 1; last >= 0 {
		set.redo = append(set.redo, set.drafts)
		set.drafts, set.undo = set.undo[last], set.undo[:last]
	}
}

func (set *resultSet) redoChange() {
	if last := len(set.redo) - 1; last >= 0 {
		set.undo = append(set.undo, set.drafts)
		set.drafts, set.redo = set.redo[last], set.redo[:last]
	}
}

// pending is how many rows have changes to save. An added row counts once something
// was put in it.
func (set *resultSet) pending() int {
	rows := map[int]bool{}
	for cell := range set.drafts.cells {
		rows[cell.Row] = true
	}
	count := len(rows)
	for _, added := range set.drafts.added {
		if added.touched {
			count++
		}
	}
	return count
}

// block is the names and the values of a range, for a copy.
func (set *resultSet) block(area datagrid.Range) ([]string, [][]value) {
	names := set.result.Columns[area.From.Column : area.To.Column+1]
	rows := make([][]value, 0, area.Rows())
	for row := area.From.Row; row <= area.To.Row; row++ {
		values := make([]value, 0, area.Columns())
		for column := area.From.Column; column <= area.To.Column; column++ {
			values = append(values, set.at(datagrid.Cell{Row: row, Column: column}))
		}
		rows = append(rows, values)
	}
	return names, rows
}
