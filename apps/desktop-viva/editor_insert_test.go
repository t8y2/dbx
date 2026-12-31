package main

import (
	"slices"
	"strings"
	"testing"

	textedit "github.com/vivaui/viva/text"
)

func TestInsertPairs(t *testing.T) {
	for script, want := range map[string][]string{
		"INSERT INTO t ([id], [la|bel]) VALUES (1, concat('x,y', 2)), (2, 'z')":  {"[label]", "concat('x,y', 2)", "'z'"},
		"INSERT INTO t ([id], [label]) VALUES (1, concat('x|,y', 2)), (2, 'z')":  {"[label]", "concat('x,y', 2)"},
		"INSERT INTO t ([id], [label]) VALUES (1, concat('x,y', 2)), (2, |'z')":  {"[label]", "'z'"},
		"INSERT INTO t ([id], [label]) VAL|UES (1, 2)":                           nil,
		"INSERT INTO t (a, b) VALUES (4|2)":                                      nil, // not a value for each
		"INSERT INTO t (a, b) VALUES (4|2, 1":                                    nil, // not finished
		"INSERT INTO t (a, , b) VALUES (4|2, 1, 2)":                              nil,
		"INSERT INTO t (|a) SELECT values FROM u":                                nil,
		"INSERT INTO s.t PARTITION (d = '1') AS n (n.a, b) VALUES (1, |2) -- (3": {"b", "2"},
		"INSERT INTO t WITH (TABLOCK) (a) OUTPUT f(1) VALUES (|1), (), (2)":      {"a", "1"},
	} {
		caret := strings.IndexByte(script, '|')
		sql := script[:caret] + script[caret+1:]
		tokens := tokensIn(dialectFor("sqlserver").tokenize(sql), textedit.Span{End: len(sql)})
		var got []string
		for _, span := range insertPairsAt(sql, tokens, caret) {
			got = append(got, sql[span.Start:span.End])
		}
		if !slices.Equal(got, want) {
			t.Errorf("%s: got %q, want %q", script, got, want)
		}
	}
}
