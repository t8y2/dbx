package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/vivaui/viva/ui"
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
	s.arrangement.groups = map[string]*databaseGroups{groupScope{at: target{ConnectionID: "c"}}.key(): g}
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

func TestTablesAreShownInTheirGroups(t *testing.T) {
	at := target{ConnectionID: "c", Database: "shop", Schema: "s"}
	tables := &treeNode{kind: groupNode, of: tableKind, label: "Tables", at: at}
	tables.adopt(append(objectNodes(at, []treeObject{{Name: "a", Kind: tableKind}, {Name: "b", Kind: tableKind}, {Name: "c", Kind: tableKind}, {Name: "b_1", Kind: tableKind, ParentName: "b"}}), &treeNode{kind: moreNode, label: "Load more..."}))
	s := &sidebar{contents: &sidebarTree{}}
	scope, ok := tables.children[1].scopeOf()
	if !ok || scope.key() != "c\x00\x00\x00shop\x00s" {
		t.Errorf("the tables are grouped under %q", scope.key())
	}
	if _, ok := tables.children[1].partitions().children[0].scopeOf(); ok {
		t.Error("a partition goes into no group")
	}
	if key := (groupScope{at, viewKind}).key(); key != "c\x00\x00\x00shop\x00s\x00views" {
		t.Errorf("views are grouped under %q", key)
	}
	g := s.groupsIn(scope)
	g.Order = []layoutEntry{{Type: connectionEntry, ID: "c"}} // moved out of a group once
	g.put("b", g.create("Boats", ""))
	labels := func() (labels string) {
		for _, row := range s.below(tables) {
			labels += row.label + " "
		}
		return labels
	}
	if got := labels(); got != "Boats a c Load more... " {
		t.Errorf("got %s", got)
	}
	if stored := g.stored("table"); stored.Order[1].Children[0].Name != "b" || stored.Order[1].Children[0].RowType != "table" {
		t.Errorf("stored as %+v", stored)
	}
	g.hidden = true
	if got := labels(); got != "a b c Load more... " {
		t.Errorf("got %s", got)
	}
}

func TestDatabasesAreDraggedBetweenGroups(t *testing.T) {
	s, _ := arrangedSidebar(t)
	s.workspace.core = (&recordedCore{replies: map[string]string{"groups.saveDatabases": "null"}}).session(t)
	connection := s.contents.roots[0]
	scope, _ := connection.scopeOf()
	g := s.groupsIn(scope)
	*g = databaseGroups{}
	group := g.create("Old", "")
	rows := func() string {
		var names []string
		for _, row := range s.arrangedRows() {
			if row.node.kind == databaseNode || row.node.kind == databaseGroupNode {
				names = append(names, strings.Repeat(">", row.depth)+row.node.label)
			}
		}
		return strings.Join(names, " ")
	}
	node := func(name string) *treeNode {
		for _, row := range s.arrangedRows() {
			if row.node.label == name {
				return row.node
			}
		}
		t.Fatalf("no %s in %s", name, rows())
		return nil
	}
	start := rows()
	into := node("Old")
	databases := []*treeNode{}
	for _, child := range connection.children {
		if child.kind == databaseNode {
			databases = append(databases, child)
		}
	}
	first, second := databases[0], databases[1]
	if !s.regroups(first, into, ui.TreeDropInside) || s.regroups(into, first, ui.TreeDropAfter) || s.regroups(first, first, ui.TreeDropAfter) || s.regroups(first, second, ui.TreeDropInside) {
		t.Fatal("the wrong places take a database", start)
	}
	s.regroup(first, into, ui.TreeDropInside)
	s.regroup(second, first, ui.TreeDropBefore)
	if inside := strings.Join(g.connections(group), " "); inside != second.label+" "+first.label {
		t.Fatalf("in the group: %q, rows %s", inside, rows())
	}
	s.regroup(first, connection, ui.TreeDropInside)
	s.regroup(second, into, ui.TreeDropBefore)
	if len(g.connections(group)) != 0 {
		t.Fatalf("still in the group: %v", g.connections(group))
	}
	if g.hidden = true; s.regroups(first, into, ui.TreeDropInside) {
		t.Fatal("hidden groups take a database")
	}
}
