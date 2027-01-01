package main

import (
	"encoding/json"
	"errors"
	"os"
	"strconv"
	"strings"
	"testing"

	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/window"
)

// testEditor has a script with the caret at |, or with what is between two of them
// selected. Its database is known, so that nothing is read.
func testEditor(script string) *sqlEditor {
	w := testWorkspace()
	at := target{ConnectionID: "a", Database: "shop"}
	table := func(schema, name string) databaseObject {
		return databaseObject{Name: name, Apply: name, Schema: schema, Kind: "table"}
	}
	id := columnDetails{Name: "id", Apply: "id", DataType: "integer", PrimaryKey: true}
	w.metadata.databases = map[target]*databaseIndex{at: {
		schemas: []string{"public", "sales"},
		objects: []databaseObject{table("public", "customers"), table("sales", "order_items"), table("sales", "orders")},
		columns: map[string]*tableColumns{
			"public.customers":  {Columns: []columnDetails{id, {Name: "name", Apply: "name", DataType: "text"}}},
			"sales.order_items": {Columns: []columnDetails{id}},
			"sales.orders": {
				Columns:     []columnDetails{id, {Name: "customer_id", Apply: "customer_id", DataType: "integer"}, {Name: "Total", Apply: `"Total"`, DataType: "numeric"}},
				ForeignKeys: []foreignKey{{Column: "customer_id", RefSchema: "public", RefTable: "customers", RefColumn: "id"}},
			},
		},
	}}
	e := &w.openQuery("", at, "").editor
	e.tab, e.dialect = w.tab(), dialectFor("postgres")
	parts := strings.Split(script, "|")
	e.setText(strings.Join(parts, ""))
	end := len(parts[0])
	if len(parts) == 3 {
		end += len(parts[1])
	}
	e.selectBytes(len(parts[0]), end)
	return e
}

// marked is the script with its selection as testEditor takes it.
func (e *sqlEditor) marked() string {
	sql, s := e.text(), e.selection()
	if s.Start == s.End {
		return sql[:s.Start] + "|" + sql[s.Start:]
	}
	return sql[:s.Start] + "|" + sql[s.Start:s.End] + "|" + sql[s.End:]
}

func (e *sqlEditor) typeText(t *testing.T, value string) {
	t.Helper()
	for _, r := range value {
		if _, err := e.textEvent(window.TextEvent{Kind: window.TextInsert, Text: string(r)}); err != nil {
			t.Fatal(err)
		}
	}
}

// testdata/statements.json has scripts with the outline the web client draws for every
// place of the caret, as lines and columns from zero.
func TestStatementAtTheCaretIsTheWebClients(t *testing.T) {
	data, err := os.ReadFile("testdata/statements.json")
	if err != nil {
		t.Fatal(err)
	}
	var scripts []struct {
		SQL        string
		Statements []statement
		Frames     []struct {
			From int
			At   []int
		}
	}
	if err := json.Unmarshal(data, &scripts); err != nil {
		t.Fatal(err)
	}
	for _, test := range scripts {
		s := script{text: test.SQL, statements: test.Statements}
		for i, frame := range test.Frames {
			end := len([]rune(test.SQL)) + 1
			if i+1 < len(test.Frames) {
				end = test.Frames[i+1].From
			}
			for caret := frame.From; caret < end; caret++ {
				found, ok := s.at(textedit.ByteOffsetOf(test.SQL, caret))
				if ok != (frame.At != nil) {
					t.Errorf("%q at %d: found %v, web %v", test.SQL, caret, ok, frame.At)
					continue
				}
				if !ok {
					continue
				}
				first := strings.Count(test.SQL[:found.Start], "\n")
				last := strings.Count(test.SQL[:found.Delimited], "\n") + 1
				if first != frame.At[0] || last != frame.At[2] {
					t.Errorf("%q at %d: lines %d to %d, web %v", test.SQL, caret, first, last, frame.At)
				}
			}
		}
	}
}

