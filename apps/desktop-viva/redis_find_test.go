package main

import (
	"testing"

	textedit "github.com/vivaui/viva/text"
)

func TestFindInAValue(t *testing.T) {
	text := &valueText{edits: true}
	text.view.Document = textedit.NewEditor("é one\none ONE")
	document := text.view.Document
	document.SetSelection(textedit.Range{})
	text.find.query.SetText("one")
	text.find.replacement.SetText("two")
	text.step(true)
	if at := text.selectedMatch(document); at != 0 {
		t.Fatalf("match %d is selected", at)
	}
	if text.replace(false); document.String() != "é two\none ONE" || text.selectedMatch(document) != 0 {
		t.Errorf("%q, match %d", document.String(), text.selectedMatch(document))
	}
	if text.step(false); text.selectedMatch(document) != 1 {
		t.Errorf("the one before the first is %d", text.selectedMatch(document))
	}
	if text.replace(true); document.String() != "é two\ntwo two" {
		t.Errorf("%q", document.String())
	}
	if text.replace(true); document.String() != "é two\ntwo two" {
		t.Errorf("without a match %q", document.String())
	}
	text.edits = false
	text.read.fill("one")
	if text.replace(true); text.read.document.String() != "one" {
		t.Error("a text that is only read was changed")
	}
}
