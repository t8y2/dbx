package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestQueriesAboutATableComeFirst(t *testing.T) {
	library := savedLibrary{Files: []savedFile{
		{ID: "often", Name: "a.sql", ConnectionID: "c", Database: "shop", SQL: "select 1", Opened: 1},
		{ID: "about", Name: "b.sql", ConnectionID: "c", Database: "shop", SQL: "select * from Boats", Opened: 1},
		{ID: "elsewhere", Name: "c.sql", ConnectionID: "c", Database: "other", SQL: "boats"},
		{ID: "schema", Name: "d.sql", ConnectionID: "c", Database: "shop", Schema: "x"},
	}}
	ids := func(at target, table string) (ids []string) {
		for _, file := range library.history(at, table, time.Now()) {
			ids = append(ids, file.ID)
		}
		return ids
	}
	if got := ids(target{ConnectionID: "c", Database: "shop", Schema: "s"}, "boats"); !slices.Equal(got, []string{"about", "often"}) {
		t.Fatal(got)
	}
	if got := ids(target{ConnectionID: "c"}, ""); len(got) != 4 {
		t.Fatal(got)
	}
}

func TestFiltersAndNamesHaveTheKeysOfTheWebClient(t *testing.T) {
	at := target{ConnectionID: "c", Database: "a b", Schema: "s:1"}
	tables := &treeNode{kind: groupNode, of: tableKind, at: at}
	if key := tables.filterKey(); key != "c::a%20b:s%3A1:group-tables" {
		t.Fatal(key)
	}
	if key := (&treeNode{kind: groupNode, of: sequenceKind, at: at}).filterKey(); key != "" {
		t.Fatal(key)
	}
	if key := (&treeNode{kind: schemaNode, at: at}).aliasKey(); key != `["c","","a b","s:1"]` {
		t.Fatal(key)
	}
	if key := (&treeNode{kind: databaseNode, at: at}).aliasKey(); key != `["c","","a b",null]` {
		t.Fatal(key)
	}
	w := &workspace{}
	s := &sidebar{workspace: w}
	database := (&treeNode{kind: databaseNode, at: at}).filterKey()
	w.panes.layout.NameFilters = map[string]objectFilter{database: {Include: []string{"a%"}}}
	if s.filterOf(tables) == nil || s.filterOf(&treeNode{kind: groupNode, of: viewKind, at: at}) != nil {
		t.Fatal("the filter of a database is for its tables")
	}
}

func TestAnExportTakesNoOtherFile(t *testing.T) {
	base := filepath.Join(t.TempDir(), "boats")
	if err := os.WriteFile(base+".csv", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	taken := map[string]bool{}
	first, second := freePath(base, "csv", taken), freePath(base, "csv", taken)
	if first != base+" (2).csv" || second != base+" (3).csv" {
		t.Fatal(first, second)
	}
}