func TestCompletionsFitThePlace(t *testing.T) {
	for _, test := range []struct{ script, first, applied string }{
		{"SELECT * FROM cust|", "customers", "SELECT * FROM customers cs |"},
		{"SELECT * FROM ord|", "orders", "SELECT * FROM sales.orders ord |"},
		{"SELECT * FROM sales.ord|", "orders", "SELECT * FROM sales.orders ord |"},
		{"SELECT * FROM sal|", "sales", "SELECT * FROM sales.|"},
		{"SELECT * FROM customers c WHERE c.na|", "name", "SELECT * FROM customers c WHERE c.name |"},
		{"SELECT * FROM customers c WHERE na|", "c.name", "SELECT * FROM customers c WHERE c.name |"},
		{"SELECT na| FROM customers", "name", "SELECT name| FROM customers"},
		{"SELECT * FROM sales.orders o WHERE tot|", "o.Total", `SELECT * FROM sales.orders o WHERE o."Total" |`},
		{"SELECT * FROM sales.orders o JOIN customers c ON c|", "o.customer_id = c.id", "SELECT * FROM sales.orders o JOIN customers c ON o.customer_id = c.id|"},
		{"WITH recent AS (SELECT id AS number FROM sales.orders) SELECT num| FROM recent", "number", "WITH recent AS (SELECT id AS number FROM sales.orders) SELECT number| FROM recent"},
		{"UPDATE customers SET na|", "name", "UPDATE customers SET name |"},
		{"INSERT INTO customers (na|", "name", "INSERT INTO customers (name |"},
		{"SELECT coal|", "COALESCE", "SELECT COALESCE(|value|, ...values)"},
		{"SELECT * FROM customers lef|", "LEFT JOIN", "SELECT * FROM customers LEFT JOIN |"},
		{"SELECT * FROM customers lef| JOIN sales.orders", "LEFT", "SELECT * FROM customers LEFT| JOIN sales.orders"},
		{"WITH t AS (SELECT 1) Sn|ELECT FROM t", "CROSS JOIN", "WITH t AS (SELECT 1) CROSS JOIN |ELECT FROM t"},
		{"SELECT * FROM customers WHE|", "WHERE", "SELECT * FROM customers WHERE |"},
		{"sel|", "select *", "SELECT *\nFROM |table|\nLIMIT 100;"},
		{"SELECT 1; SELECT * FROM cust|; SELECT 2", "customers", "SELECT 1; SELECT * FROM customers cs |; SELECT 2"},
	} {
		e := testEditor(test.script)
		e.startCompletion()
		if len(e.completion.items) == 0 || e.completion.items[0].label != test.first {
			t.Errorf("%s offers %+v first, want %s", test.script, e.completion.items[:min(1, len(e.completion.items))], test.first)
			continue
		}
		e.accept(e.completion.items[0])
		if got := e.marked(); got != test.applied {
			t.Errorf("%s became %s, want %s", test.script, got, test.applied)
		}
	}
	for _, script := range []string{"SELECT 'cust|'", "SELECT 1 -- cust|", "SELECT /* cust| */ 1", "SELECT 'cust|"} {
		e := testEditor(script)
		if e.startCompletion(); len(e.completion.items) > 0 {
			t.Errorf("%s offers %s", script, e.completion.items[0].label)
		}
	}
}

func TestTypingOpensAndClosesTheList(t *testing.T) {
	for _, test := range []struct {
		script, typed string
		open          bool
	}{
		{"SELECT * FROM|", " ", true},
		{"SELECT * FROM |", "c", true},
		{"SELECT * FROM |", "cu ", false},
		{"SELECT * FROM customers|", " ", false},
		{"SELECT 1|", "2", false},
		// Typing over a selection, which leaves the text shorter than the place it was at.
		{"|SELECT * FROM customers\nWHERE id = 1|", "s", true},
	} {
		e := testEditor(test.script)
		e.typeText(t, test.typed)
		if open := len(e.completion.items) > 0; open != test.open {
			t.Errorf("%q after %q: open is %v", test.typed, test.script, open)
		}
	}
}

