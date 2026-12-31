package main

import (
	"strings"
	"testing"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"
)

func TestBytesAreShownAsTextOrBySize(t *testing.T) {

	for _, c := range []struct{ typeName, database, value, want string }{
		{"varbinary(64)", "mysql", "0x68c3a9", "hé"},
		{"binary(8)", "mysql", "0x6869000000000000", "hi"},
		{"varbinary(64)", "mysql", "0xff00", "VARBINARY [2 bytes]"},
		{"blob", "mysql", "0x6869", "hi"},
		{"blob", "sqlite", "0x6869", "BLOB [2 bytes]"}, // it is edited as hexadecimal there
		{"longblob", "mysql", "0x" + strings.Repeat("00", 1536), "BLOB [1.5 KB]"},
		{"longblob", "mysql", "0xffd8...", "BLOB [...]"},
		{"bytea", "postgres", `\x6869`, "hi"},
		{"raw(16)", "oracle", "0x00ff", "0x00ff"},
		{"varbinary(64)", "mysql", "plain", ""},
	} {
		if got, _ := binaryText(c.typeName, c.database)(text(c.value)); got != c.want && c.want != "" {
			t.Errorf("%s of %s: %.40s is shown as %q, want %q", c.typeName, c.database, c.value, got, c.want)
		}
	}
	if byteSize(1<<20-1) != "1.0 MB" || byteSize(20<<10) != "20 KB" {
		t.Error(byteSize(1<<20-1), byteSize(20<<10))
	}
	id := text("0x6ccd780cbaba102695645b8c656024db")
	for kind, want := range map[formatKind]string{
		hexFormat: id.text, uuidFormat: "6ccd780c-baba-1026-9564-5b8c656024db", swappedUUIDFormat: "baba1026-780c-6ccd-9564-5b8c656024db",
	} {
		if got, _ := (&columnFormat{Kind: kind}).compile()(id); got != want {
			t.Errorf("%s: %s", kind, got)
		}
	}
}

func TestBytesAreEditedAsTheTextTheyAre(t *testing.T) {
	view := resultGrid{databaseType: "mysql"}
	view.show(queryResult{Columns: []string{"id", "token"}, Rows: [][]value{
		{{kind: numberValue, text: "1"}, {kind: textValue, text: "0x6869"}},
		{{kind: numberValue, text: "2"}, {kind: textValue, text: "0xff"}},
	}})
	set := &view.set
	set.table = []*tableColumn{{Name: "id", DataType: "int"}, {Name: "token", DataType: "varbinary(20)"}}
	set.editable = true
	if got := set.editText(at(0, 1)); got != "hi" {
		t.Fatalf("the editor has %q", got)
	}
	set.commit(area(0, 1, 0, 1), "hi")
	if set.pending() != 0 {
		t.Fatal("closing the editor changed the value")
	}
	set.commit(area(0, 1, 0, 1), "0x1")
	set.commit(area(1, 1, 1, 1), "0xfe")
	if a, b := set.at(at(0, 1)).text, set.at(at(1, 1)).text; a != "0x307831" || b != "0xfe" {
		t.Fatal(a, b)
	}
}

func TestTextForABlobOfOracleBecomesHexadecimal(t *testing.T) {
	w := &workspace{connections: []connection{{ID: "o", DatabaseType: "oracle"}}}
	tab := w.newTab("", target{ConnectionID: "o"}, "")
	p := &tab.results
	shown := &statementResult{}
	shown.grid.pane, shown.grid.databaseType = p, "oracle"
	shown.grid.show(queryResult{Columns: []string{"photo"}, Rows: [][]value{{{}}}})
	p.results = []*statementResult{shown}
	set := &shown.grid.set
	set.table, set.editable = []*tableColumn{{Name: "photo", DataType: "BLOB"}}, true
	set.source = &resultTable{Name: "pictures"}
	shown.grid.grid.Selection.Select(at(0, 0))
	p.detail.open, p.detail.editor = true, true
	page := ui.NewPage(ui.PageConfig{View: func() {
		shown.grid.declare().Height(200).FillWidth()
		p.detail.declare(p, shown)
	}})
	canvas := &gfx.Canvas{}
	driver, err := app.NewDriver(desktop.Configure(page, app.Config{Width: 900, Height: 600}), canvas)
	if err != nil {
		t.Fatal(err)
	}
	defer driver.Close()
	press := func(label string) {
		t.Helper()
		for _, hit := range canvas.Hits() {
			if hit.Label == label {
				if err := driver.Click(hit.Bounds.X+hit.Bounds.Width/2, hit.Bounds.Y+hit.Bounds.Height/2); err != nil {
					t.Fatal(err)
				}
				return
			}
		}
		t.Fatalf("%s is not shown", label)
	}
	press("Value Editor") // the tab, and then the field below it
	for _, hit := range canvas.Hits() {
		if hit.Label == "Value Editor" && hit.Bounds.Height > 40 {
			_ = driver.Click(hit.Bounds.X+20, hit.Bounds.Y+20)
		}
	}
	if err := driver.Type("hé"); err != nil {
		t.Fatal(err)
	}
	press("UTF-8 text to hex")
	if got := set.at(at(0, 0)); got != text("0x68c3a9") {
		t.Fatalf("the cell has %+v", got)
	}
}
