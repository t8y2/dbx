package main

import (
	"encoding/json"
	"os"
	"slices"
	"testing"
)

// Presses at random on the pages of a collection. DBX_VIVA_MONGO names the file of a
// connection to a server whose content is of no use: this changes and deletes it.
func TestRandomPressesOnDocuments(t *testing.T) {
	library, file := os.Getenv("DBX_VIVA_LIBRARY"), os.Getenv("DBX_VIVA_MONGO")
	if library == "" || file == "" {
		t.Skip("DBX_VIVA_LIBRARY or DBX_VIVA_MONGO is not set")
	}
	before := []bool{onMac, ownTitlebar}
	defer func() { onMac, ownTitlebar = before[0], before[1] }()
	defer applyTheme(false)
	defer func(p preferences) { prefs = p }(prefs)
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	connections, summaries, err := parseConnections(data)
	if err != nil {
		t.Fatal(err)
	}
	for seed := range uint64(88) {
		alive := pressAtRandom(t, library, seed, connections, func(w *workspace) {
			w.connections = append([]connection{}, summaries...)
			prefs.DocumentView = []string{"document", tableDocuments}[seed%2]
			at := target{ConnectionID: summaries[0].ID, Database: "rsdb"}
			name := []string{"a", "missing"}[seed/2%2]
			if seed >= 70 {
				if w.openBuckets(at); seed%3 > 0 {
					w.openBucket(at, "files")
				}
				return
			}
			if seed >= 40 {
				w.mongoFormAtRandom(seed, objectRequest{target: at, Name: name, Kind: collectionKind, TableType: "TABLE"}, file)
				return
			}
			if seed%4 == 3 {
				w.openQuery("Shell", at, "db.a.find({n: {$gt: 1}}).limit(5)\n// note\ndb.a.deleteMany({})\ndb.a.nope()").execute("db.a.find()")
				return
			}
			w.openDocuments(objectRequest{target: at, Name: name, Kind: collectionKind, TableType: "TABLE"}, false)
		})
		if !alive {
			return
		}
	}
}

// mongoFormAtRandom opens one of the dialogs of a database or a collection. A file is read as
// documents and as a dump, which it is not.
func (w *workspace) mongoFormAtRandom(seed uint64, object objectRequest, file string) {
	switch seed % 6 {
	case 0:
		w.createCollection(object.target)
	case 1:
		w.manageMongoIndexes(object)
	case 2:
		w.createMongoIndex(object)
	case 3:
		w.importDocuments(object)
		w.mongo.reading.path, w.mongo.reading.format = file, "json"
	case 4:
		w.dumpMongo(object.target, false)
		w.mongo.dump.path = "/nowhere/at/all"
	default:
		w.dumpMongo(object.target, true)
		w.mongo.dump.path = file
	}
}

func TestDocumentsAreKeptBetweenRuns(t *testing.T) {
	w := &workspace{}
	page := newDocumentsPage(w, objectRequest{target: target{ConnectionID: "m", Database: "shop"}, Name: "orders", Kind: collectionKind, TableType: "VIEW"})
	page.find.set(`{ a: 1 }`)
	page.filters, page.view = false, documentGrid
	data, _ := json.Marshal(saveTab(page))
	var saved savedTab
	if err := json.Unmarshal(data, &saved); err != nil {
		t.Fatal(err)
	}
	again, ok := w.reopen(saved).(*documentsPage)
	if !ok || again.object != page.object || again.typed() != page.typed() || again.view != documentGrid || again.asked {
		t.Errorf("the tab comes back as %+v", again)
	}
}

func TestGridFSIsKeptBetweenRuns(t *testing.T) {
	w := &workspace{}
	page := newBucketPage(w, target{ConnectionID: "m", Database: "shop"}, "photos")
	page.find, page.order, page.page = `{length: 5}`, `{"filename":1}`, 2
	page.filter.add("filename")
	page.filter.rules[0].Value = "a"
	page.filter.applied = page.filter.kept()
	again := func(page tabPage) tabPage {
		data, _ := json.Marshal(saveTab(page))
		var saved savedTab
		if err := json.Unmarshal(data, &saved); err != nil {
			t.Fatal(err)
		}
		return w.reopen(saved)
	}
	back, ok := again(page).(*bucketPage)
	if !ok || back.bucket != "photos" || back.at != page.at || back.page != 2 || back.order != page.order {
		t.Fatalf("the bucket comes back as %+v", back)
	}
	was, _ := json.Marshal(page.query())
	if now, _ := json.Marshal(back.query()); string(now) != string(was) || back.filter.rules[0].Value != "a" {
		t.Errorf("the conditions come back as %s", now)
	}
	if list, ok := again(&bucketsPage{storedPage: storedPage{serverPage: w.serverPage(page.at), find: "ph"}}).(*bucketsPage); !ok || list.find != "ph" {
		t.Errorf("the buckets come back as %+v", list)
	}
}

func TestSizesInGridFS(t *testing.T) {
	for size, want := range map[int64]string{0: "0 B", 1023: "1023 B", 1536: "1.5 KB", 700019: "684 KB", 5 << 20: "5.0 MB", 40 << 20: "40 MB", 3 << 40: "3072.0 GB"} {
		if got := gridFSSize(size); got != want {
			t.Errorf("%d is %s, want %s", size, got, want)
		}
	}
}

