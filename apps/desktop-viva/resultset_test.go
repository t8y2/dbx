package main

import (
	"encoding/json"
	"testing"

	"github.com/vivaui/viva/ui/datagrid"
)

func text(s string) value   { return value{kind: textValue, text: s} }
func number(s string) value { return value{kind: numberValue, text: s} }

func TestCoerce(t *testing.T) {
	null := value{}
	for _, test := range []struct {
		name, input string
		original    value
		typeName    string
		mode        inputMode
		want        value
	}{
		{"text", "new", text("old"), "text", typedInput, text("new")},
		{"empty over text", "", text("old"), "text", typedInput, text("")},
		{"empty over NULL typed", "", null, "text", typedInput, null},
		{"empty over NULL pasted", "", null, "text", pastedInput, text("")},
		{"empty over NULL number pasted", "", null, "integer", pastedInput, null},
		{"empty in bulk", "", text("old"), "text", bulkInput, null},
		{"integer", "7", text("3"), "integer", pastedInput, number("7")},
		{"same integer pasted", "3", text("3"), "integer", pastedInput, number("3")},
		{"not a number", "abc", text("3"), "integer", pastedInput, text("abc")},
		{"grouped", "1,234", text("35.00"), "numeric(6,2)", pastedInput, text("1234")},
		{"exact decimal", "0.10", text("35.00"), "numeric(6,2)", pastedInput, text("0.10")},
		{"unsafe bigint", "9007199254740993", text("1"), "bigint", pastedInput, text("9007199254740993")},
		{"float", "1.50", text("1"), "double precision", pastedInput, number("1.5")},
		{"blank number", " ", text("3"), "integer", typedInput, null},
		{"boolean", "1", text("false"), "boolean", typedInput, value{kind: boolValue, text: "true"}},
		{"uuid", " 0 ", text("1"), "uuid", typedInput, text("0")},
		{"domain", "5", text("3"), "journey.positive_merit", pastedInput, text("5")},
		{"array", `{x,"y z",NULL}`, text("{}"), "text[]", pastedInput, value{kind: arrayValue, text: `{x,"y z",NULL}`, json: `["x","y z",null]`}},
		{"json array", `[1,"b"]`, text("{}"), "integer[]", pastedInput, value{kind: arrayValue, text: "{1,b}", json: `[1,"b"]`}},
		{"typographic json", "{“a”: 1}", text("{}"), "jsonb", typedInput, text(`{"a": 1}`)},
	} {
		if got := coerce(test.input, test.original, test.typeName, test.mode); got != test.want {
			t.Errorf("%s: %+v, want %+v", test.name, got, test.want)
		}
	}
}

func TestWrappedTypes(t *testing.T) {
	for name, want := range map[string]string{
		"LowCardinality(Nullable(String))": "string", "Nullable(Decimal(10, 2))": "decimal", "UInt64": "uint64", "Nullable": "nullable",
	} {
		if got := typeBase(name); got != want {
			t.Errorf("typeBase(%q) = %q, want %q", name, got, want)
		}
	}
	if !isNumeric("Nullable(UInt8)") || isNumeric("Array(UInt8)") {
		t.Error("only a nullable number is a number")
	}
}

func TestTypes(t *testing.T) {
	for name, want := range map[string]string{
		"integer": "int4", "timestamp with time zone": "timestamptz", "timestamp(3) without time zone": "timestamp(3)",
		"character varying": "varchar(20)", "numeric": "numeric(6,2)", "integer[]": "int4[]", "journey.positive_merit": "journey.positive_merit",
	} {
		column := tableColumn{DataType: name, Precision: 6, Scale: 2, CharacterLength: 20}
		if got := column.typeLabel("postgres"); got != want {
			t.Errorf("%s is shown as %s, want %s", name, got, want)
		}
	}
	status := tableColumn{DataType: "enum('new','paid')"}
	if status.typeLabel("mysql") != status.DataType || status.headingLabel("mysql") != "enum" {
		t.Error("the values of an enum belong in the list of the columns, not in the heading")
	}
	for name, want := range map[string]string{"INTEGER": "int", "real": "float4", "decimal(10,2)": "decimal(10,2)", "varchar(40)": "varchar(40)", "DATETIME": "DATETIME", "timestamp with time zone": "timestamptz", "TIMESTAMP(6) WITH TIME ZONE": "TIMESTAMP(6) WITH TIME ZONE"} {
		if got := (tableColumn{DataType: name}).headingLabel("sqlite"); got != want {
			t.Errorf("the heading shows %s as %s, want %s", name, got, want)
		}
	}
	for name, want := range map[string]bool{
		"generated always as (lower(name)) stored": true, "generated always as identity": false, "STORED GENERATED": true, "": false,
	} {
		if got := (tableColumn{Extra: name}).generated(); got != want {
			t.Errorf("%q generated = %v", name, got)
		}
	}
}

