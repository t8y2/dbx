package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
)

// fakeCore answers the tree's calls with JSON and keeps the work they are made in
// until deliver, as background does.
type fakeCore struct {
	answers map[string]string // by "method" or "method database.schema.name"
	calls   []string
	pending []func()
}

func (f *fakeCore) call(method string, params, result any) error {
	data, _ := json.Marshal(params)
	var at struct {
		Database, Schema, Name string
		Kinds                  []string
		Offset                 int
	}
	_ = json.Unmarshal(data, &at)
	key := strings.TrimRight(fmt.Sprintf("%s %s.%s.%s", method, at.Database, at.Schema, at.Name+strings.Join(at.Kinds, ",")), ".")
	f.calls = append(f.calls, key)
	if at.Offset > 0 {
		key += fmt.Sprint("+", at.Offset)
	}
	answer, ok := f.answers[key]
	if !ok {
		answer, ok = f.answers[method]
	}
	if !ok {
		return errors.New("no answer to " + key)
	}
	return json.Unmarshal([]byte(answer), result)
}

func (f *fakeCore) run(work func() func()) { f.pending = append(f.pending, work()) }

func (f *fakeCore) deliver() {
	for len(f.pending) > 0 {
		apply := f.pending[0]
		f.pending = f.pending[1:]
		apply()
	}
}

func newFakeTree() (*fakeCore, *sidebarTree) {
	core := &fakeCore{answers: map[string]string{
		"tree.profile":   `{"schemas":true,"groups":["TABLE","VIEW"],"tableGroups":["COLUMN","INDEX"]}`,
		"tree.databases": `[{"name":"dbx","default":true},{"name":"other"}]`,
		"tree.schemas":   `[{"name":"journey","comment":"west"}]`,
		"tree.objects dbx.journey.TABLE": `{"objects":[{"name":"logs","kind":"TABLE"},{"name":"logs_1","kind":"TABLE","parentName":"logs"},
			{"name":"pilgrims","kind":"TABLE","comment":"the travellers"}]}`,
		"tree.objects dbx.journey.VIEW": `{"objects":[]}`,
		"tree.columns":                  `[{"name":"id","data_type":"integer","is_primary_key":true},{"name":"name","data_type":"text","is_nullable":true}]`,
		"tree.indexes":                  `[{"name":"pk","columns":["id"],"is_unique":true,"is_primary":true},{"name":"n","columns":["name"],"is_unique":true}]`,
	}}
	tree := newSidebarTree(core.call, core.run, func() {}, func() {})
	tree.follow([]connection{{ID: "c", Name: "Server", DatabaseType: "postgres"}})
	return core, tree
}

func openPath(core *fakeCore, tree *sidebarTree, names ...string) *treeNode {
	node := tree.roots[0]
	tree.open(node, nil)
	core.deliver()
	for _, name := range names {
		i := slices.IndexFunc(node.children, func(child *treeNode) bool { return child.label == name })
		node = node.children[i]
		tree.open(node, nil)
		core.deliver()
	}
	return node
}

func show(rows []treeRow) string {
	var text strings.Builder
	for _, row := range rows {
		mark := " "
		if row.expanded {
			mark = "-"
		} else if row.node.branch() {
			mark = "+"
		}
		fmt.Fprintf(&text, "%s%s%s\n", strings.Repeat(" ", row.depth), mark, row.node.label)
	}
	return text.String()
}

func expect(t *testing.T, rows []treeRow, want string) {
	t.Helper()
	if got := show(rows); got != strings.TrimPrefix(want, "\n") {
		t.Fatalf("the tree shows\n%s\nwant%s", got, want)
	}
}

