package main

import (
	"slices"
	"testing"
)

func TestNewRowsGoBesideTheRowTheyWereInsertedAt(t *testing.T) {
	set := &resultSet{editable: true, result: queryResult{Columns: []string{"id"}, Rows: [][]value{{number("1")}, {number("2")}, {number("3")}}}}
	set.table = []*tableColumn{{Name: "id", DataType: "int4"}}
	// What the grid shows: the numbers of the rows, and new ones by a letter.
	shown := func() (rows []string) {
		for row := range set.rows() {
			if added := set.added(row); added != nil {
				rows = append(rows, added.values[0].text)
			} else {
				rows = append(rows, set.result.Rows[set.place(row)][0].text)
			}
		}
		return rows
	}
	insert := func(beside int, where rowPlace, name string) {
		row := set.insertRows(1, beside, where)
		set.added(row).values[0] = text(name)
	}
	insert(1, rowBelow, "a") // below 2
	insert(1, rowBelow, "b") // below 2 again, which is nearer to it
	insert(0, rowAbove, "c")
	insert(0, rowAtEnd, "d")
	insert(-1, rowAbove, "e") // without a row there is only the end
	if got, want := shown(), []string{"c", "1", "2", "b", "a", "3", "d", "e"}; !slices.Equal(got, want) {
		t.Fatalf("the rows are %v, want %v", got, want)
	}
	insert(3, rowBelow, "f") // below a new row
	if got, want := shown(), []string{"c", "1", "2", "b", "f", "a", "3", "d", "e"}; !slices.Equal(got, want) {
		t.Fatalf("the rows are %v, want %v", got, want)
	}
	set.deleteRows([]int{3}) // b
	set.undoChange()
	set.undoChange()
	if got, want := shown(), []string{"c", "1", "2", "b", "a", "3", "d", "e"}; !slices.Equal(got, want) {
		t.Errorf("after undo the rows are %v, want %v", got, want)
	}
}

func TestPastedRowsGoIntoTheChosenColumns(t *testing.T) {
	set := &resultSet{editable: true, result: queryResult{Columns: []string{"id", "name", "qty"}}}
	set.table = []*tableColumn{{Name: "id", DataType: "int4"}, {Name: "name", DataType: "text"}, {Name: "qty", DataType: "int4"}}
	set.appendRows([][]field{{{text: "kiwi"}, {text: "7"}, {text: "more"}}}, []int{1, 2})
	row := set.added(0)
	if row == nil || !row.touched || row.values[0].kind != nullValue || row.values[1].text != "kiwi" || row.values[2].text != "7" {
		t.Errorf("the row is %+v", row)
	}
}
