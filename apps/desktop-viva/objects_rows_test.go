package main

import (
	"slices"
	"testing"
)

func labels(rows []*objectRow) []string {
	names := make([]string, len(rows))
	for i, row := range rows {
		names[i] = row.label
	}
	return names
}

func sampleRows() []*objectRow {
	object := func(name string, kind objectKind, parent string) browserObject {
		return browserObject{treeObject: treeObject{Name: name, Kind: kind, ParentName: parent, Comment: map[string]string{"logs": "what happened"}[name]}}
	}
	routine := object("total", functionKind, "")
	routine.Signature = "a integer"
	return objectRows([]browserObject{
		object("logs", tableKind, ""), object("logs_a", tableKind, "logs"), object("logs_b", tableKind, "logs"),
		object("logs_b_1", tableKind, "logs_b"), object("t10", tableKind, ""), object("t_2", tableKind, ""), routine, object("v", viewKind, ""),
	}, "s")
}

func TestPartitionsFollowTheirTable(t *testing.T) {
	rows := sampleRows()
	view := objectView{sort: objectNameColumn, expanded: map[string]bool{}}
	if got := labels(view.arrange(rows)); !slices.Equal(got, []string{"logs", "t10", "t_2", "total(a integer)", "v"}) {
		t.Fatal(got)
	}
	if rows[0].partitions != 2 || rows[2].partitions != 1 {
		t.Fatal(rows[0].partitions, rows[2].partitions)
	}
	view.expanded[rows[0].id] = true
	shown := view.arrange(rows)
	if got := labels(shown); !slices.Equal(got[:4], []string{"logs", "logs_a", "logs_b", "t10"}) || shown[1].depth != 1 {
		t.Fatal(got)
	}
}

func TestSearchShowsWhatIsAroundItsFinds(t *testing.T) {
	rows := sampleRows()
	for query, want := range map[string][]string{
		"b_1":      {"logs", "logs_b", "logs_b_1"},
		"T2":       {"t_2"}, // without the underscore
		"HAPPENED": {"logs", "logs_a", "logs_b"},
		"/^t\\d/":  {"t10"},
		"/(/":      {},
		"function": {}, // the kind is not searched
	} {
		view := objectView{sort: objectNameColumn, query: query}
		if got := labels(view.arrange(rows)); !slices.Equal(got, want) {
			t.Errorf("%q: %q", query, got)
		}
	}
	view := objectView{sort: objectNameColumn, kind: functionKind}
	if got := labels(view.arrange(rows)); !slices.Equal(got, []string{"total(a integer)"}) {
		t.Error(got)
	}
}

func TestUnknownSizesComeLastInBothDirections(t *testing.T) {
	rows := sampleRows()
	one, two := int64(1), int64(2)
	addStatistics(rows, []objectStatistics{{Name: "t10", Bytes: &two}, {Name: "T_2", Bytes: &one}}, "s")
	for descending, want := range map[bool][]string{false: {"t_2", "t10", "logs"}, true: {"t10", "t_2", "logs"}} {
		view := objectView{sort: sizeColumn, descending: descending, kind: tableKind}
		if got := labels(view.arrange(rows)); !slices.Equal(got, want) {
			t.Errorf("%v: %q", descending, got)
		}
	}
}

func TestBrowserTexts(t *testing.T) {
	number := func(n int64) *int64 { return &n }
	for _, test := range []struct{ got, want string }{
		{formatSize(number(0)), "0 B"}, {formatSize(number(24576)), "24.0 KB"}, {formatSize(number(188416)), "184 KB"},
		{formatSize(number(8870000)), "8.46 MB"}, {formatSize(nil), ""},
		{formatCount(number(1234567)), "1,234,567"}, {formatCount(number(-1)), "-1"}, {formatCount(number(-1000)), "-1,000"},
		{shortTime("2026-12-31T14:57:44.123456+08:00"), "2026-12-31 14:57:44"}, {shortTime("2026-12-31 14:57:44+00"), "2026-12-31 14:57:44"},
		{spreadsheetText([]string{"A", "B"}, 1, func(_, column int) string { return []string{"x\ty", "=1"}[column] }), "A\tB\n\"x\ty\"\t'=1"},
	} {
		if test.got != test.want {
			t.Errorf("got %q, want %q", test.got, test.want)
		}
	}
}

func TestColumnsMove(t *testing.T) {
	headings := []browserHeading{{column: objectNameColumn}, {column: objectTypeColumn}, {column: sizeColumn}}
	var choice columnChoice
	choice.move(headings, objectNameColumn, sizeColumn, true)
	arranged := choice.arrange(append(headings, browserHeading{column: commentColumn}))
	var got []objectColumn
	for _, heading := range arranged {
		got = append(got, heading.column)
	}
	if !slices.Equal(got, []objectColumn{objectTypeColumn, sizeColumn, objectNameColumn, commentColumn}) {
		t.Fatal(got)
	}
}