func TestDraftsOfDocuments(t *testing.T) {
	set := resultSet{result: queryResult{Columns: []string{"_id", "a", "b"}, Rows: [][]value{
		{{kind: textValue, text: "x"}, {kind: numberValue, text: "1"}, {kind: jsonValue, text: `{"c":1}`, shown: `{"c": 1}`}},
	}}}
	page := &documentsPage{rows: &queryTab{}}
	page.rows.results.results = []*statementResult{{statementRun: statementRun{result: set.result}}}
	set.describe(page.source())
	if set.canEdit(at(0, 0)) || !set.canEdit(at(0, 1)) {
		t.Error("only the _id of a stored document is given")
	}
	set.commit(area(0, 1, 0, 1), "7")
	set.clear(area(0, 2, 0, 2))
	set.clone([]int{0})
	set.commit(area(1, 1, 1, 1), "2")
	changes := mongoDrafts(&set, "t", mongoSource{})
	got, _ := json.Marshal(struct{ Cells, Added any }{changes.Cells, changes.Added})
	want := `{"Cells":[{"row":0,"column":1,"value":7},{"row":0,"column":2,"value":null}],"Added":[{"values":["x",2,null],"copyOf":0,"edited":[1,2]}]}`
	if string(got) != want {
		t.Errorf("the drafts are %s", got)
	}
}

// typeInto types keys, of which "<" is Backspace, as the field sees them one at a time.
func typeInto(text string, from, to int, keys string) string {
	now := []rune(text)
	for _, key := range keys {
		was := now
		if key == '<' {
			from = max(from-1, 0)
			now = slices.Concat(was[:from], was[to:])
		} else {
			now = slices.Concat(was[:from], []rune{key}, was[to:])
			from++
		}
		to = from
		if closed, start, end, ok := closeTyped(was, now, from); ok {
			now, from, to = []rune(closed), start, end
		}
	}
	return string(now)
}

func TestTypingIntoADocumentField(t *testing.T) {
	for _, test := range []struct {
		text     string
		from, to int
		keys     string
		want     string
	}{
		{"", 0, 0, `{"customer.city": "Lyon"}`, `{"customer.city": "Lyon"}`},
		{"", 0, 0, `{"customer.city": "Lyon"`, `{"customer.city": "Lyon"}`},
		{"{}", 0, 2, `{"total":-1`, `{"total":-1}`},
		{"", 0, 0, `{a: {$in: [1, 2]}}`, `{a: {$in: [1, 2]}}`},
		{"", 0, 0, `{a: ObjectId("1")`, `{a: ObjectId("1")}`},
		{"", 0, 0, `{"<`, `{}`},
		{"", 0, 0, `{"a{b'c"`, `{"a{b'c"}`},
		{"{a}", 1, 1, `"`, `{"a}`},
		{"{ab}", 2, 2, `'`, `{a'b}`},
		{"{a: 1}", 4, 5, `[`, `{a: [1]}`},
	} {
		if got := typeInto(test.text, test.from, test.to, test.keys); got != test.want {
			t.Errorf("%s typed into %s gives %s, want %s", test.keys, test.text, got, test.want)
		}
	}
}

func TestLinesOfADocumentField(t *testing.T) {
	for _, test := range []struct {
		text    string
		columns int
		want    int
	}{{"", 10, 1}, {"{}", 0, 1}, {"{\n  a: 1\n}", 20, 3}, {"aaaa bbbb cccc", 9, 2}, {"aaaaaaaaaaaa", 5, 3}, {"aa bbbbbbb", 5, 3}} {
		if got := wrappedLines(test.text, test.columns); got != test.want {
			t.Errorf("%q takes %d lines of %d, want %d", test.text, got, test.columns, test.want)
		}
	}
}

func TestResultsOfTheShell(t *testing.T) {
	w := &workspace{connections: []connection{{ID: "m", DatabaseType: "mongodb"}}}
	tab := newQueryTab(w, 1, "Shell", target{ConnectionID: "m", Database: "shop"})
	if !tab.language().slashComments {
		t.Error("the shell has no comments of its own")
	}
	if tab.mongo.sql = true; tab.language().slashComments {
		t.Error("SQL has the comments of the shell")
	}
	runs := []statementRun{}
	err := json.Unmarshal([]byte(`[{"sql":"use live","query":{"columns":["database"],"rows":[["live"]]},"cells":[],"database":"shop"},
		{"sql":"db.a.nope()","error":"no such method","cells":[],"database":"live"},
		{"sql":"db.a.find()","countSql":"db.a.find()","query":{"columns":["_id","o"],"rows":[]},"cells":[[1,{"text":"{\"k\":1}","shown":"{\"k\": 1}","json":true}]],
		 "database":"live","total":240,"exact":false,"documents":{"database":"other","collection":"a","documents":[{}],"typed":null}}]`), &runs)
	if err != nil {
		t.Fatal(err)
	}
	reply := queryPageReply{}
	for i := range runs {
		if err := runs[i].read(); err != nil {
			t.Fatal(err)
		}
	}
	if reply.Statements = runs; reply.anyFailure() == nil || firstShown(runs) != 0 {
		t.Error("a command that fails is not told, or shown before one that did not")
	}
	tab.results.size = 1
	tab.results.show(tab.at, "", reply)
	found := tab.results.results[2]
	if found.at.Database != "live" || found.estimate != 240 || found.counted || found.result.Rows[0][1].shown != `{"k": 1}` {
		t.Errorf("the documents are %+v of %+v", found.result, found.at)
	}
	source, _ := found.describe(nil)
	found.grid.describe(source)
	if set := &found.grid.set; !set.editable || set.canEdit(at(0, 0)) || !set.canEdit(at(0, 1)) {
		t.Error("the documents cannot be changed")
	}
	if change, ok := tab.results.documentChanges(found); !ok || change.Database != "other" || change.Name != "a" {
		t.Errorf("the changes go to %+v", change.target)
	}
}