func TestTreeLoadsWhatIsOpened(t *testing.T) {
	core, tree := newFakeTree()
	none := &sidebarSearch{}
	columns := openPath(core, tree, "dbx", "journey", "Tables", "pilgrims", "Columns")
	expect(t, tree.rows(tree.roots, none, nil), `
-Server
 -dbx
  -journey
   -Tables
    +logs
    -pilgrims
     -Columns
       id (int4)
       name (text)
     +Indexes
   +Views
  +Queries
 +other
  Users & Privileges
`)
	if columns.children[0].index != primaryIndex || columns.children[1].index != uniqueIndex {
		t.Fatal("the columns do not show their indexes")
	}
	logs := columns.parent.parent.children[0]
	if partitions := logs.partitions(); partitions == nil || len(partitions.children) != 1 || partitions.children[0].label != "logs_1" {
		t.Fatal("the partition is not below its table")
	}
	views := openPath(core, tree, "dbx", "journey", "Views")
	if views.branch() || views.count() != 0 {
		t.Fatal("a group that turned out empty can still be opened")
	}
	// Closing a branch closes what is in it, and opening it again asks for nothing.
	calls := len(core.calls)
	tree.toggle(tree.roots[0])
	tree.toggle(tree.roots[0])
	core.deliver()
	expect(t, tree.rows(tree.roots, none, nil), "\n-Server\n +dbx\n +other\n  Users & Privileges\n")
	if len(core.calls) != calls {
		t.Fatalf("opening again called %v", core.calls[calls:])
	}
}

func TestTreeShowsFailuresAndTriesAgain(t *testing.T) {
	core, tree := newFakeTree()
	profile := core.answers["tree.profile"]
	delete(core.answers, "tree.profile")
	root := openPath(core, tree)
	if root.failure == "" || root.loading || root.expanded {
		t.Fatalf("after a failure the connection is %+v", root)
	}
	core.answers["tree.profile"] = profile
	if openPath(core, tree); root.failure != "" || len(root.children) != 3 {
		t.Fatalf("after another try the connection is %+v", root)
	}
}

func TestRefreshKeepsWhatIsOpen(t *testing.T) {
	core, tree := newFakeTree()
	columns := openPath(core, tree, "dbx", "journey", "Tables", "pilgrims", "Columns")
	pilgrims := columns.parent
	tables := pilgrims.parent
	core.answers["tree.objects dbx.journey.TABLE"] = `{"objects":[{"name":"added","kind":"TABLE"},{"name":"pilgrims","kind":"TABLE","comment":"new"}]}`
	core.answers["tree.columns"] = `[{"name":"id","data_type":"bigint","is_primary_key":true}]`
	tree.refresh(tree.roots[0])
	core.deliver()
	if len(tables.children) != 2 || tables.children[1] != pilgrims || pilgrims.comment != "new" {
		t.Fatalf("the tables after a refresh are %v", show(tree.rows(tree.roots, &sidebarSearch{}, nil)))
	}
	if len(columns.children) != 1 || columns.children[0].label != "id (int8)" || !columns.expanded {
		t.Fatal("the open columns were not read again")
	}
}

func TestStaleRepliesChangeNothing(t *testing.T) {
	core, tree := newFakeTree()
	core.answers["tree.disconnect"] = "null"
	root := tree.roots[0]
	tree.open(root, nil)
	tree.disconnect(root)
	core.deliver()
	if root.loaded || root.loading || len(root.children) > 0 {
		t.Fatalf("a closed connection got %v", root.children)
	}
	if tree.loads != 0 {
		t.Fatalf("%d loads are still counted", tree.loads)
	}
}

func TestConnectionsChangeWhileTheWindowIsOpen(t *testing.T) {
	core, tree := newFakeTree()
	none := &sidebarSearch{}
	openPath(core, tree)
	server := tree.roots[0]
	renamed := connection{ID: "c", Name: "Main", DatabaseType: "postgres", Color: "#ff0000"}
	if !tree.follow([]connection{{ID: "d", Name: "New"}, renamed}) || tree.follow([]connection{{ID: "d", Name: "New"}, renamed}) {
		t.Fatal("the tree does not tell a change from none")
	}
	expect(t, tree.rows(tree.roots, none, nil), "\n+New\n-Main\n +dbx\n +other\n  Users & Privileges\n")
	if tree.roots[1] != server || tree.roots[0].id == 0 {
		t.Fatal("the nodes do not keep their identity")
	}
	renamed.Host = "elsewhere"
	tree.follow([]connection{renamed})
	expect(t, tree.rows(tree.roots, none, nil), "\n+Main\n")
}

