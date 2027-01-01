package main

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"
)

func TestSnippetsOfTheSettings(t *testing.T) {
	p := readPreferences(json.RawMessage(`{"snippets":[{"id":"a","label":"A","prefix":"a","body":"x"},{"id":"b","label":"B","prefix":"a","body":"y"},{"id":"c","label":"C","prefix":"c","body":"z","enabled":false}]}`))
	list := p.Snippets.list()
	if len(list) != 2 || !list[0].on() || list[1].on() {
		t.Errorf("the snippets are %v", list)
	}
	usual, _ := json.Marshal(map[string]any{"snippets": usualSnippets()})
	if p := readPreferences(usual); p.Snippets != "" {
		t.Errorf("the defaults are a change: %s", p.Snippets)
	}
	if p := readPreferences(json.RawMessage(`{"snippets":[]}`)); len(p.Snippets.list()) != 0 {
		t.Error("the defaults came back after all were deleted")
	}
	if p := readPreferences(json.RawMessage(`{"snippets":"?"}`)); len(p.Snippets.list()) != len(builtSnippets) {
		t.Error("broken settings are not the defaults")
	}
}

func TestASnippetFileOfVSCode(t *testing.T) {
	list, err := readSnippets([]byte(`{
		// kept by hand
		"Select all": {"prefix": "sel", "body": ["SELECT *", "FROM ${1:table} -- // no comment", ""], "description": "x"},
		"Count Rows!": {"body": "SELECT count(*)", /* no prefix */ },
		"Empty": {"prefix": "e", "body": " "},
	}`))
	if err != nil || len(list) != 2 {
		t.Fatalf("read %v, %v", list, err)
	}
	if list[0].Body != "SELECT *\nFROM ${1:table} -- // no comment\n" || list[1].Prefix != "count-rows" {
		t.Errorf("read %v", list)
	}
	all, renamed := addSnippets(usualSnippets(), list)
	if added := all[len(all)-2]; renamed != 1 || added.Prefix != "sel-2" || added.ID == "" {
		t.Errorf("added %v, renamed %d", added, renamed)
	}
	again, err := readSnippets(writeSnippets(all))
	if err != nil || !slices.EqualFunc(all, again, func(a, b sqlSnippet) bool { return a.Prefix == b.Prefix && a.Body == b.Body }) {
		t.Errorf("read back %v, %v", again, err)
	}
	for file, want := range map[string]error{"{": errNoJSON, "[]": errNoSnippetMap, "{}": errNoSnippets, `{"a": 1}`: errNoSnippets, "": errNoJSON} {
		if _, err := readSnippets([]byte(file)); !errors.Is(err, want) {
			t.Errorf("%q: %v, want %v", file, err, want)
		}
	}
}

func TestPlaceholdersOfASnippet(t *testing.T) {
	e := &sqlEditor{}
	e.dialect = dialectFor("")
	e.setText("a")
	e.selectBytes(1, 1)
	e.accept(completion{kind: snippetCompletion, apply: "FROM ${1:orders} o WHERE ${2:id} = 1"})
	if sql := e.text(); sql != "FROM orders o WHERE id = 1" {
		t.Errorf("it is %q", sql)
	}
	at := e.selection()
	if e.text()[at.Start:at.End] != "orders" || !e.nextPlaceholder() {
		t.Errorf("selected %v", at)
	}
	if at := e.selection(); e.text()[at.Start:at.End] != "id" {
		t.Errorf("then %v", at)
	}
}
