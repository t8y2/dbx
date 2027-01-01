package main

import (
	"errors"
	"strings"
	"testing"
)

func TestThePlaceInAMessage(t *testing.T) {
	statement := "select é,\r\n  nope\r\nfrom t"
	for message, want := range map[string]string{
		"error at line 2, column 3":                      "nope",
		"You have an error in your SQL syntax at line 3": "from",
		"ERROR: x\nLINE 2: nope\n  ^":                    "nope",
		"error occur at position: 14":                    "nope",
		"failed\n  Position: 14":                         "nope",
		"line 9":                                         "",
		"position 4":                                     "",
		"no such table":                                  "",
	} {
		at, ok := positionInMessage(statement, message)
		if ok != (want != "") || ok && !strings.HasPrefix(statement[at:], want) {
			t.Errorf("%q: %d, %v", message, at, ok)
		}
	}
}

func TestFailuresWithoutAPlaceGetOne(t *testing.T) {
	sql := "select 'é';\nselect 'é';\nselec 2"
	runs := []statementRun{
		{SQL: "select 'é'"},
		{SQL: "select 'é'", Error: "boom at line 1", failure: errors.New("boom at line 1")},
		{SQL: "selec 2", Error: "syntax error near '' at line 1", failure: errors.New("syntax error near '' at line 1")},
		{SQL: "other", Error: "line 1", failure: errors.New("line 1")},
	}
	placeFailures(sql, runs)
	for i, want := range map[int]int{1: 12, 2: 24} {
		if found, ok := runs[i].failure.(*locatedError); !ok || found.character != want {
			t.Errorf("the failure of statement %d is at %v", i, runs[i].failure)
		}
	}
	if _, ok := runs[3].failure.(*locatedError); ok {
		t.Error("a statement that is not in the script has a place in it")
	}
}