func TestEndpoints(t *testing.T) {
	for want, c := range map[string]connection{
		"db.example.org:5432": {DatabaseType: "postgres", Host: "db.example.org", Port: 5432},
		"[::1]:5432":          {DatabaseType: "postgres", Host: "::1", Port: 5432},
		"a:27017,b:27018":     {DatabaseType: "mongodb", Host: "a:27017,b:27018", Port: 27017},
		"/data/sample.db":     {DatabaseType: "sqlite", Host: "/data/sample.db"},
		"warehouse":           {DatabaseType: "snowflake", Database: "warehouse"},
	} {
		if got := c.endpoint(); got != want {
			t.Errorf("the endpoint of %+v is %q, want %q", c, got, want)
		}
	}
}

func TestPartitionsOfMySQLAreBelowTheirTable(t *testing.T) {
	core, tree := newFakeTree()
	core.answers["tree.profile"] = `{"groups":["TABLE"],"tableGroups":["COLUMN","PARTITION"]}`
	core.answers["tree.objects dbx..TABLE"] = `{"objects":[{"name":"sales","kind":"TABLE"}]}`
	core.answers["tree.partitions dbx..sales"] = `[{"name":"p1","position":1,"value":"2025","partition_type":"RANGE","partition_key":"year(sold)","estimated_rows":7},{"name":"p2","position":2,"value":"","partition_type":"","partition_key":""}]`
	partitions := openPath(core, tree, "dbx", "Tables", "sales", "Partitions")
	if partitions.count() != 2 || partitions.children[0].label != "p1 (RANGE: 2025)" || partitions.children[0].note != "~7 rows" || partitions.children[0].copyName() != "p1" || partitions.children[1].label != "p2" {
		t.Fatalf("%+v", partitions.children)
	}
}

func TestMorePagesFollowTheFirst(t *testing.T) {
	core, tree := newFakeTree()
	core.answers["tree.objects dbx.journey.TABLE"] = `{"objects":[{"name":"a","kind":"TABLE"},{"name":"a10","kind":"TABLE"}],"nextOffset":1000}`
	core.answers["tree.objects dbx.journey.TABLE+1000"] = `{"objects":[{"name":"a2","kind":"TABLE"},{"name":"a_2","kind":"TABLE"}],"nextOffset":2000}`
	tables := openPath(core, tree, "dbx", "journey", "Tables")
	if tables.count() != 2 || tables.children[2].kind != moreNode {
		t.Fatalf("the first page is %v", tables.children)
	}
	tree.loadMore(tables.children[2])
	core.deliver()
	var labels []string
	for _, child := range tables.children {
		labels = append(labels, child.label)
		if child.parent != tables || child.id == 0 {
			t.Fatalf("%s is not in the group", child.label)
		}
	}
	if got := strings.Join(labels, " "); got != "a a_2 a2 a10 Load more..." {
		t.Fatal("with the second page the group has", got)
	}
}

func TestSearchLooksIntoSchemasInUse(t *testing.T) {
	core, tree := newFakeTree()
	openPath(core, tree, "dbx")
	search := &sidebarSearch{query: "pil"}
	tree.discover()
	core.deliver()
	folded := map[*treeNode]bool{}
	expect(t, tree.rows(tree.roots, search, folded), `
-Server
 -dbx
  -journey
   -Tables
    +pilgrims
`)
	// What the search loaded does not open or count anything in the tree itself.
	expect(t, tree.rows(tree.roots, &sidebarSearch{}, nil), "\n-Server\n -dbx\n  +journey\n  +Queries\n +other\n  Users & Privileges\n")
	folded[tree.roots[0].children[0]] = true
	expect(t, tree.rows(tree.roots, search, folded), "\n-Server\n +dbx\n")
	// A comment counts, and only what open branches show when that is asked for.
	expect(t, tree.rows(tree.roots, &sidebarSearch{query: "travel", expanded: true}, nil), "\n")
	search.query = "travel"
	if rows := tree.rows(tree.roots, search, nil); rows[len(rows)-1].node.label != "pilgrims" {
		t.Fatalf("a comment finds\n%s", show(rows))
	}
}

