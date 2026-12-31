package main

import (
	"fmt"
	"slices"
	"testing"
)

func TestTheFirstRuleThatTakesAKeyIsItsGroup(t *testing.T) {
	groups := compileGroups([]groupRule{
		{ID: "off", Name: "Off", Includes: []string{"*"}},
		{ID: "a", Name: "Users", Enabled: true, Includes: []string{"user:*", "account:?"}, Excludes: []string{"*:tmp"}},
		{ID: "b", Name: "No temporary ones", Enabled: true, Excludes: []string{"*:tmp"}},
	})
	for name, want := range map[string]int{"user:1": 0, "account:1": 0, "account:12": 1, "user:tmp": 2, "User:1": 1} {
		if got := groups.of(name); got != want {
			t.Errorf("%s is in %d, not in %d", name, got, want)
		}
	}
}

func groupedTree(separator string) *keyTree {
	tree := newKeyTree(separator)
	tree.group(compileGroups([]groupRule{
		{ID: "a", Name: "Users", Enabled: true, Includes: []string{"user:*"}},
		{ID: "b", Name: "Nothing", Enabled: true, Includes: []string{"no"}},
	}))
	for _, key := range testKeys("z", "user:b:1", "user:c", "user:a:1", "user:b:2") {
		tree.add(key)
	}
	return tree
}

func TestGroupsShowTheirKeysAsAListOrATree(t *testing.T) {
	for separator, want := range map[string][]string{
		"":  {"0 Users 4", "1 user:b:1 1", "1 user:c 1", "1 user:a:1 1", "1 user:b:2 1", "0 Nothing 0", "0 Unmatched 1"},
		":": {"0 Users 4", "1 user 4", "2 c 1", "2 b 2", "3 1 1", "3 2 1", "2 a 1", "3 1 1", "0 Nothing 0", "0 Unmatched 1"},
	} {
		tree := groupedTree(separator)
		open := map[string]bool{tree.root.children[0].id: true}
		for id := range tree.folders {
			open[id] = open[id] || separator != ""
		}
		delete(open, tree.root.children[2].id)
		var got []string
		for _, row := range tree.rows(open, true) {
			got = append(got, fmt.Sprintf("%d %s %d", row.depth, row.label, row.node.count))
		}
		if !slices.Equal(got, want) {
			t.Errorf("%q: %q", separator, got)
		}
	}
}

func TestAnUnusedGroupOfTheOthersDoesNotShow(t *testing.T) {
	tree := newKeyTree("")
	tree.group(compileGroups([]groupRule{{ID: "a", Name: "All", Enabled: true, Includes: []string{"*"}}}))
	tree.add(testKeys("a")[0])
	if rows := tree.rows(nil, false); len(rows) != 1 {
		t.Errorf("%d rows", len(rows))
	}
}

func TestRulesThatCannotBeStoredAreRefused(t *testing.T) {
	good := groupRule{ID: "a", Name: " A ", Includes: []string{"*"}}
	if saved, err := (redisGrouping{Rules: []groupRule{good}}).checked(); err != nil || saved.Rules[0].Name != "A" {
		t.Error(saved, err)
	}
	for name, rules := range map[string][]groupRule{
		"twice":    {good, good},
		"no name":  {{ID: "a", Name: " ", Includes: []string{"*"}}},
		"no rule":  {{ID: "a", Name: "A"}},
		"too long": {{ID: "a", Name: "A", Includes: []string{string(make([]byte, 1025))}}},
	} {
		if _, err := (redisGrouping{Rules: rules}).checked(); err == nil {
			t.Error(name)
		}
	}
}
