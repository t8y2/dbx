package main

import (
	"encoding/json"
	"testing"
)

func arrangedSidebar(t *testing.T) (*sidebar, *fakeCore) {
	core, tree := newFakeTree()
	core.answers["tree.databases"] = `[{"name":"a","default":true,"pinned":true},{"name":"b"},{"name":"c"},{"name":"d"}]`
	s := &sidebar{workspace: &workspace{connections: tree.known}, contents: tree}
	tree.below = s.below
	openPath(core, tree)
	return s, core
}

func (s *sidebar) arrangedRows() []treeRow { return s.contents.appendRows(nil, s.contents.roots, 0) }

func TestPinnedNodesComeFirst(t *testing.T) {
	s, _ := arrangedSidebar(t)
	// The second is as the web client writes one, with its own name for the row.
	s.groups.pins = []string{
		pinned{connection: "c", database: "d", kind: "database", name: "d"}.key(),
		`c:pin:v2:%5B%22c%22%2C%22%22%2C%22%22%2C%22database%22%2C%22c%22%2C%22%22%2C%22c%3Ac%3Aelse%22%5D`,
		"a group",
	}
	expect(t, s.arrangedRows(), `
-Server
 +a
 +d
 +c
 +b
  Users & Privileges
`)
	if d := s.contents.roots[0].children[3]; !s.isPinned(d) || s.isPinned(s.contents.roots[0].children[1]) {
		t.Error("the wrong databases are pinned")
	}
}

func TestPinsAreWrittenAsTheWebClientReadsThem(t *testing.T) {
	pin := pinned{connection: "c", database: "shop", kind: "mongo-collection", name: "a b<é+"}
	const want = `c:pin:v2:%5B%22shop%22%2C%22%22%2C%22%22%2C%22mongo-collection%22%2C%22a%20b%3C%C3%A9%2B%22%2C%22%22%2C%22c%3Ashop%3Aa%20b%3C%C3%A9%2B%22%5D`
	if pin.key() != want {
		t.Errorf("the pin is %s", pin.key())
	}
	if read, ok := readPin(want); !ok || read != pin {
		t.Errorf("it is read as %+v", read)
	}
	for _, other := range []string{"c", "c:pin:v2:%5B%5D", "c:pin:v2:%"} {
		if _, ok := readPin(other); ok {
			t.Errorf("%s is no pin of a node", other)
		}
	}
}

func TestDatabasesAreShownInTheirGroups(t *testing.T) {
	s, _ := arrangedSidebar(t)
	const layout = `{"enabled":true,"version":1,"groups":[{"id":"g","name":"Lab","collapsed":false},{"id":"h","name":"Deep","collapsed":true}],` +
		`"order":[{"type":"table","name":"c","rowType":"database"},{"type":"group","id":"g","children":[{"type":"table","name":"b","rowType":"database"},` +
		`{"type":"table","name":"gone","rowType":"database"},{"type":"group","id":"h","children":[{"type":"table","name":"d","rowType":"database"}]}]}]}`
	var stored storedDatabaseGroups
	if err := json.Unmarshal([]byte(layout), &stored); err != nil {
		t.Fatal(err)
	}
	g := stored.groups()
	if again, _ := json.Marshal(g.stored("database")); string(again) != layout {
		t.Errorf("the groups are stored as %s", again)
	}
	s.arrangement.databases = map[string]*databaseGroups{"c": g}
	expect(t, s.arrangedRows(), `
-Server
 +c
 -Lab
  +b
  +Deep
 +a
  Users & Privileges
`)
	lab := s.arrangedRows()[2].node
	s.revealDatabase(target{ConnectionID: "c", Database: "d"})
	g.dissolve("g")
	expect(t, s.arrangedRows(), `
-Server
 +c
 +b
 +d
 +a
  Users & Privileges
`)
	g.put("a", g.create("New", ""))
	if s.arrangedRows()[4].node == lab {
		t.Error("another group has the node of one that is gone")
	}
	g.hidden = true
	expect(t, s.arrangedRows(), `
-Server
 +a
 +b
 +c
 +d
  Users & Privileges
`)
}