func TestMatchScore(t *testing.T) {
	for _, test := range []struct {
		name, query string
		mode        matchMode
		score       int
	}{
		{"pilgrims", "Pilgrims", fuzzyMatch, 100},
		{"pilgrims", "pil", fuzzyMatch, 90},
		{"v_pilgrim", "pil", fuzzyMatch, 80},
		{"camelCaseTable", "case", fuzzyMatch, 80},
		{"pilgrims", "grim", fuzzyMatch, 70},
		{"user_order_item", "uoi", fuzzyMatch, 60},
		{"del_order", "delo", fuzzyMatch, 65},
		{"system_exception_log", "exclog", fuzzyMatch, 50},
		{"order1001", "101", fuzzyMatch, 40},
		{"sys_role_data_scope", "roles", fuzzyMatch, 0},
		{"order1001", "101", containedMatch, 0},
		{"pilgrims", "grim", containedMatch, 70},
		{"pilgrims", "pil", exactMatch, 0},
		{"pilgrims", "xyz", fuzzyMatch, 0},
	} {
		if score := matchScore(test.name, test.query, test.mode); score != test.score {
			t.Errorf("%q in %q scores %d, want %d", test.query, test.name, score, test.score)
		}
	}
}

func TestRegularExpressions(t *testing.T) {
	search := sidebarSearch{query: "^p.*S$", regex: true}
	if !search.compile() || search.score("pilgrims") == 0 || search.score("realms") > 0 || search.mark("pilgrims") != "pilgrims" {
		t.Fatal("a regular expression does not match as it should")
	}
	search.query = "("
	if search.compile() || search.score("(") > 0 {
		t.Fatal("a broken regular expression finds something")
	}
}

func TestStickyRows(t *testing.T) {
	core, tree := newFakeTree()
	openPath(core, tree, "dbx", "journey", "Tables", "pilgrims", "Columns")
	rows := tree.rows(tree.roots, &sidebarSearch{}, nil)
	for _, test := range []struct {
		scroll float32
		want   []stickyRow
	}{
		{0, nil},
		{10, []stickyRow{{1, treeRowHeight}, {0, 0}}}, // dbx is under the connection already
		{100, []stickyRow{{2, treeRowHeight}, {0, 0}}},
		// "other" is the last row and pushes the schema out.
		{treeRowHeight*11 - 40, []stickyRow{{2, 40 - treeRowHeight}, {0, 0}}},
	} {
		if got := stickyRows(rows, test.scroll); !slices.Equal(got, test.want) {
			t.Errorf("scrolled by %v the rows %v stay, want %v", test.scroll, got, test.want)
		}
	}
}

func TestNamesOfNodes(t *testing.T) {
	core, tree := newFakeTree()
	columns := openPath(core, tree, "dbx", "journey", "Tables", "pilgrims", "Columns")
	if name := columns.children[1].copyName(); name != "name" {
		t.Errorf("a column copies as %q", name)
	}
	if name := columns.copyName(); name != "pilgrims" {
		t.Errorf("the columns copy as %q", name)
	}
	if path := columns.parent.path(); path != "Server.dbx.journey.pilgrims" {
		t.Errorf("the path of a table is %q", path)
	}
}

func TestLogos(t *testing.T) {
	for _, name := range []string{"postgres", "sqlite", "cloudflare-d1", "oceanbase-oracle", "oracle_10g", "spark"} {
		if logo(name, true) == nil {
			t.Errorf("%s has no logo", name)
		}
	}
	for _, name := range logoNames {
		if readLogo(logoKey{name, false}) == nil {
			t.Errorf("the logo %s is missing", name)
		}
	}
	if logo("nothing", true) != nil {
		t.Error("an unknown type has a logo")
	}
}

func TestTheSchemasOfADuckDBFileAreAtTheTop(t *testing.T) {
	core, tree := newFakeTree()
	core.answers["tree.schemas"] = `[{"name":"hr"},{"name":"main"}]`
	nodes, err := tree.fetchDuckDB(target{ConnectionID: "c"}, []treeDatabase{{Name: "main"}, {Name: "attached"}})
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, node := range nodes {
		got = append(got, fmt.Sprintf("%s %t %s.%s", node.label, node.kind == schemaNode, node.at.Database, node.at.Schema))
	}
	if want := []string{"hr true main.hr", "main true main.main", "attached false attached."}; !slices.Equal(got, want) {
		t.Errorf("the nodes are %q, want %q", got, want)
	}
}
