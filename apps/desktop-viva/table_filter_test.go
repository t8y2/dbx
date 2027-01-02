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

func TestTheGroupsOfRules(t *testing.T) {
	b := &filterBuilder{group: 1}
	first := b.add()
	b.showGroup(2, false)
	second := b.add()
	b.showGroup(1, false)
	if b.group != 1 || len(b.rules) != 1 || b.rules[0] != first || !slices.Equal(b.groups(), []int{1, 2}) {
		t.Fatalf("group %d has %d rules, of %v", b.group, len(b.rules), b.groups())
	}
	b.showGroup(2, true)
	if len(b.rules) != 2 || b.rules[1] != second || len(b.others) != 0 {
		t.Errorf("after the first was dropped there are %d rules and %d more groups", len(b.rules), len(b.others))
	}
}

func TestAValueBecomesTheTextOfARule(t *testing.T) {
	text := func(text string) value { return value{kind: textValue, text: text} }
	for _, test := range []struct {
		value  value
		listed bool
		want   string
	}{
		{text("it's"), false, "it's"},
		{text("it's"), true, "'it''s'"},
		{text(" a"), false, "' a'"},
		{text("'a'"), false, "'''a'''"},
		{value{kind: numberValue, text: "5"}, true, "5"},
		{value{}, true, "null"},
	} {
		if got := ruleText(test.value, test.listed); got != test.want {
			t.Errorf("%q becomes %s, want %s", test.value.text, got, test.want)
		}
	}
	chosen := ruleValues{chosen: []value{text("5")}}
	if chosen.at(value{kind: numberValue, text: "5"}) != 0 || chosen.at(text("6")) != -1 {
		t.Error("a number that was typed is not found among the values")
	}
}

// The funnel in a heading is for a rule that WHERE has.
func TestTheColumnsOfTheRules(t *testing.T) {
	page := &tablePage{tab: &queryTab{workspace: testWorkspace()}}
	page.where.init(page, whereCondition)
	b := &filterBuilder{table: page}
	rule := b.add()
	rule.Column = "power"
	if b.filters("power") {
		t.Error("a rule without a value filters")
	}
	rule.Value, b.written = "60", `"power" = 60`
	page.where.set(b.written)
	if !b.filters("power") || b.filters("id") {
		t.Error("the rule is on power alone")
	}
	rule.off = true
	if b.filters("power") {
		t.Error("a rule that is off filters")
	}
	rule.off = false
	page.where.set("id = 1")
	if b.filters("power") {
		t.Error("a rule that WHERE no longer has filters")
	}
}
