package main

import (
	"slices"
	"testing"

	"github.com/vivaui/viva/gfx"
)

func TestPeekPanelsStayInTheWindow(t *testing.T) {
	window := gfx.Rect{Width: 1400, Height: 780}
	if got, want := placePeek(window, 0), (gfx.Rect{X: 340, Y: 148.5, Width: 720, Height: 483}); got != want {
		t.Errorf("the first is at %+v, want %+v", got, want)
	}
	if got := placePeek(window, 1); got.X != 364 || got.Y != 172.5 {
		t.Errorf("the next is a step on: %+v", got)
	}
	for _, area := range []gfx.Rect{{X: -50, Y: -50, Width: 100, Height: 50}, {X: 5000, Y: 5000, Width: 5000, Height: 5000}} {
		got := keptInside(area, window)
		if got.X < peekMargin || got.Y < peekMargin || got.X+got.Width > window.Width-peekMargin || got.Y+got.Height > window.Height-peekMargin || got.Width < peekMinWidth || got.Height < peekMinHeight {
			t.Errorf("%+v is kept at %+v", area, got)
		}
	}
	// In a window too small for one, it keeps its least size and its corner.
	if got := keptInside(gfx.Rect{X: 50, Y: 50, Width: 500, Height: 500}, gfx.Rect{Width: 300, Height: 200}); got != (gfx.Rect{X: 8, Y: 8, Width: 360, Height: 240}) {
		t.Errorf("in a small window: %+v", got)
	}
}

func TestPeekColumnsSortAndFind(t *testing.T) {
	p := tablePeek{columns: []treeColumn{{tableColumn: tableColumn{Name: "c10", DataType: "text"}}, {tableColumn: tableColumn{Name: "c2", DataType: "int4"}}, {tableColumn: tableColumn{Name: "id", DataType: "int8", Comment: "the key"}}}}
	names := func() (names []string) {
		for _, i := range p.shown() {
			names = append(names, p.columns[i].Name)
		}
		return names
	}
	for _, want := range [][]string{{"c2", "c10", "id"}, {"id", "c10", "c2"}, {"c10", "c2", "id"}} {
		p.sortBy(1)
		if got := names(); !slices.Equal(got, want) {
			t.Errorf("sorted %d, down %t: %q, want %q", p.sort, p.down, got, want)
		}
	}
	p.find = " KEY "
	if got := names(); !slices.Equal(got, []string{"id"}) {
		t.Errorf("found %q", got)
	}
}
