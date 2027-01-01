package main

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestAutoMap(t *testing.T) {
	targets := []string{"id", "Full Name", "note"}
	for _, test := range []struct {
		sources    []string
		headerless bool
		want       []string
	}{
		{[]string{"note", "id", "other"}, false, []string{"note", "id", ""}},
		{[]string{"full_name", "ID"}, false, []string{"Full Name", "id"}},
		{[]string{"a", "b", "c", "d"}, false, []string{"id", "Full Name", "note", ""}}, // no name fits
		{[]string{"note"}, true, []string{"id"}},
	} {
		if got := autoMap(test.sources, targets, test.headerless); !slices.Equal(got, test.want) {
			t.Errorf("autoMap(%q, %v) = %q, want %q", test.sources, test.headerless, got, test.want)
		}
	}
}

func TestMappingError(t *testing.T) {
	number, none := "BIGINT", " "
	for want, mappings := range map[string][]columnMapping{
		"No columns mapped for import":           nil,
		"":                                       {{"a", "x", nil}, {"b", "y", &number}},
		"Target column mapped more than once: X": {{"a", "x", nil}, {"b", "X", nil}},
		"Target data type cannot be empty: y":    {{"b", "y", &none}},
	} {
		if got := mappingError(mappings); got != want {
			t.Errorf("mappingError(%v) = %q, want %q", mappings, got, want)
		}
	}
}

func TestNeededColumns(t *testing.T) {
	column := func(name string, change func(*treeColumn)) treeColumn {
		column := treeColumn{tableColumn: tableColumn{Name: name}}
		if change != nil {
			change(&column)
		}
		return column
	}
	columns := []treeColumn{
		column("mapped", nil), column("needed", nil),
		column("nullable", func(c *treeColumn) { c.Nullable = true }),
		column("filled", func(c *treeColumn) { c.Default = "0" }),
		column("counted", func(c *treeColumn) { c.Extra = "auto_increment" }),
	}
	if got := neededColumns(columns, []columnMapping{{Source: "a", Target: "MAPPED"}}); !slices.Equal(got, []string{"needed"}) {
		t.Errorf("neededColumns = %q", got)
	}
}

func TestImportShare(t *testing.T) {
	for want, progress := range map[float32]importProgress{
		0:     {Phase: "preparing"},
		0.05:  {Phase: "detectingEncoding", Read: 1, Size: 2},
		0.545: {Phase: "writing", Rows: 1, Total: 2, Exact: true},
		0.99:  {Phase: "finalizing", Read: 2, Size: 2},
		0.25:  {Phase: "reading", Read: 1, Size: 4},
	} {
		if got := progress.share(); max(got-want, want-got) > 0.001 {
			t.Errorf("share of %+v = %v, want %v", progress, got, want)
		}
	}
}

func TestPreviewText(t *testing.T) {
	for value, want := range map[string]string{
		`null`: "NULL", `"null"`: "null", `12.50`: "12.50", `true`: "true", `{"a":1}`: `{"a":1}`,
		`{"$dbxSqlImportHexLiteral":"00ff"}`: "X'00ff'", `{"$dbxSqlImportExpression":"currentTimestamp"}`: "CURRENT_TIMESTAMP",
	} {
		if got, null := previewText(json.RawMessage(value)); got != want || null != (value == "null") {
			t.Errorf("previewText(%s) = %q, %v", value, got, null)
		}
	}
}

func TestTableForFile(t *testing.T) {
	for path, want := range map[string]string{"/a/my file-1.csv": "my_file_1", "/a/.csv": "imported_data", "b.tar.gz": "b.tar"} {
		if got := tableForFile(path); got != want {
			t.Errorf("tableForFile(%q) = %q, want %q", path, got, want)
		}
	}
}

func TestScriptRunKeepsEveryFailure(t *testing.T) {
	run := scriptRun{task: &backgroundTask{}, progress: scriptProgress{Total: 200}}
	run.hear(scriptProgress{Status: "running", Statement: 1, Read: 50, Total: 200})
	if run.task.share != 0.25 {
		t.Errorf("a quarter of the file is a share of %v", run.task.share)
	}
	run.hear(scriptProgress{Status: "statementFailed", Statement: 2, Failed: 1, Summary: "SELECT x", Error: "no x", Read: 200, Total: 200})
	run.hear(scriptProgress{Status: "done", Statement: 3, Succeeded: 2, Failed: 1})
	if len(run.failures) != 1 || run.failures[0].String() != "#2\nSELECT x\nno x" {
		t.Errorf("failures: %v", run.failures)
	}
	if run.task.share != 0.99 || run.task.counts != "2 succeeded, 1 failed" {
		t.Errorf("at the end: %v, %q", run.task.share, run.task.counts)
	}
}

func TestFileSize(t *testing.T) {
	for bytes, want := range map[int64]string{474: "474 B", 1536: "1.50 KB", 20480: "20.0 KB", 5 << 20: "5.00 MB", 3 << 40: "3072.0 GB"} {
		if got := fileSize(bytes); got != want {
			t.Errorf("fileSize(%d) = %q, want %q", bytes, got, want)
		}
	}
}

func TestAnImportRefreshesTheTabsOfItsTable(t *testing.T) {
	core := &recordedCore{replies: map[string]string{
		"table.open": strings.TrimSuffix(peopleSource, "}") + `,"names":[{"plain":"id"},{"plain":"name"}]}`, "table.rows": peopleReply, "editor.statements": "[]", "query.count": "2", "grid.preview": `{"statements":["UPDATE"]}`,
	}}
	w := testWorkspace()
	w.core = core.session(t)
	shop := target{ConnectionID: "a", Database: "shop", Schema: "public"}
	people := w.openTable(objectRequest{target: shop, Name: "people", Kind: tableKind}, "")
	w.openTable(objectRequest{target: shop, Name: "orders", Kind: tableKind}, "")
	w.settle()
	reads := func() int {
		count := 0
		for _, call := range core.calls {
			if call.method == "table.rows" {
				count++
			}
		}
		return count
	}
	before := reads()
	w.rowsImported(shop, "people")
	w.settle()
	if got := reads() - before; got != 1 {
		t.Fatalf("%d tabs read their rows again, want the one of the table", got)
	}
	people.table.where.set("id > 1")
	w.rowsImported(shop, "people")
	people.table.where.set("")
	people.results.current().grid.set.commit(area(0, 1, 0, 1), "Anna")
	if people.results.pending() == 0 {
		t.Fatal("the edit is not pending")
	}
	w.rowsImported(shop, "people")
	w.settle()
	if got := reads() - before; got != 1 {
		t.Error("a tab lost what the user typed")
	}
}

func TestOnlyDelimitedFilesAreDecoded(t *testing.T) {
	for _, format := range importFormats {
		options := newImportOptions(format.id)
		options.DecodeGuard = true
		if guard := options.parse("mysql").DecodeGuard; (guard != nil && *guard) != delimited(format.id) {
			t.Errorf("%s: %v", format.id, guard)
		}
	}
}
