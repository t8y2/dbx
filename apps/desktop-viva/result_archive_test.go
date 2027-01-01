package main

import (
	"math"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestPackedValuesComeBack(t *testing.T) {
	long := strings.Repeat("é", 40_000)
	items := make([]any, 70_000)
	for i := range items {
		items[i] = i
	}
	for _, value := range []any{nil, true, 0, 127, 128, -1, -200, math.MaxInt64, 1.5, "", strings.Repeat("a", 31), strings.Repeat("a", 200), long, []byte{}, []byte("abc"), []any{}, items} {
		if read, err := unpack(pack(nil, value)); err != nil || !reflect.DeepEqual(read, value) {
			t.Errorf("%.20v came back as %.20v, %v", value, read, err)
		}
	}
	// What the encoder of the web client writes in fewer bytes.
	for data, want := range map[string]any{"\xcc\xc8": 200, "\xcd\x01\x00": 256, "\xd0\x9c": -100, "\xd1\xff\x00": -256, "\xe0": -32, "\xca\x3f\xc0\x00\x00": 1.5} {
		if read, err := unpack([]byte(data)); err != nil || read != want {
			t.Errorf("%x is %v, %v, want %v", data, read, err, want)
		}
	}
	for _, broken := range []string{"", "\xdd\xff\xff\xff\xff", "\xdb\x00\x00\x00\x09a", "\x81\x01\x01", "\xc7\x01\x01\x01", strings.Repeat("\x91", 100)} {
		if read, err := unpack([]byte(broken)); err == nil {
			t.Errorf("%x is %v", broken, read)
		}
	}
}

func TestSavedResultsAreShownAgainWithoutRunning(t *testing.T) {
	core := &recordedCore{replies: map[string]string{"editor.questions": `{}`, "query.run": peopleReply, "query.describe": peopleSource}}
	w := testWorkspace()
	w.core = core.session(t)
	saved := archive{
		title: "mine", at: target{ConnectionID: "a", Database: "shop"}, editor: "select 1; drop", ran: "select 1; drop", shown: 1,
		results: []statementRun{
			{SQL: "select 1", ExecutedSQL: "select 1 limit 100", ran: true, result: queryResult{Columns: []string{"n", "t"}, ColumnTypes: []string{"int8", "text"}, ExecutionMS: 3, Truncated: true, Rows: [][]value{
				{number("9007199254740993"), text("a")}, {number("1.50"), {}}, {number("-7"), {kind: boolValue, text: "true"}},
			}}},
			{SQL: "drop", ran: true, Error: "no table", result: queryResult{Columns: []string{"Error"}, Rows: [][]value{{text("no table")}}}},
		},
	}
	now := time.Now()
	compact, err := saved.encode(now, true)
	if err != nil {
		t.Fatal(err)
	}
	file, err := saved.encode(now, false)
	if err != nil {
		t.Fatal(err)
	}
	read, err := readArchive(file)
	if err != nil {
		t.Fatal(err)
	}
	// The compact file refers to the shown result instead of having it again.
	if again, err := readArchive(compact); err != nil || !reflect.DeepEqual(again, read) {
		t.Errorf("the compact file is read as %+v, %v", again, err)
	}
	first := read.results[0]
	if read.at != saved.at || read.shown != 1 || read.results[1].Error != "no table" || !first.Writes || !first.result.Truncated {
		t.Errorf("read %+v", read)
	}
	// A number that a double cannot hold as it is written is a text.
	if want := [][]value{{text("9007199254740993"), text("a")}, {text("1.50"), {}}, {number("-7"), {kind: boolValue, text: "true"}}}; !reflect.DeepEqual(first.result.Rows, want) {
		t.Errorf("the rows are %+v", first.result.Rows)
	}
	tab := w.showArchive(read)
	tab.results.open(0)
	w.settle()
	if slices.ContainsFunc(core.calls, func(call recordedCall) bool { return call.method == "query.run" }) || tab.results.repeatable() {
		t.Errorf("showing it called %v", core.calls)
	}
	tab.results.refresh()
	w.settle()
	if !slices.ContainsFunc(core.calls, func(call recordedCall) bool { return call.method == "query.run" }) || tab.results.imported {
		t.Error("Refresh did not run the script")
	}
	if _, err := readArchive(file[:len(file)/2]); err == nil {
		t.Error("half a file was read")
	}
}

func TestFieldsAreDescribed(t *testing.T) {
	rows := [][]value{{number("0"), text("a")}, {number("10"), text("éa")}, {number("9"), text("")}, {{}, text("a")}, {number("0.0"), {}}}
	facts := describeField(rows, 0, "numeric")
	if facts.filled != 4 || facts.zeros != 2 || facts.least != "0" || facts.most != "10" || facts.distinct != 4 || facts.length != "" {
		t.Errorf("numbers are %+v", facts)
	}
	facts = describeField(rows, 1, "text")
	if facts.empty != 1 || facts.length != "1" || facts.frequent[0] != (valueCount{text("a"), 2}) || facts.least != "" {
		t.Errorf("texts are %+v", facts)
	}
}

func TestOnlyWhatReadsIsRefreshedByItself(t *testing.T) {
	pane := &resultPane{results: []*statementResult{{}, {}}}
	if !pane.repeatable() {
		t.Error("two queries are not refreshed")
	}
	pane.results[1].Writes = true
	pane.timer.start(5, 0)
	if pane.tick(6 * time.Second); pane.timer.on || pane.repeatable() {
		t.Error("a script that writes is refreshed by itself")
	}
}
