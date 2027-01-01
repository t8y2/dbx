package main

import (
	"testing"

	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui/codeeditor"
)

func TestFindInAText(t *testing.T) {
	document := textedit.NewEditor("é one\none ONE")
	document.SetSelection(textedit.Range{})
	find := &textFind{view: &codeeditor.Editor{}, document: document, edits: true}
	find.query.SetText("one")
	find.replacement.SetText("two")
	find.step(true)
	if at := find.selectedMatch(); at != 0 {
		t.Fatalf("match %d is selected", at)
	}
	if find.replace(false); document.String() != "é two\none ONE" || find.selectedMatch() != 0 {
		t.Errorf("%q, match %d", document.String(), find.selectedMatch())
	}
	if find.step(false); find.selectedMatch() != 1 {
		t.Errorf("the one before the first is %d", find.selectedMatch())
	}
	if find.replace(true); document.String() != "é two\ntwo two" {
		t.Errorf("%q", document.String())
	}
	if find.replace(true); document.String() != "é two\ntwo two" {
		t.Errorf("without a match %q", document.String())
	}
	find.edits = false
	find.document = textedit.NewEditor("one")
	if find.replace(true); find.document.String() != "one" {
		t.Error("a text that is only read was changed")
	}
}
