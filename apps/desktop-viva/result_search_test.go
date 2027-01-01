package main

import (
	"strings"
	"testing"

	"github.com/vivaui/viva/ui/datagrid"
)

func TestTextsAreFoundWithoutRegardToCase(t *testing.T) {
	for _, test := range []struct {
		text, query string
		found       bool
	}{
		{"Sent by mail", "SENT", true}, {"resent", "sent", true}, {"sen", "sent", false}, {"ÄPFEL", "äpf", true}, {"这是一段", "是一", true}, {"a.b", "a_b", false}, {"", "a", false},
	} {
		if found := holdsFolded(test.text, foldedText(test.query)); found != test.found {
			t.Errorf("%q has %q: %v", test.text, test.query, found)
		}
	}
}

func TestASearchShowsTheRowsThatMatchAndReplacesInThem(t *testing.T) {
	view := &resultGrid{pane: &resultPane{}}
	view.set.result = queryResult{Columns: []string{"id", "status"}, ColumnTypes: []string{"int4", "text"}, Rows: [][]value{
		{number("1"), text("sent")}, {number("2"), text("new")}, {number("3"), text("Resent")}, {number("4"), {}},
	}}
	columns := []*tableColumn{{Name: "id", DataType: "int4"}, {Name: "status", DataType: "text"}}
	view.set.table, view.set.editable = columns, true
	s := &view.search
	s.open = true
	s.query.SetText(" sent ")
	view.updateSearch()
	if view.set.rows() != 2 || len(s.matches) != 2 || s.matches[1] != (datagrid.Cell{Row: 1, Column: 1}) {
		t.Errorf("%d rows are shown with matches at %v", view.set.rows(), s.matches)
	}
	view.stepSearch(-1)
	if s.current != 1 {
		t.Errorf("before the first match is match %d", s.current)
	}
	s.query.SetText("sent")
	s.replacing = true
	view.updateSearch()
	if view.set.rows() != 4 || len(s.matches) != 2 {
		t.Errorf("replacing shows %d rows with matches at %v", view.set.rows(), s.matches)
	}
	s.replacement.SetText("gone")
	view.replaceFound(s.matches)
	if got := view.set.at(datagrid.Cell{Row: 2, Column: 1}).text; got != "Regone" {
		t.Errorf("the text is %q", got)
	}
	view.updateSearch()
	// Numbers stay as they are, and one column can be all that is replaced in.
	s.query.SetText("o")
	s.scope, s.column = replaceColumn, 0
	view.updateSearch()
	if len(s.matches) != 0 {
		t.Errorf("a column of numbers has %v to replace", s.matches)
	}
	s.column = 1
	view.updateSearch()
	if len(s.matches) != 2 {
		t.Errorf("the column has %v to replace", s.matches)
	}
	s.scope = replaceLoaded
	s.headings, s.replacing = true, false
	s.query.SetText("STAT")
	view.updateSearch()
	if len(s.matches) != 1 || s.matches[0].Row != headingRow || s.matches[0].Column != 1 {
		t.Errorf("the columns with the name are %v", s.matches)
	}
	view.closeSearch()
	if view.set.rows() != 4 {
		t.Errorf("%d rows are shown after the search", view.set.rows())
	}
}

func TestColumnNamesAreSuggestedForTheLastWord(t *testing.T) {
	view := &resultGrid{pane: &resultPane{}}
	view.set.result = queryResult{Columns: []string{"id", "Name", "name_id", "qty"}}
	s := &view.search
	s.open = true
	for query, want := range map[string]string{"": "", "na": "Name name_id", "name": "name_id", "qty > 1 and na": "Name name_id", "id=": "", "x": ""} {
		s.query.SetText(query)
		if got := strings.Join(view.suggestions(), " "); got != want {
			t.Errorf("%q suggests %q, want %q", query, got, want)
		}
	}
	s.query.SetText("qty > 1 and na ")
	s.accept("Name")
	if got := s.query.Text(); got != "qty > 1 and Name" {
		t.Errorf("accepting gives %q", got)
	}
}
