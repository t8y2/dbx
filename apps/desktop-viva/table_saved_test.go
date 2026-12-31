package main

import (
	"testing"

	"github.com/vivaui/viva/ui/datagrid"
)

func TestSavedRowsTakeTheirPlacesAgain(t *testing.T) {
	number := func(text string) value { return value{kind: numberValue, text: text} }
	word := func(text string) value { return value{kind: textValue, text: text} }
	set := resultSet{result: queryResult{Columns: []string{"id", "note"}, Rows: [][]value{{number("1"), word("a")}, {number("2"), word("b")}, {number("3"), word("c")}}}}
	set.result.shortened = map[datagrid.Cell]bool{{Row: 2, Column: 1}: true}
	set.drafts.cells = map[datagrid.Cell]value{{Row: 0, Column: 1}: word("x"), {Row: 2, Column: 1}: word("z")}
	rows := set.editedRows()
	keys, ok := set.keysOf(rows, []string{"id"})
	if !ok || len(rows) != 2 || keys[1][0] != number("3") {
		t.Fatalf("rows %v have the keys %v", rows, keys)
	}
	read := queryResult{Columns: []string{"id", "note"}, Rows: [][]value{{number("3"), word("Z")}, {number("1"), word("X")}}}
	read.shortened = map[datagrid.Cell]bool{{Row: 1, Column: 1}: true}
	if !set.takeRows(rows, keys, []string{"id"}, read) {
		t.Fatal("the rows were not taken")
	}
	if set.result.Rows[0][1] != word("X") || set.result.Rows[1][1] != word("b") || set.result.Rows[2][1] != word("Z") {
		t.Errorf("the rows are %v", set.result.Rows)
	}
	if !set.result.shortened[datagrid.Cell{Row: 0, Column: 1}] || set.result.shortened[datagrid.Cell{Row: 2, Column: 1}] {
		t.Errorf("shortened are %v", set.result.shortened)
	}
	read.Rows[0][0] = number("4")
	if set.takeRows(rows, keys, []string{"id"}, read) {
		t.Error("a row that is not there any more was taken for another")
	}
	set.drafts.cells[datagrid.Cell{Row: 0, Column: 0}] = number("9")
	if _, ok := set.keysOf(rows, []string{"id"}); ok {
		t.Error("a key that was changed does not find its row")
	}
	if _, ok := set.keysOf(rows, nil); ok {
		t.Error("rows without a key were given one")
	}
}