// people is a result of three rows whose column search is generated.
func people(t *testing.T) *resultSet {
	t.Helper()
	set := &resultSet{}
	if err := json.Unmarshal([]byte(`{"columns":["id","name","age","search"],"rows":[["1","ann",null,"a"],["2","bob","5","b"],["3","cat","6","c"]]}`), &set.result); err != nil {
		t.Fatal(err)
	}
	var source resultSource
	if err := json.Unmarshal([]byte(`{"editability":{"editable":true,"analysis":{"selectStar":true,"columns":[]}},
		"table":{"schema":"public","tableName":"people","primaryKeys":["id"],"columns":[{"name":"id","data_type":"integer","is_primary_key":true},{"name":"name","data_type":"text"},
		{"name":"age","data_type":"integer"},{"name":"search","data_type":"text","extra":"generated always as (name) stored"}]},
		"indexes":[{"columns":["name"],"is_unique":true}]}`), &source); err != nil {
		t.Fatal(err)
	}
	set.describe(source)
	if !set.editable || set.indexOf(0) != primaryIndex || set.indexOf(1) != uniqueIndex {
		t.Fatalf("the table is not described: %+v", set)
	}
	return set
}

func at(row, column int) datagrid.Cell { return datagrid.Cell{Row: row, Column: column} }

func area(r0, c0, r1, c1 int) datagrid.Area { return datagrid.Area{{From: at(r0, c0), To: at(r1, c1)}} }

func TestPasteChangesOnlyTheCellsItCovers(t *testing.T) {
	set := people(t)
	set.paste(area(0, 1, 0, 1), fieldsOf("x\t7\tskipped\nbob\t5\n"), false)
	want := map[datagrid.Cell]value{at(0, 1): text("x"), at(0, 2): number("7"), at(1, 2): number("5")}
	if len(set.drafts.cells) != len(want) {
		t.Fatalf("drafts are %v", set.drafts.cells)
	}
	for cell, v := range want {
		if set.drafts.cells[cell] != v {
			t.Errorf("%v is %+v, want %+v", cell, set.drafts.cells[cell], v)
		}
	}
	if set.pending() != 2 {
		t.Errorf("%d rows are pending", set.pending())
	}
	set.undoChange()
	if len(set.drafts.cells) != 0 {
		t.Errorf("one undo leaves %v", set.drafts.cells)
	}
	set.redoChange()
	if set.at(at(0, 1)) != text("x") {
		t.Error("redo does not bring the paste back")
	}
}

func TestPasteFillsTheSelectionWithOneValue(t *testing.T) {
	set := people(t)
	set.paste(area(0, 1, 2, 1), fieldsOf("same"), false)
	if len(set.drafts.cells) != 3 {
		t.Fatalf("drafts are %v", set.drafts.cells)
	}
}

func TestPasteGrowsOnlyOverColumnsThatTakeInput(t *testing.T) {
	set := people(t)
	set.paste(area(2, 1, 2, 1), fieldsOf("a\t1\nb\t2"), false)
	if set.rows() != 3 {
		t.Fatalf("a generated column took a new row: %d rows", set.rows())
	}
	set.table[3].Extra = ""
	set.paste(area(2, 1, 2, 1), fieldsOf("c\t1\nd\t2"), false)
	if set.rows() != 4 || set.at(at(3, 1)) != text("d") || set.at(at(3, 0)).kind != nullValue {
		t.Fatalf("the rows past the end were not added: %+v", set.drafts.added)
	}
}

func TestCopiedNullsStayNull(t *testing.T) {
	set := people(t)
	_, rows, _ := set.block(area(0, 1, 0, 2))
	set.paste(area(1, 1, 1, 1), copiedFields(rows), false)
	if got := set.at(at(1, 2)); got.kind != nullValue {
		t.Fatalf("a copied NULL was pasted as %+v", got)
	}
}

func TestCommitAndRevert(t *testing.T) {
	set := people(t)
	set.commit(area(1, 2, 1, 2), "5")
	if len(set.drafts.cells) != 0 || len(set.undo) != 0 {
		t.Fatal("closing an editor without a change made a draft")
	}
	set.commit(area(1, 1, 1, 1), "bo")
	set.revert(at(1, 1))
	if len(set.drafts.cells) != 0 {
		t.Fatal("the draft was not taken back")
	}
	set.commit(area(1, 3, 1, 3), "no")
	if len(set.drafts.cells) != 0 {
		t.Fatal("a generated column was edited")
	}
	row := set.addRow()
	set.revert(at(row, 1))
	if set.rows() != 3 {
		t.Fatal("an empty added row was not removed")
	}
}

func TestReadOnlyWithoutTheKey(t *testing.T) {
	set := people(t)
	set.result.Columns[0] = "other"
	source := resultSource{Table: &resultTable{Columns: []tableColumn{{Name: "id", PrimaryKey: true}, {Name: "name"}}}}
	source.Editability.Editable = true
	set.describe(source)
	if set.editable {
		t.Fatal("rows that cannot be found again are editable")
	}
}

