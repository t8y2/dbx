package main

import (
	"slices"
	"testing"
)

func TestBookmarksMoveWithTheirLines(t *testing.T) {
	b := bookmarks{text: "a\nb\nc\nd", lines: []int{1, 3}}
	for _, step := range []struct {
		text string
		want []int
	}{
		{"x\na\nb\nc\nd", []int{2, 4}}, // a line above
		{"x\na\n\nb\nc\nd", []int{3, 5}},
		{"x\na\n\nzb\nc\nd", []int{3, 5}},    // typed at the start of a marked line
		{"x\na\n\n-- zb\nc\nd", []int{3, 5}}, // the number of lines stays
		{"x\nd", []int{1}},                   // the lines of both are gone into one
		{"x", []int{0}},
	} {
		b.follow(step.text)
		if !slices.Equal(b.lines, step.want) {
			t.Fatalf("in %q they are on %v, want %v", step.text, b.lines, step.want)
		}
	}
}

func TestBookmarksAreToggledAndGoneThroughRound(t *testing.T) {
	var b bookmarks
	for _, line := range []int{5, 1, 3, 3} {
		b.toggle(line)
	}
	if !slices.Equal(b.lines, []int{1, 5}) || !slices.Equal(b.saved(), []int{2, 6}) {
		t.Fatalf("the marks are %v", b.lines)
	}
	for _, step := range []struct{ from, by, want int }{{0, 1, 1}, {1, 1, 5}, {5, 1, 1}, {5, -1, 1}, {1, -1, 5}, {9, 1, 1}, {0, -1, 5}} {
		if got, _ := b.next(step.from, step.by); got != step.want {
			t.Errorf("from %d by %d is %d, want %d", step.from, step.by, got, step.want)
		}
	}
	b.restore([]int{9, 2, 2, 0}, "a\nb\nc")
	if !slices.Equal(b.lines, []int{1}) {
		t.Errorf("restored %v", b.lines)
	}
}

func TestBookmarksAreFoundAgainInAChangedFile(t *testing.T) {
	anchors := anchorsOf("select 1;\nfrom t\nwhere a;\nfrom t\nwhere b;", []int{3})
	if got := restoredLines(anchors, "-- new\nselect 1;\nfrom t\nwhere a;\nfrom t\nwhere b;"); !slices.Equal(got, []int{4}) {
		t.Errorf("found on %v, want the line with the same neighbours", got)
	}
	if got := restoredLines(anchors, "one\ntwo"); !slices.Equal(got, []int{1}) {
		t.Errorf("found on %v, want the nearest line there is", got)
	}
}
