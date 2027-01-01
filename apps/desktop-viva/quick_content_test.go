package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"
)

func TestMatchesAreKeptByFile(t *testing.T) {
	found := groupByFile([]fileMatch{{Path: "b", Line: 3}, {Path: "a", Line: 2}, {Path: "b", Line: 1}, {Path: "a", Line: 0}})
	var order []string
	for _, match := range found {
		order = append(order, match.Path+string(rune('0'+match.Line)))
	}
	if !slices.Equal(order, []string{"b1", "b3", "a0", "a2"}) {
		t.Error(order)
	}
}

func TestAPlaceOfAFileIsFoundByLineAndCharacter(t *testing.T) {
	text := "SELECT 1;\r\n-- 朝圣 pilgrims\nFROM t"
	for _, test := range []struct {
		line, column int
		rest         string
	}{
		{1, 1, "SELECT"}, {2, 7, "pilgrims"}, {3, 6, "t"}, {1, 99, "\r\n"}, {9, 1, ""},
	} {
		at := matchOffset(text, test.line, test.column)
		if rest := text[at:]; len(rest) < len(test.rest) || rest[:len(test.rest)] != test.rest || test.rest == "" && rest != "" {
			t.Errorf("%d:%d is %q", test.line, test.column, rest)
		}
	}
}

func TestALineShowsWhatItMatched(t *testing.T) {
	before, found, after := matchParts(&fileMatch{Line: 4, Column: 11, Match: "名字", Text: "\t  SELECT 名字, id"})
	if before != "SELECT " || found != "名字" || after != ", id" {
		t.Errorf("%q %q %q", before, found, after)
	}
	long := "x = '012345678901234567890123456789012345678901234567890123456789' AND needle"
	if before, found, _ := matchParts(&fileMatch{Line: 1, Column: 72, Match: "needle", Text: long}); len([]rune(before)) != 41 || found != "needle" {
		t.Errorf("%q %q", before, found)
	}
	// Only the name has it.
	before, found, after = matchParts(&fileMatch{Column: 3, Match: "port", Name: "report.sql", Text: "report.sql"})
	if before != "re" || found != "port" || after != ".sql" {
		t.Errorf("%q %q %q", before, found, after)
	}
}

func TestAMatchOpensItsFileAtItsPlace(t *testing.T) {
	path := filepath.Join(t.TempDir(), "report.sql")
	if err := os.WriteFile(path, []byte("SELECT *\nFROM pilgrims;\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	w := &workspace{}
	match := fileMatch{Path: path, Name: "report.sql", Line: 2, Column: 6}
	w.openMatch(match)
	w.background.pending.Wait()
	w.background.apply()
	tab := w.tab()
	if tab == nil || tab.editor.path != path || tab.title != "report.sql" {
		t.Fatal("no tab of the file")
	}
	if caret := tab.editor.selection(); caret.Start != 14 || caret.End != 14 {
		t.Error(caret)
	}
	match.Line, match.Column = 1, 1
	w.openMatch(match)
	if len(w.tabs) != 1 || w.tab().editor.selection().Start != 0 {
		t.Error("a second tab of the file, or the caret stays", len(w.tabs))
	}
}

func TestEveryStateOfTheContentSearchIsDrawn(t *testing.T) {
	path := filepath.Join(t.TempDir(), "report.sql")
	if err := os.WriteFile(path, []byte("SELECT *\nFROM pilgrims;\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	w := testWorkspace()
	page := ui.NewPage(ui.PageConfig{Theme: &controls, View: func() {
		w.background.apply()
		w.quick.declare(w)
	}})
	driver, err := app.NewDriver(desktop.Configure(page, app.Config{Width: 1400, Height: 780}), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer driver.Close()
	paint := func(state string) {
		for range 3 {
			w.background.pending.Wait()
			if err := driver.Paint(); err != nil {
				t.Fatalf("%s: %v", state, err)
			}
		}
	}
	// What is typed counts as searched, so that no core is needed.
	show := func(typed string) *quickContent {
		w.quick = quickOpen{open: true, category: quickFileContent}
		w.quick.field.SetText(typed)
		c := &w.quick.content
		c.sought, c.asked = typed, true
		return c
	}
	show("")
	paint("nothing typed")
	show("x")
	paint("nothing found")
	show("x").searching = true
	paint("searching")
	c := show("x")
	c.failed = "no such folder"
	paint("failed")
	c = show("pilgrims")
	c.matches = []fileMatch{{Path: path, Name: "report.sql", Line: 2, Column: 6, Match: "pilgrims", Text: "FROM pilgrims;"}, {Path: "gone", Name: "gone", Column: 1, Match: "gone"}}
	paint("matches")
	if w.quick.content.preview.path != path || len(w.quick.content.preview.lines) != 2 {
		t.Error("no preview", w.quick.content.preview)
	}
	w.quick.at = 1
	paint("a file that cannot be read")
	if w.quick.content.preview.failure == "" {
		t.Error("the preview says nothing of it")
	}
	c = show("")
	c.setting, c.folders, c.extensions = true, searchFolders{[]string{"/a/folder"}, []string{"sql"}}, "sql"
	paint("the folders")
	if err := driver.Key(gfx.KeyEscape, 0); err != nil {
		t.Fatal(err)
	}
	paint("after Escape")
	if !w.quick.open || c.setting {
		t.Error("Escape does not go back to the search", w.quick.open, c.setting)
	}
	c.setting = true
	c.folders.Roots = nil
	paint("no folders")
}

func TestTheCoreSearchesTheFoldersTheUserChose(t *testing.T) {
	library := os.Getenv("DBX_VIVA_LIBRARY")
	if library == "" {
		t.Skip("DBX_VIVA_LIBRARY names no library")
	}
	state, scripts := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(scripts, "report.sql"), []byte("SELECT *\nFROM pilgrims;\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	core, err := openCore(library, sessionOptions{StateDir: state, OwnDir: state, Connections: []json.RawMessage{}})
	if err != nil {
		t.Fatal(err)
	}
	defer core.close()
	w := &workspace{core: core}
	settle := func() {
		for range 3 { // the pause in typing, then the search
			w.background.pending.Wait()
			w.background.apply()
		}
	}
	w.quick = quickOpen{open: true}
	w.openSearchFolders()
	settle()
	if c := w.quick.content; !c.setting || len(c.folders.Roots) != 0 || !slices.Equal(c.folders.Extensions, []string{"sql"}) {
		t.Fatalf("%+v", c.folders)
	}
	w.keepSearchFolders(searchFolders{[]string{scripts}, extensionList("sql, md")})
	settle()
	w.quick.choose(quickFileContent)
	w.quick.field.SetText("pilgrims")
	w.quick.updateContent(w)
	if _, ok := w.quick.contentMatch(); ok {
		t.Error("a match before the search is done")
	}
	settle()
	match, ok := w.quick.contentMatch()
	if !ok || match.Line != 2 || match.Column != 6 || match.Match != "pilgrims" || match.Name != "report.sql" {
		t.Fatalf("%+v %q", match, w.quick.content.failed)
	}
}