func TestComposingChinese(t *testing.T) {
	e := testEditor("SELECT '|' AS 名称")
	for _, event := range []window.TextEvent{
		{Kind: window.TextSetMarked, Text: "zhong"},
		{Kind: window.TextSetMarked, Text: "中w"},
		{Kind: window.TextInsert, Text: "中文"},
	} {
		if _, err := e.textEvent(event); err != nil {
			t.Fatal(err)
		}
	}
	if got := e.marked(); got != "SELECT '中文|' AS 名称" {
		t.Fatalf("composed %s", got)
	}
	e.doc().Undo()
	if got := e.text(); got != "SELECT '' AS 名称" {
		t.Errorf("one undo leaves %s", got)
	}
}

func TestEditingCommands(t *testing.T) {
	for _, test := range []struct {
		name         string
		script, want string
		run          func(*sqlEditor)
	}{
		{"comment", "a\n|b\nc|", "a\n|-- b\n-- c|", (*sqlEditor).toggleComment},
		{"uncomment", "|-- b|", "|b|", (*sqlEditor).toggleComment},
		{"block comment", "a |b| c", "a /* |b| */ c", (*sqlEditor).toggleBlockComment},
		{"delete line", "a\nb|\nc", "a\nc|", (*sqlEditor).deleteLines},
		{"upper case", "a |é名| c", "a |É名| c", func(e *sqlEditor) { e.changeCase(strings.ToUpper) }},
		{"empty lines", "a\n\n  \nb|\n\n", "a\nb|", (*sqlEditor).deleteEmptyLines},
		{"empty lines of a selection", "a\n\n|b\n\nc|\n\nd", "a\n\n|b\nc|\n\nd", (*sqlEditor).deleteEmptyLines},
		{"only empty lines", "a\n|\n\n|b", "a\n|b", (*sqlEditor).deleteEmptyLines},
		{"line below", "a|b\nc", "ab\n|\nc", (*sqlEditor).insertLineBelow},
	} {
		e := testEditor(test.script)
		test.run(e)
		if got := e.marked(); got != test.want {
			t.Errorf("%s: %q became %q, want %q", test.name, test.script, got, test.want)
		}
	}
}

func TestCompressKeepsWhatItMeans(t *testing.T) {
	for _, test := range []struct{ sql, want string }{
		{"SELECT a, -- first\n  b\nFROM t;\n", "SELECT a, b FROM t;"},
		{"SELECT /*+ INDEX(t) */ a /* gone */ FROM t", "SELECT /*+ INDEX(t) */ a FROM t"},
		{"SELECT 'a\n  b', \"c  d\"", "SELECT 'a\n  b', \"c  d\""},
		{"SELECT 'a'\n'b'", "SELECT 'a'\n'b'"},
		{"DO $x$ BEGIN\n  -- kept\nEND $x$;", "DO $x$ BEGIN\n  -- kept\nEND $x$;"},
		{"SELECT 1 /* open\nDROP TABLE t", "SELECT 1 /* open\nDROP TABLE t"},
	} {
		if got := dialectFor("postgres").compress(test.sql); got != test.want {
			t.Errorf("%q became %q, want %q", test.sql, got, test.want)
		}
	}
}

func TestRecaseLeavesNamesAlone(t *testing.T) {
	const sql = "select t.select, \"from\", 'from', id::int from t where a is null -- from"
	const want = "SELECT t.select, \"from\", 'from', id::int FROM t WHERE a IS NULL -- from"
	if got := dialectFor("postgres").recase(sql, false); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	if got := dialectFor("postgres").recase(want, true); got != sql {
		t.Errorf("got  %s\nwant %s", got, sql)
	}
}

