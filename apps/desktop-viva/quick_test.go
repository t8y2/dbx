package main

import (
	"slices"
	"testing"
)

// The scores and places are those of matchQuickOpenText in useQuickOpen.ts.
func TestNamesMatchAsInTheWebClient(t *testing.T) {
	for _, test := range []struct {
		query, name string
		score       int
		runes       []int
	}{
		{"pilgrims", "Pilgrims", 1, []int{0, 1, 2, 3, 4, 5, 6, 7}},
		{"tl", "tribulation_logs", 102, []int{0, 12}},
		{"trib", "tribulation_logs", 212, []int{0, 1, 2, 3}},
		{"trlo", "tribulation_logs", 312, []int{0, 1, 12, 13}},
		{"logs", "tribulation_logs", 412, []int{12, 13, 14, 15}},
		{"tlgs", "tribulation_logs", 512, []int{0, 5, 14, 15}},
		{"oi", "orderItemId", 309, []int{0, 5}},
		{"oii", "orderItemId", 103, []int{0, 5, 9}},
		{"ab", "a_c_b", 303, []int{0, 4}},
		{"x", "abc", noQuickMatch, []int{}},
		{"éc", "École_éc", 206, []int{0, 1}},
		{"mrs", "mv_realm_merit_stats", 317, []int{0, 3, 15}},
	} {
		got := matchName(test.query, test.name)
		if got.score != test.score || !slices.Equal(got.runes, test.runes) {
			t.Errorf("%q in %q: %d at %v, want %d at %v", test.query, test.name, got.score, got.runes, test.score, test.runes)
		}
	}
}

func TestQuickQuery(t *testing.T) {
	for typed, want := range map[string]quickQuery{
		`pil kind:col  db:"my db" x`: {"pil x", []quickFilter{{"kind", "column"}, {"database", "my db"}}},
		"type:Package-Body a:b":      {"a:b", []quickFilter{{"kind", "package-body"}}},
		"comment:'old one'":          {"", []quickFilter{{"comment", "old one"}}},
		"kind: file":                 {"kind: file", nil},
		"https://x source:Remote":    {"https://x", []quickFilter{{"source", "remote"}}},
	} {
		if got := parseQuickQuery(typed); got.text != want.text || !slices.Equal(got.filters, want.filters) {
			t.Errorf("%s is %+v, want %+v", typed, got, want)
		}
	}
}

func TestQuickResultsAreRankedAndListedOnce(t *testing.T) {
	w := testWorkspace()
	items := []quickItem{
		{Kind: quickSaved, Name: "pilgrims.sql", FileID: "1"},
		{Kind: quickColumn, Name: "pilgrim_id", ConnectionID: "a", Object: "logs"},
		{Kind: quickTable, Name: "pilgrims", ConnectionID: "a", Database: "shop", Object: "pilgrims"},
		{Kind: quickTable, Name: "pilgrims", ConnectionID: "a", Database: "shop", Object: "pilgrims", Remote: true},
		{Kind: quickView, Name: "v_pilgrims", ConnectionID: "a", Object: "v_pilgrims"},
		{Kind: quickTable, Name: "realms", ConnectionID: "a", Object: "realms", Comment: "where pilgrims go"},
		{Kind: quickTable, Name: "orders", ConnectionID: "a", Object: "orders"},
	}
	names := func(typed string) (names []string) {
		for _, result := range rankQuickItems(w, items, parseQuickQuery(typed)) {
			names = append(names, result.Name)
		}
		return names
	}
	for typed, want := range map[string][]string{
		"pil":                {"pilgrims", "pilgrim_id", "v_pilgrims", "realms", "pilgrims.sql"},
		"pil kind:file":      {"pilgrims.sql"},
		"kind:column":        {"pilgrim_id"},
		"comment:go":         {"realms"},
		"shop":               {"pilgrims"},
		"pil source:remote":  {"pilgrims"},
		"conn:orders realms": {"realms"},
	} {
		if got := names(typed); !slices.Equal(got, want) {
			t.Errorf("%s finds %q, want %q", typed, got, want)
		}
	}
}
