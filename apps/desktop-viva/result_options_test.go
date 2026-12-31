package main

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func TestMessagesShowWhenTheySayMoreThanTheSummary(t *testing.T) {
	said := []serverMessage{{Message: "done"}}
	for _, c := range []struct {
		sql      string
		affected uint64
		messages []serverMessage
		setting  string
		want     bool
	}{
		{"insert into t values (1)", 1, said, autoOutput, false},
		{"create table t (id int)", 0, said, autoOutput, true},
		{"-- a note\n/* and\nanother */ BEGIN x; END;", 1, said, autoOutput, true},
		{"beginning", 1, said, autoOutput, false},
		{"insert into t values (1)", 1, said, messagesOutput, true},
		{"create table t (id int)", 0, said, summaryOutput, false},
		{"create table t (id int)", 0, nil, messagesOutput, false},
	} {
		run := &statementResult{}
		run.SQL, run.result.AffectedRows, run.result.Messages = c.sql, c.affected, c.messages
		if got := run.speaks(c.setting); got != c.want {
			t.Errorf("%q with %q: %v", c.sql, c.setting, got)
		}
	}
}

func TestComparedRowsAreCountedAsOftenAsTheyAreThere(t *testing.T) {
	left := [][]value{{number("1"), text("a")}, {number("1"), text("a")}, {number("2"), text("b")}, {text("3"), {}}}
	right := [][]value{{text("a"), number("1.0")}, {text("b"), text("2")}, {{}, text("3")}}
	if matched, ok := compareRows(left, right, []int{0, 1}, []int{1, 0}); matched != 2 || !ok {
		t.Fatal(matched, ok)
	}
	if _, ok := compareRows(make([][]value, comparedRows), left, nil, nil); ok {
		t.Fatal("it compared too much")
	}
}

func TestMaskedColumnsAreNotCompared(t *testing.T) {
	before := formats
	defer func() { formats = before }()
	view := resultGrid{at: target{ConnectionID: "c", Database: "d"}}
	view.show(queryResult{Columns: []string{"id", "phone", "id", "sum"}})
	view.set.source = &resultTable{Name: "t"}
	view.set.table = []*tableColumn{{Name: "id"}, {Name: "phone"}, nil, nil}
	formats = columnFormats{}
	if columns := view.comparedColumns(); len(columns) != 2 || columns["phone"] != 1 || columns["sum"] != 3 {
		t.Fatal(columns)
	}
	formats.Columns = map[string]*columnFormat{"c::d::::t::phone": {Kind: maskFormat}}
	if columns := view.comparedColumns(); len(columns) != 0 {
		t.Fatal("a masked column, or one that may be it, is compared:", columns)
	}
}

func TestLocalFiltersBecomeConditions(t *testing.T) {
	view := resultGrid{}
	view.show(queryResult{Columns: []string{"id", "name"}, ColumnTypes: []string{"int", "text"}})
	view.set.view.values = map[int]map[value]bool{1: {text("b"): true, text("a"): true}}
	view.set.view.conditions = map[int]*condition{0: {mode: isNotEqual}}
	got := view.conditions()
	if len(got) != 2 || got[0].Mode != "is-not-null" || got[1].Column != "name" || !slices.Equal(got[1].Values, []value{text("a"), text("b")}) {
		t.Fatalf("%+v", got)
	}
}

func TestFillingDownCounts(t *testing.T) {
	view := resultGrid{pane: &resultPane{tab: &queryTab{tabHead: tabHead{workspace: &workspace{}}}}}
	view.show(queryResult{Columns: []string{"id", "name"}, Rows: [][]value{{text("9007199254740993"), text("5")}, {number("4"), {}}, {{}, {}}}})
	set := &view.set
	set.table = []*tableColumn{{Name: "id", DataType: "bigint"}, {Name: "name", DataType: "text"}}
	set.editable = true
	if view.countsFrom(at(0, 1)) || view.countsFrom(at(2, 0)) || !view.countsFrom(at(0, 0)) {
		t.Fatal("only a whole number in a column of numbers is counted from")
	}
	view.countDown(at(0, 0), 2)
	if a, b := set.at(at(1, 0)).text, set.at(at(2, 0)).text; a != "9007199254740994" || b != "9007199254740995" {
		t.Fatal(a, b)
	}
	set.undoChange()
	set.drafts.deleted = map[int]bool{1: true}
	view.countDown(at(0, 0), 2)
	if len(set.drafts.cells) != 0 {
		t.Fatal("it filled around a row that takes nothing")
	}
}

func TestTheQualityReportHasNoValues(t *testing.T) {
	result := queryResult{Columns: []string{"<id>", "secret"}, ColumnTypes: []string{"int", "enum('hidden')"}, Rows: [][]value{
		{number("4711"), text("hidden")}, {number("4711"), {}}, {number("8"), text("")},
	}}
	columns, sampled := sampleFields(&result)
	report := qualityReport(&result, columns, sampled, "a & b", time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC))
	for _, want := range []string{"Data quality report · a &amp; b", "&lt;id&gt;", "First 3 of 3 loaded rows", "66.67%", "<mark>1</mark>"} {
		if !strings.Contains(report, want) {
			t.Errorf("the report lacks %q", want)
		}
	}
	if strings.Contains(report, "4711") || strings.Contains(report, "hidden") {
		t.Error("the report tells values:", report)
	}
}

func TestOnlyTheFirstOracleErrorIsExplained(t *testing.T) {
	for message, want := range map[string]string{
		"ORA-00942: table or view does not exist":                                           "ORA-00942",
		"Agent RPC error (-1): java.sql.SQLSyntaxErrorException: ORA-00904: \"X\": invalid": "ORA-00904",
		"ORA-06512: at line 1\nORA-00942: table or view does not exist":                     "",
	} {
		if code, hint := oracleHint(message); hint == "" && want != "" || hint != "" && code != want {
			t.Errorf("%q: %q %q", message, code, hint)
		}
	}
}

func TestTextIsNotLookedUpAmongNumbers(t *testing.T) {
	whole := columnDetails{DataType: "int"}
	for input, want := range map[string]bool{"abc": false, " 12 ": true, "": false} {
		if l := (cellLookup{value: text(input)}); l.matches(whole) != want || !l.matches(columnDetails{DataType: "varchar(9)"}) {
			t.Errorf("%q", input)
		}
	}
}