func TestSchemaChangesAreRecognized(t *testing.T) {
	for sql, want := range map[string]bool{
		"-- a\ncreate table t (id int)": true,
		"SELECT 1; DROP TABLE t":        true,
		"SELECT 'x; DROP TABLE t'":      false,
		"SELECT create FROM t":          false,
	} {
		if got := dialectFor("postgres").changesSchema(sql); got != want {
			t.Errorf("%q: %v", sql, got)
		}
	}
}

func TestErrorIsFoundInTheScript(t *testing.T) {
	const script = "SELECT '中文';\nSELECT '中', nope;\nSELECT 3;"
	e := testEditor(script)
	statements := []statement{}
	for at := 0; at < len(script); {
		end := at + strings.IndexByte(script[at:], ';')
		statements = append(statements, statement{at, end, end + 1})
		at = end + 2
	}
	start := statements[0].Start
	e.outcome = outcome{script: script, sql: script, start: start, at: -1}
	nope := strings.Index(script, "nope")
	position := len([]rune(script[:nope])) + 1
	e.ran(script, locateError(errors.New("column does not exist\nDBX_SQL_ERROR_POSITION:"+strconv.Itoa(position))))
	if e.outcome.at != nope || e.caret() != nope {
		t.Errorf("the error is at %d and the caret at %d, want %d", e.outcome.at, e.caret(), nope)
	}
	for i, want := range []result{succeeded, failed, unknown} {
		if got := e.outcome.of(script, statements[i]); got != want {
			t.Errorf("statement %d is %d, want %d", i, got, want)
		}
	}
	if e.outcome.of(script+" ", statements[1]) != unknown {
		t.Error("the outcome outlives an edit")
	}
}

func TestFormatFailuresAreTheWebClients(t *testing.T) {
	for _, test := range []struct {
		failure      formatFailure
		line, column int
		want         string
	}{
		{formatFailure{Kind: "unexpected-eof", Line: 2, Column: 7}, 0, 0, "Failed to format SQL (line 2, col 7): incomplete SQL or unexpected end of statement"},
		{formatFailure{Kind: "unexpected-token", Token: ")", Line: 1, Column: 3}, 4, 10, `Failed to format SQL (line 5, col 13): unexpected token ")"`},
		{formatFailure{Kind: "unexpected-character", Token: "，", Line: 3, Column: 3}, 4, 10, `Failed to format SQL (line 7, col 3): unexpected full-width character "，"`},
		{formatFailure{Kind: "too-large"}, 0, 0, "Failed to format SQL: SQL is too large to format safely"},
		{formatFailure{Kind: "generic"}, 0, 0, "Failed to format SQL"},
	} {
		if got := test.failure.message(test.line, test.column); got != test.want {
			t.Errorf("%+v says %q, want %q", test.failure, got, test.want)
		}
	}
}

func TestParametersRememberTheirLastValues(t *testing.T) {
	history := parameterHistory{}
	for i := range 10 {
		history.remember("Name", parameterValue{numberParameter, strconv.Itoa(i)})
	}
	history.remember("name ", parameterValue{numberParameter, "5"})
	history.remember("name", parameterValue{stringParameter, " "})
	var got []string
	for _, value := range history.of("NAME") {
		got = append(got, value.Value)
	}
	if want := "5 9 8 7 6 4 3 2"; strings.Join(got, " ") != want {
		t.Errorf("the history is %v, want %s", got, want)
	}
}

func TestAnErrorWithoutAPlaceMarksItsStatement(t *testing.T) {
	sql := "select 1;\nselect nope;\nselect 2"
	statements := []statement{{Start: 0, Delimited: 9}, {Start: 10, Delimited: 22}, {Start: 23, Delimited: 31}}
	e := &sqlEditor{script: script{text: sql, statements: statements}}
	e.outcome = outcome{script: sql, sql: sql, at: -1, result: failed}
	e.stoppedAt(sql, []statementRun{{}, {failure: errors.New("no column")}, {}})
	for i, want := range []result{succeeded, failed, unknown} {
		if got := e.outcome.of(sql, statements[i]); got != want {
			t.Errorf("statement %d is %d, want %d", i, got, want)
		}
	}
}