func TestDeletedRowsDropTheirChangesAndComeBack(t *testing.T) {
	set := people(t)
	set.commit(area(1, 1, 1, 1), "bo")
	set.addRow()
	set.commit(area(3, 1, 3, 1), "new")
	set.deleteRows([]int{1, 3})
	if len(set.drafts.cells) != 0 || len(set.drafts.added) != 0 || !set.deleted(1) || set.pending() != 1 {
		t.Fatalf("drafts are %+v", set.drafts)
	}
	set.commit(area(1, 1, 1, 1), "no")
	if set.dirty(at(1, 1)) {
		t.Fatal("a row to be deleted was edited")
	}
	if got := set.deletable([]int{0, 1}); len(got) != 1 || got[0] != 0 {
		t.Fatalf("%v can be deleted", got)
	}
	set.restoreRows([]int{0, 1})
	if set.deleted(1) || set.pending() != 0 {
		t.Fatal("the row did not come back")
	}
	set.undoChange()
	set.undoChange()
	if set.at(at(1, 1)) != text("bo") || set.pending() != 2 {
		t.Fatal("undo does not bring the changes back")
	}
}

func TestDraftsBelongToTheRowsAFilterMoves(t *testing.T) {
	set := people(t)
	set.view.sort = &columnSort{column: 0, descending: true, local: true}
	set.arrange()
	if set.at(at(0, 1)) != text("cat") {
		t.Fatalf("the first row is %v", set.at(at(0, 1)))
	}
	set.commit(area(0, 1, 0, 1), "dog")
	set.deleteRows([]int{2})
	if set.drafts.cells[at(2, 1)] != text("dog") || !set.drafts.deleted[0] {
		t.Fatalf("the drafts are for other rows: %+v", set.drafts)
	}
	for status, want := range map[rowStatus]int{allRows: 3, changedRows: 2, editedRows: 1, newRows: 0, deletedRows: 1} {
		set.view.status = status
		if set.arrange(); set.rows() != want {
			t.Errorf("%v shows %d rows, want %d", status, set.rows(), want)
		}
	}
	set.view.status = editedRows
	if row := set.addRow(); set.view.status != allRows || set.added(row) == nil {
		t.Error("a new row is hidden by the filter")
	}
	set.view = resultView{values: map[int]map[value]bool{1: {text("ann"): true}}}
	if set.arrange(); set.rows() != 2 || set.at(at(0, 1)) != text("ann") {
		t.Errorf("the value filter shows %d rows", set.rows())
	}
}

func TestSortOrdersNumbersDatesAndNumbersInText(t *testing.T) {
	for typeName, test := range map[string]struct{ rows, up, down []value }{
		"numeric":   {[]value{text("10"), {}, text("9.5"), text("-1")}, []value{text("-1"), text("9.5"), text("10"), {}}, []value{text("10"), text("9.5"), text("-1"), {}}},
		"text":      {[]value{text("row 10"), text("Row 9"), text("a")}, []value{text("a"), text("Row 9"), text("row 10")}, []value{text("row 10"), text("Row 9"), text("a")}},
		"timestamp": {[]value{text("2026-01-01T00:00:00+00:00"), text("2025-12-31 23:00:00-02")}, []value{text("2026-01-01T00:00:00+00:00"), text("2025-12-31 23:00:00-02")}, []value{text("2025-12-31 23:00:00-02"), text("2026-01-01T00:00:00+00:00")}},
	} {
		rows, order := [][]value{}, []int{}
		for i, v := range test.rows {
			rows, order = append(rows, []value{v}), append(order, i)
		}
		for _, descending := range []bool{false, true} {
			want := test.up
			if descending {
				want = test.down
			}
			sortRows(order, rows, columnSort{descending: descending}, typeName)
			for i, row := range order {
				if rows[row][0] != want[i] {
					t.Errorf("%s, descending %v: place %d is %v, want %v", typeName, descending, i, rows[row][0], want[i])
				}
			}
		}
	}
}

func TestChangesAreWhatTheCoreSaves(t *testing.T) {
	set := people(t)
	set.commit(area(0, 1, 0, 1), "x")
	set.clear(area(1, 2, 1, 2))
	set.deleteRows([]int{2})
	set.addRow()
	set.addRow()
	set.commit(area(4, 0, 4, 0), "9")
	changes := set.changes()
	changes.Rows, changes.Table = nil, nil
	got, err := json.Marshal(changes)
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"tableMeta":null,"columns":["id","name","age","search"],"sourceColumns":["id","name","age","search"],"rows":null,` +
		`"dirtyRows":[[0,[[1,"x"]]],[1,[[2,null]]]],"deletedRows":[2],"newRows":[[9,null,null,null]]}`
	if string(got) != want {
		t.Fatalf("changes are %s\nwant %s", got, want)
	}
}

func TestStatisticsKeepEveryDigit(t *testing.T) {
	var found statistics
	for _, number := range []string{"9007199254740993", " 0.10 ", "1e-3", "-2", "word", ""} {
		found.add(number)
	}
	got := found.values()
	for i, want := range []string{"9,007,199,254,740,991.101", "2,251,799,813,685,247.77525", "0.0505", "-2", "9007199254740993", "4", "4"} {
		if got[i] != want {
			t.Errorf("%s is %s, want %s", metricNames[i], got[i], want)
		}
	}
}
