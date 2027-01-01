package main

import (
	"fmt"
	"testing"

	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/window"
)

func cursorEditor(sql string, start, end int) *sqlEditor {
	e := &sqlEditor{}
	e.setText(sql)
	e.highlight.update(dialectFor("postgres"), sql)
	e.selectBytes(start, end)
	return e
}

func TestOccurrencesAreAddedOneByOne(t *testing.T) {
	const sql = "id, 订单 id, paid, id"
	e := cursorEditor(sql, 1, 1)
	for _, want := range []string{"[{0 2}]", "[{0 2} {7 9}]", "[{0 2} {7 9} {17 19}]", "[{0 2} {7 9} {17 19}]"} {
		if e.addNextOccurrence(); fmt.Sprint(e.doc().Selections()) != want {
			t.Errorf("selected %v, want %s", e.doc().Selections(), want)
		}
	}
	e.doc().Insert("no")
	if got := e.text(); got != "no, 订单 no, paid, no" {
		t.Error(got)
	}
	e = cursorEditor(sql, 0, 2)
	if e.selectOccurrences(); e.doc().SelectionCount() != 4 {
		t.Errorf("all are %v, in words too", e.doc().Selections())
	}
}

func TestCursorsPasteALineEach(t *testing.T) {
	e := cursorEditor("a\nbb\nc", 0, 6)
	e.selectLineEnds()
	if got := fmt.Sprint(e.doc().Selections()); got != "[{1 1} {4 4} {6 6}]" {
		t.Fatal(got)
	}
	if e.pasteLines("1\n2") || !e.pasteLines("订\n\n33\n") || e.text() != "a订\nbb\nc33" {
		t.Errorf("%q", e.text())
	}
	if got := fmt.Sprint(e.doc().Selections()); got != "[{2 2} {5 5} {9 9}]" {
		t.Error(got)
	}
	if !e.moveCursors(window.TextMoveWordLeftAndModifySelection) || e.selectedText() != "a订\nbb\nc33" {
		t.Errorf("%q", e.selectedText())
	}
}

func TestBlockLeavesShortLinesOut(t *testing.T) {
	e := cursorEditor("select 1\n订\nfrom t", 0, 0)
	e.gesture.from, e.gesture.beyond = 2, 0
	e.selectBlock(len(e.text()), 0)
	if got := fmt.Sprint(e.doc().Selections()); got != "[{2 6} {13 17}]" {
		t.Error(got)
	}
	e.doc().SetSelection(textedit.Range{})
	if e.moveCursors(window.TextMoveLeft) {
		t.Error("one cursor is the text service's")
	}
}
