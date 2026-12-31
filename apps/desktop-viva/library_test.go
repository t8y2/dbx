package main

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func sampleLibrary() savedLibrary {
	return savedLibrary{
		Folders: []savedFolder{{ID: "reports", Name: "Reports", Order: 1}, {ID: "daily", ParentID: "reports", Name: "Daily"}, {ID: "admin", Name: "Admin", Order: 0}},
		Files: []savedFile{
			{ID: "a", Name: "users.sql", FolderID: "daily", SQL: "select *\nfrom users\nwhere users.id = 1", Order: 0},
			{ID: "b", Name: "orders.sql", FolderID: "daily", SQL: "select * from orders", Order: 1},
			{ID: "c", Name: "loose.sql", SQL: "select 1"},
		},
	}
}

func listed(rows []libraryRow) string {
	var names []string
	for _, row := range rows {
		names = append(names, strings.Repeat(">", row.depth)+row.name())
	}
	return strings.Join(names, " ")
}

func TestLibraryRows(t *testing.T) {
	l := sampleLibrary()
	open := func(id string) bool { return id == "reports" }
	none := func(string) bool { return false }
	for _, test := range []struct {
		name, want string
		order      libraryOrder
		search     librarySearch
		expanded   func(string) bool
	}{
		{"by hand", "Admin Reports >Daily loose.sql", orderByHand, librarySearch{}, open},
		{"by name down", "Reports Admin loose.sql", orderByNameDown, librarySearch{}, none},
		{"a file is found in closed folders", "Reports >Daily >>users.sql", orderByHand, librarySearch{query: "users"}, none},
		{"a folder that is found keeps its files", "Reports >Daily >>users.sql >>orders.sql", orderByHand, librarySearch{query: "daily"}, none},
		{"in the SQL", "Reports >Daily >>orders.sql", orderByHand, librarySearch{query: "from orders", content: true}, none},
	} {
		if got := listed(l.rows(test.order, test.search, test.expanded)); got != test.want {
			t.Errorf("%s: %q, want %q", test.name, got, test.want)
		}
	}
	rows := l.rows(orderByHand, librarySearch{query: "users", content: true}, none)
	if last := rows[len(rows)-1]; last.total != 2 || last.matches[0].line != 2 {
		t.Errorf("the lines found are %+v of %d", last.matches, last.total)
	}
	if rows := l.rows(orderByHand, librarySearch{}, none); rows[1].files != 2 {
		t.Errorf("Reports counts %d files", rows[1].files)
	}
}

func TestPlacingFilesAndFolders(t *testing.T) {
	l := sampleLibrary()
	names := func(files []savedFile) string {
		var names []string
		for i, file := range files {
			if file.Order != i || file.HasSQL {
				t.Errorf("%s has order %d, SQL %v", file.Name, file.Order, file.HasSQL)
			}
			names = append(names, file.FolderID+"/"+file.ID)
		}
		return strings.Join(names, " ")
	}
	if got := names(l.place([]string{"c"}, "daily", "b")); got != "daily/a daily/c daily/b" {
		t.Errorf("a file dropped before another: %s", got)
	}
	if got := names(l.place([]string{"b", "a"}, "", "")); got != "/c /a /b" {
		t.Errorf("files moved out of their folder: %s", got)
	}
	if moved := l.placeFolder("reports", "daily", ""); moved != nil {
		t.Errorf("a folder went into itself: %+v", moved)
	}
	folders := l.placeFolder("daily", "", "reports")
	if !slices.EqualFunc(folders, []string{"admin", "daily", "reports"}, func(f savedFolder, id string) bool { return f.ID == id && f.ParentID == "" }) {
		t.Errorf("a folder dropped before another: %+v", folders)
	}
}

func TestTakenNames(t *testing.T) {
	l := savedLibrary{Files: []savedFile{{ID: "a", Name: "query_3.sql"}, {ID: "b", Name: "Report.sql"}, {ID: "c", Name: "report (2).sql"}, {ID: "d", Name: "report (3)", Database: "other"}}}
	for name, free := range map[string]string{"QUERY_3": "QUERY_4.sql", "report.sql": "report (3).sql", "report (2)": "report (3).sql", "new.sql": ""} {
		err, _ := l.checkName(savedFile{Name: name}).(nameTaken)
		if err.free != free {
			t.Errorf("%s is free as %q, want %q", name, err.free, free)
		}
	}
	if err := l.checkName(savedFile{ID: "a", Name: "query_3.sql"}); err != nil {
		t.Error("a file is in its own way")
	}
}

func TestMostUsed(t *testing.T) {
	now := time.Date(2026, 12, 31, 0, 0, 0, 0, time.UTC)
	l := savedLibrary{Files: []savedFile{
		{ID: "never", Updated: "2026-12-30T00:00:00.000Z"},
		{ID: "lately", Opened: 1, OpenedAt: "2026-12-30T00:00:00.000Z"},
		{ID: "often", Opened: 3, OpenedAt: "2026-01-01T00:00:00.000Z"},
	}}
	if used := l.mostUsed(2, now); len(used) != 2 || used[0].ID != "often" || used[1].ID != "lately" {
		t.Errorf("the start page offers %+v", used)
	}
}
