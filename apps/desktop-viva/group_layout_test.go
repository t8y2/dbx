package main

import (
	"encoding/json"
	"strings"
	"testing"
)

// drawn is a layout in one line, with groups as their names around what is in them.
func drawn(l *connectionLayout) string {
	var draw func(entries []layoutEntry) string
	draw = func(entries []layoutEntry) string {
		var parts []string
		for _, entry := range entries {
			if entry.Type == groupEntry {
				parts = append(parts, l.group(entry.ID).Name+"("+draw(entry.Children)+")")
			} else {
				parts = append(parts, entry.ID)
			}
		}
		return strings.Join(parts, " ")
	}
	return draw(l.Order)
}

func layoutOf(t *testing.T) *connectionLayout {
	t.Helper()
	var l connectionLayout
	stored := `{"groups":[{"id":"g","name":"G","collapsed":true},{"id":"h","name":"H","collapsed":false,"color":"#ef4444"}],
		"order":[{"type":"connection","id":"a"},{"type":"group","id":"g","children":[{"type":"connection","id":"b"},
		{"type":"group","id":"h","children":[{"type":"connection","id":"c"}]}]},{"type":"connection","id":"d"}]}`
	if err := json.Unmarshal([]byte(stored), &l); err != nil {
		t.Fatal(err)
	}
	return &l
}

func TestALayoutFollowsTheConnections(t *testing.T) {
	l := layoutOf(t)
	l.Order = append(l.Order, layoutEntry{Type: connectionEntry, ID: "b"}, layoutEntry{Type: groupEntry, ID: "unknown"})
	l.reconcile([]string{"b", "c", "d", "new"})
	if got := drawn(l); got != "G(b H(c)) d new" {
		t.Error(got)
	}
}

func TestMovesInALayout(t *testing.T) {
	for _, test := range []struct {
		id, target string
		place      layoutPlace
		want       string
	}{
		{"d", "a", placeBefore, "d a G(b H(c))"},
		{"a", "d", placeAfter, "G(b H(c)) d a"},
		{"a", "h", placeInside, "G(b H(c a)) d"},
		{"h", "a", placeAfter, "a H(c) G(b) d"},
		{"g", "h", placeInside, "a G(b H(c)) d"}, // not into itself
		{"g", "c", placeBefore, "a G(b H(c)) d"},
		{"a", "d", placeInside, "a G(b H(c)) d"}, // a connection holds nothing
	} {
		l := layoutOf(t)
		l.move(test.id, test.target, test.place)
		if got := drawn(l); got != test.want {
			t.Errorf("%s to %s: %s, not %s", test.id, test.target, got, test.want)
		}
	}
}

func TestADissolvedGroupLeavesItsConnections(t *testing.T) {
	l := layoutOf(t)
	l.dissolve("g")
	if got := drawn(l); got != "a b c d" || len(l.Groups) != 0 {
		t.Error(got, l.Groups)
	}
}

func TestGroupsAreCreatedAndRevealed(t *testing.T) {
	l := layoutOf(t)
	l.create("N", "g")
	l.put("d", "h")
	if got := drawn(l); got != "a G(b H(c d) N())" || l.group("g").Collapsed {
		t.Error(got, l.Groups)
	}
	l.collapse("g", true)
	if !l.group("h").Collapsed {
		t.Error("a group in a folded one is open")
	}
	l.reveal("c")
	if l.group("g").Collapsed || l.group("h").Collapsed {
		t.Error("the groups around a connection are folded")
	}
}

func TestALayoutIsStoredAsTheWebClientDoes(t *testing.T) {
	var l connectionLayout
	old := `{"groups":[{"id":"g","name":"G","collapsed":false}],"order":[{"type":"group","id":"g","connectionIds":["a"]},{"type":"group","id":"e"}]}`
	if err := json.Unmarshal([]byte(old), &l); err != nil {
		t.Fatal(err)
	}
	stored, err := json.Marshal(l)
	want := `{"groups":[{"id":"g","name":"G","collapsed":false}],"order":[{"children":[{"id":"a","type":"connection"}],"id":"g","type":"group"},{"children":[],"id":"e","type":"group"}]}`
	if err != nil || string(stored) != want {
		t.Error(string(stored), err)
	}
}

func TestAnImportedLayoutIsMergedByTheNamesOfItsGroups(t *testing.T) {
	l := layoutOf(t)
	from := connectionLayout{
		Groups: []connectionGroup{{ID: "1", Name: "G"}, {ID: "2", Name: "New"}, {ID: "3", Name: "H", Color: "#22c55e"}},
		Order: []layoutEntry{{Type: groupEntry, ID: "1", Children: []layoutEntry{
			{Type: connectionEntry, ID: "x"}, {Type: groupEntry, ID: "2", Children: []layoutEntry{{Type: connectionEntry, ID: "a"}}},
		}}, {Type: groupEntry, ID: "3", Children: []layoutEntry{{Type: connectionEntry, ID: "y"}}}},
	}
	l.merge(from)
	if got := drawn(l); got != "G(b H(c) x New(a)) d H(y)" {
		t.Error(got)
	}
	if len(l.Groups) != 4 || l.Groups[3].Color != "#22c55e" || l.Groups[3].ID == "3" {
		t.Error(l.Groups)
	}
}
