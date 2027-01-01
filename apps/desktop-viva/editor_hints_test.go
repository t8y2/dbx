package main

import (
	"fmt"
	"strings"
	"testing"

	"github.com/vivaui/viva/components"
	textedit "github.com/vivaui/viva/text"
)

func TestTheValuesOfAnInsertAreNamedByTheirColumns(t *testing.T) {
	for _, test := range []struct{ sql, want string }{
		{`insert into t (id, "Name") values (1, 'a'), (2, f(x, y))`, "id=1 Name='a' id=2 Name=f(x"},
		{`INSERT INTO s.t (a, b, c) VALUES ((select 1), -2, `, "a=(select b=-2"},
		{`insert into t (a) values (1, 2)`, "a=1"},
		{`insert into t (a) select 1`, ""},
		{`select 'insert'`, ""},
	} {
		d := dialectFor("postgres")
		var h highlighter
		h.update(d, test.sql)
		insert := readInsert(test.sql, tokensIn(h.tokens, textedit.Span{End: len(test.sql)}))
		var got []string
		for _, hint := range appendHints(nil, insert) {
			word, _, _ := strings.Cut(test.sql[hint.Offset:], " ")
			got = append(got, fmt.Sprintf("%s=%s", hint.Label, strings.TrimRight(word, "),")))
		}
		if joined := strings.Join(got, " "); joined != test.want {
			t.Errorf("%s names %q, want %q", test.sql, joined, test.want)
		}
	}
}

func TestHintsMoveWithTheirValuesWhileAScriptIsRead(t *testing.T) {
	h := columnHints{text: "a (1, 2)", found: []components.CodeEditorInlay{{Offset: 3, Label: "x"}, {Offset: 6, Label: "y"}}}
	h.move("ab (1, 2)")
	if h.found[0].Offset != 4 || h.found[1].Offset != 7 || !h.moved {
		t.Errorf("the hints are at %+v", h.found)
	}
	h.move("ab (2)")
	if len(h.found) != 1 || h.found[0].Label != "y" || h.found[0].Offset != 4 {
		t.Errorf("the hints are %+v", h.found)
	}
}
