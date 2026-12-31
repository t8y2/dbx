package main

import (
	"slices"
	"strings"
	"testing"
)

func suggestedAt(kind conditionKind, text string) (labels []string, chosen bool, replaced string) {
	value := strings.Replace(text, "|", "", 1)
	at := strings.Index(text, "|")
	c := conditionText{kind: kind, databaseType: "postgres", quote: `"`, value: value, start: at, end: at, columns: []conditionColumn{
		{name: "id", insert: "id", dataType: "integer"}, {name: "power", insert: `"power"`, dataType: "numeric"},
		{name: "profile", insert: "profile", dataType: "jsonb"}, {name: "active", insert: "active", dataType: "boolean"},
		{name: "created_at", insert: "created_at", dataType: "timestamp with time zone"},
	}}
	items, from, to, chosen := c.suggest()
	for _, item := range items {
		labels = append(labels, item.label)
	}
	return labels, chosen, value[from:to]
}

func TestConditionSuggestions(t *testing.T) {
	for _, test := range []struct {
		kind     conditionKind
		text     string
		labels   string // separated by a comma
		chosen   bool
		replaced string
	}{
		{whereCondition, "|", "", false, ""},
		{whereCondition, "po|", "power,profile", true, "po"},
		{whereCondition, "po|wer = 1", "power,profile", true, "power"},
		{whereCondition, "power|", "", false, "power"},
		{whereCondition, `"po|"`, "power,profile", false, "po"},
		{whereCondition, "id = 1 and po|", "power,profile", true, "po"},
		{whereCondition, "id between 1 and po|", "power,profile", false, "po"},
		{whereCondition, "id + po|", "power,profile", false, "po"},
		{whereCondition, "power |", strings.Join(comparisonOperators, ","), false, ""},
		{whereCondition, "power i|", "ILIKE,IN,IS NULL,IS NOT NULL,IS", false, "i"},
		{whereCondition, "power = |", "", false, ""},
		{whereCondition, "active = |", "TRUE,FALSE", false, ""},
		{whereCondition, "created_at > c|", "CURRENT_DATE,CURRENT_DATE - 1", false, "c"},
		{whereCondition, "power = 1 |", "AND,OR", false, ""},
		{whereCondition, "power is n|", "NULL,NOT NULL", false, "n"},
		{whereCondition, "id in (p|", "", false, ""},
		{whereCondition, "id = 'po|'", "", false, ""},
		{orderCondition, "po|", "power,profile", true, "po"},
		{orderCondition, "id |", "", false, ""},
		{orderCondition, "id d|", "DESC", false, "d"},
		{orderCondition, "id, po|", "power,profile", true, "po"},
	} {
		labels, chosen, replaced := suggestedAt(test.kind, test.text)
		if strings.Join(labels, ",") != test.labels || chosen != test.chosen || len(labels) > 0 && replaced != test.replaced {
			t.Errorf("%q: %q chosen %v replaces %q, want %q %v %q", test.text, labels, chosen, replaced, test.labels, test.chosen, test.replaced)
		}
	}
}

func TestConditionColors(t *testing.T) {
	got := splitCondition(`"n" >= 1.5 AND name like 'a''b'`)
	want := []conditionPart{
		{`"n"`, stringInk}, {" >= ", plainInk}, {"1.5", stringInk}, {" ", plainInk}, {"AND", keywordInk}, {" ", plainInk},
		{"name", identifierInk}, {" ", plainInk}, {"like", keywordInk}, {" ", plainInk}, {"'a''b'", stringInk},
	}
	if !slices.Equal(got, want) {
		t.Errorf("got %q, want %q", got, want)
	}
}

func TestShownDDL(t *testing.T) {
	sql := `CREATE TABLE "s"."t" ("id" int REFERENCES "s"."t"("id")); COMMENT ON TABLE "s"."t" IS 'x'`
	want := `CREATE TABLE "t" ("id" int REFERENCES "s"."t"("id")); COMMENT ON TABLE "t" IS 'x'`
	if got := withoutSchema(sql, "s", "t"); got != want {
		t.Errorf("got %s, want %s", got, want)
	}
}
