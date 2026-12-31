package main

import (
	"slices"
	"testing"
)

func TestSplitOrder(t *testing.T) {
	for _, test := range []struct {
		order string
		terms []string
	}{
		{"", nil},
		{"id", []string{"id"}},
		{`"a,b" DESC, coalesce(x, ',') , n`, []string{`"a,b" DESC`, "coalesce(x, ',')", "n"}},
	} {
		if terms := splitOrder(test.order); !slices.Equal(terms, test.terms) {
			t.Errorf("splitOrder(%q) = %q", test.order, terms)
		}
	}
}

func TestSortBuilderKeepsWhatWasTyped(t *testing.T) {
	info := &tableInfo{}
	info.Table = &resultTable{Columns: []tableColumn{{Name: "id"}, {Name: "Name"}}}
	info.Names = append(info.Names, columnName{"id", `"id"`}, columnName{`"Name"`, `"Name"`})
	for _, test := range []struct{ typed, text string }{
		{"", `"id" ASC`},
		{"id desc", `"id" DESC`},
		{`"Name", id`, `"Name" ASC, "id" ASC`},
		{"lower(id)", `lower(id), "id" ASC`},
	} {
		page := &tablePage{info: info, tab: &queryTab{workspace: testWorkspace()}}
		page.order.init(page, orderCondition)
		page.order.set(test.typed)
		b := &sortBuilder{table: page}
		b.begin()
		if b.rules[len(b.rules)-1].column == "" {
			b.rules[len(b.rules)-1].column = "id"
		}
		if text := b.text(); text != test.text {
			t.Errorf("%q became %q, want %q", test.typed, text, test.text)
		}
	}
}
