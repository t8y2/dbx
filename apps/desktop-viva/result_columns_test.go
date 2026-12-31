package main

import (
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/vivaui/viva/ui/datagrid"
)

func gridOf(t *testing.T) *resultGrid { return &resultGrid{set: *people(t), pane: &resultPane{}} }

func TestHiddenAndMovedColumnsKeepTheirChanges(t *testing.T) {
	view := gridOf(t)
	view.hide([]int{0, 3})
	view.move(2, 1) // age before name
	set := &view.set
	if got := view.shownColumns(); !slices.Equal(got, []int{2, 1}) {
		t.Fatalf("the grid shows %v", got)
	}
	set.commit(area(0, 0, 0, 0), "41")
	set.paste(area(1, 0, 1, 1), fieldsOf("42\tBobby"), false)
	if got := set.at(at(1, 1)); got != text("Bobby") {
		t.Errorf("name is %v", got)
	}
	for place, want := range map[datagrid.Cell]value{at(0, 2): number("41"), at(1, 1): text("Bobby")} {
		if set.drafts.cells[place] != want {
			t.Errorf("the change at %v is %v, want %v", place, set.drafts.cells[place], want)
		}
	}
	names, _, _ := set.block(area(0, 0, 0, 1))
	if !slices.Equal(names, []string{"age", "name"}) {
		t.Errorf("a copy has the columns %v", names)
	}
	view.reveal(0)
	if got := view.shownColumns(); !slices.Equal(got, []int{0, 2, 1}) {
		t.Errorf("after showing id the grid shows %v", got)
	}
	view.showAllColumns()
	view.hide([]int{0, 1, 2, 3})
	if set.width() != 4 {
		t.Error("the last column was hidden")
	}
}

func TestFrozenColumnsComeFirstAndGoBack(t *testing.T) {
	view := gridOf(t) // id, name, age, ...
	last := len(view.set.result.Columns) - 1
	expect := func(what string, frozen int, first ...int) {
		t.Helper()
		if got := view.shownColumns()[:len(first)]; view.frozenCount() != frozen || !slices.Equal(got, first) {
			t.Fatalf("%s: %d columns of %v are frozen", what, view.frozenCount(), got)
		}
	}
	view.freezeMore([]int{2})
	expect("freezing age", 1, 2, 0, 1)
	view.freezeMore([]int{1, 2})
	expect("freezing name too", 2, 2, 1, 0)
	view.unfreeze([]int{2})
	expect("letting age go", 1, 1, 0)
	if got := view.shownColumns()[last]; got != 2 {
		t.Fatalf("the last column is %d", got)
	}
	view.unfreeze([]int{1})
	expect("letting the last one go", 0, 0, 1, 2)

	view.dragColumn(0, 1)
	view.freezeFirst([]int{2}, view.columnsBut([]int{2}))
	view.freezeFirst(nil, nil)
	expect("unfreezing keeps the order of before", 0, 1, 0, 2)

	prefs.FreezeFirst = true
	defer func() { prefs.FreezeFirst = false }()
	expect("the setting", 1, 1)
}

func TestGoToColumnFindsLettersInOrder(t *testing.T) {
	view := &resultGrid{set: resultSet{result: queryResult{Columns: []string{"profile", "power", "id"}}}}
	if got := view.found("po"); !slices.Equal(got, []int{1, 0}) {
		t.Errorf("po finds %v", got)
	}
}

func TestConditionsCompareAsSQLDoes(t *testing.T) {
	null := value{}
	for _, test := range []struct {
		mode     conditionMode
		wanted   value
		v        value
		typeName string
		holds    bool
	}{
		{isEqual, number("1"), text("1.0"), "numeric", true},
		{isEqual, text("007"), text("7"), "text", false},
		{isEqual, null, text(""), "text", false},
		{isEqual, null, null, "text", true},
		{isNotEqual, text("a"), null, "text", false},
		{isNotEqual, null, text("a"), "text", true},
		{contains, text("AN"), text("anna"), "text", true},
		{containsNot, text("x"), null, "text", false},
		{isGreater, text("9007199254740992"), text("9007199254740993"), "int8", true},
		{isLess, number("5"), text("n/a"), "int4", false},
		{isLess, text("b"), text("a"), "text", true},
		{isNull, text("a"), null, "", true},
		{isNotNull, text("a"), null, "", false},
	} {
		if got := (&condition{test.mode, test.wanted}).holds(test.v, test.typeName); got != test.holds {
			t.Errorf("mode %d of %v on %v is %v", test.mode, test.wanted, test.v, got)
		}
	}
}

func TestGeneratedValues(t *testing.T) {
	now := time.Date(2026, 7, 16, 9, 8, 7, 7e6, time.UTC)
	if got := generators[3].value(now, 0); got != "2026-07-16 09:08:07.007" {
		t.Error(got)
	}
	if v4, v7 := uuid(nil), uuid(&now); len(v4) != 36 || v4[14] != '4' || v7[14] != '7' || !strings.HasPrefix(v7, "019f6a2e-e8df") || !strings.Contains("89ab", v7[19:20]) {
		t.Error(v4, v7)
	}
	seen := map[string]bool{}
	for i := range 5000 {
		seen[snowflake(now, i)] = true
	}
	if len(seen) != 5000 {
		t.Errorf("5000 IDs have %d values", len(seen))
	}
	dialog := changeDialog{}
	dialog.start.SetText("-2")
	dialog.width.SetText("3")
	dialog.before.SetText("U")
	if got, ok := dialog.numbered(1); got != "U-001" || !ok {
		t.Error(got, ok)
	}
	dialog.start.SetText("x")
	if _, ok := dialog.numbered(0); ok {
		t.Error("x is a number to start with")
	}
}

func TestClonedRowsLeaveOutWhatTheDatabaseCounts(t *testing.T) {
	set := people(t)
	set.table[0].Default = "nextval('people_id_seq'::regclass)"
	set.clone([]int{1})
	if got := set.drafts.added[0].values; got[0] != (value{}) || got[1] != text("bob") || got[3] != (value{}) {
		t.Errorf("the copy is %v", got)
	}
	if set.pending() != 1 {
		t.Error("the copy is not a change")
	}
}

func TestTransposedCellsAreThoseOfTheGrid(t *testing.T) {
	turned := transposed{rows: []int{2, 5}}
	if got := turned.cell(at(3, 1)); got != at(5, 3) {
		t.Errorf("the cell is %v", got)
	}
	rows, columns, ok := turned.area(area(1, 0, 2, 1)).Block()
	if !ok || !slices.Equal(rows, []int{2, 5}) || !slices.Equal(columns, []int{1, 2}) {
		t.Errorf("the area is rows %v and columns %v", rows, columns)
	}
	turned.step(1, 6)
	if turned.rows[0] != 2 {
		t.Error("it went past the last row")
	}
	turned.step(-1, 6)
	if !slices.Equal(turned.rows, []int{1, 4}) {
		t.Errorf("the rows before are %v", turned.rows)
	}
}

func TestRowsAsJSON(t *testing.T) {
	set := people(t)
	if got, _ := set.recordsJSON([]int{0}); got != "{\n  \"id\": \"1\",\n  \"name\": \"ann\",\n  \"age\": null,\n  \"search\": \"a\"\n}" {
		t.Error(got)
	}
	if got, _ := set.recordsJSON([]int{0, 1}); !strings.HasPrefix(got, "[\n  {\n    \"id\"") {
		t.Error(got)
	}
}
