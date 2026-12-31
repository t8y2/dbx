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
		"columns":[{"name":"id","data_type":"integer","is_primary_key":true},{"name":"name","data_type":"text"},
		{"name":"age","data_type":"integer"},{"name":"search","data_type":"text","extra":"generated always as (name) stored"}],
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

func area(r0, c0, r1, c1 int) datagrid.Range { return datagrid.Range{From: at(r0, c0), To: at(r1, c1)} }

func TestPasteChangesOnlyTheCellsItCovers(t *testing.T) {
	set := people(t)
	set.paste(area(0, 1, 0, 1), fieldsOf("x\t7\tskipped\nbob\t5\n"))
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
	set.paste(area(0, 1, 2, 1), fieldsOf("same"))
	if len(set.drafts.cells) != 3 {
		t.Fatalf("drafts are %v", set.drafts.cells)
	}
}

func TestPasteGrowsOnlyOverColumnsThatTakeInput(t *testing.T) {
	set := people(t)
	set.paste(area(2, 1, 2, 1), fieldsOf("a\t1\nb\t2"))
	if set.rows() != 3 {
		t.Fatalf("a generated column took a new row: %d rows", set.rows())
	}
	set.table[3].Extra = ""
	set.paste(area(2, 1, 2, 1), fieldsOf("c\t1\nd\t2"))
	if set.rows() != 4 || set.at(at(3, 1)) != text("d") || set.at(at(3, 0)).kind != nullValue {
		t.Fatalf("the rows past the end were not added: %+v", set.drafts.added)
	}
}

func TestCopiedNullsStayNull(t *testing.T) {
	set := people(t)
	_, rows := set.block(area(0, 1, 0, 2))
	set.paste(area(1, 1, 1, 1), copiedFields(rows))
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
	source := resultSource{Columns: []tableColumn{{Name: "id", PrimaryKey: true}, {Name: "name"}}}
	source.Editability.Editable = true
	set.describe(source)
	if set.editable {
		t.Fatal("rows that cannot be found again are editable")
	}
}
