package main

import (
	"fmt"
	"maps"
	"slices"

	"github.com/vivaui/viva/ui/datagrid"
)

// mostSavedRows is how many rows are read again one by one after a save.
const mostSavedRows = 100

// rereadSaved reads only the rows that were saved, which keeps the others in their places,
// and calls then. It reports false when that does not do: rows have come or gone, or a
// condition or an order may have another place for them. It follows
// dataGridSavedRowRefresh.ts.
func (t *tablePage) rereadSaved(result *statementResult, then func()) bool {
	set := &result.grid.set
	rows := set.editedRows()
	if t.query != (tableQuery{}) || len(set.view.values) > 0 || result.loaded || t.info == nil || t.info.Table == nil ||
		len(set.drafts.added) > 0 || len(set.drafts.deleted) > 0 || len(rows) == 0 || len(rows) > mostSavedRows {
		return false
	}
	keys, ok := set.keysOf(rows, t.info.Table.PrimaryKeys)
	if !ok {
		return false
	}
	pane, core, at, table, page := &t.tab.results, t.tab.workspace.core, t.at(), t.info.Table, result.page
	pane.load(func() func() {
		reply, err := core.rowsOf(at, table, tableQuery{}, page, keys)
		return func() {
			if err != nil || !set.takeRows(rows, keys, table.PrimaryKeys, reply.result) {
				pane.readAgain(result, then)
				return
			}
			pane.settle()
			then()
		}
	})
	return true
}

// editedRows are the rows of the result with changes, by their place in it.
func (set *resultSet) editedRows() []int {
	rows := map[int]bool{}
	for cell := range set.drafts.cells {
		rows[cell.Row] = true
	}
	return slices.Sorted(maps.Keys(rows))
}

// keysOf are the keys of rows, unless one was changed, is not in the result, or is that of
// two rows.
func (set *resultSet) keysOf(rows []int, names []string) (keys [][]value, ok bool) {
	seen := map[string]bool{}
	for _, name := range names {
		column := slices.Index(set.result.Columns, name)
		if column < 0 {
			return nil, false
		}
		for _, row := range rows {
			if _, changed := set.drafts.cells[datagrid.Cell{Row: row, Column: column}]; changed {
				return nil, false
			}
		}
	}
	for _, row := range rows {
		key := set.keyOf(row, names)
		if seen[fmt.Sprintf("%q", key)] {
			return nil, false
		}
		seen[fmt.Sprintf("%q", key)] = true
		keys = append(keys, key)
	}
	return keys, len(names) > 0
}

// takeRows puts what was read again in the place of rows. It takes nothing unless each
// key is of one row.
func (set *resultSet) takeRows(rows []int, keys [][]value, names []string, read queryResult) bool {
	if len(read.Rows) != len(rows) || !slices.Equal(read.Columns, set.result.Columns) {
		return false
	}
	found := resultSet{result: read}
	from := make([]int, len(rows))
	for i, key := range keys {
		from[i] = -1
		for row := range read.Rows {
			if slices.Equal(found.keyOf(row, names), key) {
				from[i] = row
			}
		}
		if from[i] < 0 || slices.Contains(from[:i], from[i]) {
			return false
		}
	}
	for i, row := range rows {
		set.result.Rows[row] = read.Rows[from[i]]
		for column := range set.result.Columns {
			delete(set.result.shortened, datagrid.Cell{Row: row, Column: column})
			if read.shortened[datagrid.Cell{Row: from[i], Column: column}] {
				set.result.shortened[datagrid.Cell{Row: row, Column: column}] = true
			}
		}
	}
	set.version++
	return true
}
