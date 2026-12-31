package main

import (
	"slices"
	"strings"
	"testing"
)

func TestStructureHitShowsWhatMatched(t *testing.T) {
	column := quickItem{Kind: quickColumn, ObjectKind: quickView, Name: "user_id", Schema: "app", Object: "orders", Comment: "who\n placed it"}
	hit := structureHit(column, "USER")
	if hit.Preview != "user_id" || hit.table.String() != "app.orders" || hit.kind != viewKind || len(hit.Columns) != 1 {
		t.Errorf("a column found by its name: %+v", hit)
	}
	if hit = structureHit(column, "placed"); hit.Preview != "who placed it" {
		t.Errorf("a column found by its comment shows %q", hit.Preview)
	}
	table := quickItem{Kind: quickTable, Name: "orders", Object: "orders", Comment: strings.Repeat("单", 95)}
	if hit = structureHit(table, "单"); hit.Preview != strings.Repeat("单", 90)+"..." || hit.Columns != nil || hit.table.String() != "orders" {
		t.Errorf("a table found by its comment: %+v", hit)
	}
}

func TestSearchLimit(t *testing.T) {
	for typed, want := range map[string]int{"": 20, "x": 20, "0": 20, " 7 ": 7, "-3": 1, "9999": 500} {
		tab := searchTab{searches: searchState{Limit: typed}}
		if got := tab.limit(); got != want {
			t.Errorf("limit of %q is %d, want %d", typed, got, want)
		}
	}
}

func TestChoosingTablesToSearch(t *testing.T) {
	table := func(name, comment string) searchTable {
		return searchTable{tableName{"app", name}, tableKind, comment}
	}
	tables := []searchTable{table("orders", ""), table("users", "people"), table("user_roles", "")}
	choice, state := tableChoice{tables: tables, search: " USER"}, searchState{}
	state.chooseAll(choice.matching())
	if got := state.chosen(slices.Clone(tables)); len(got) != 2 || got[0].Name != "users" {
		t.Errorf("to be searched are %v", got)
	}
	state.chooseAll(tables[:1])
	state.chooseAll(choice.matching()) // all of them are chosen
	if len(state.Objects) != 1 || state.Objects[0].Name != "orders" {
		t.Errorf("left are %v", state.Objects)
	}
	hits := tables[1].structureHits([]tableColumn{{Name: "people_id"}, {Name: "age"}, {Name: "id", Comment: "of the People"}}, "people")
	var found []string
	for _, hit := range hits {
		found = append(found, hit.Preview)
	}
	if !slices.Equal(found, []string{"people", "people_id", "of the People"}) {
		t.Errorf("found %q", found)
	}
}
