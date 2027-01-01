package main

import (
	"strings"
	"testing"
)

func TestListsBecomeTheValuesOfAnInCondition(t *testing.T) {
	for _, test := range []struct{ source, values string }{
		{"1\n2\r\n3\n", "'1', '2', '3'"},
		{"a,b , NULL,", "'a', 'b', NULL"},
		{"'it''s', \"x, y\"", "'it''s', 'x, y'"},
		{"not in (1, 2)", "'1', '2'"},
		{"A1/B2/C3", "'A1', 'B2', 'C3'"},
		{"2024/01/02", "'2024/01/02'"},
		{"https://a.b/c", "'https://a.b/c'"},
		{"('O''Neil')", "'O''Neil'"},
		{"  ", ""},
	} {
		if values, _ := listValues(test.source); strings.Join(values, ", ") != test.values {
			t.Errorf("%q gives %v, want %s", test.source, values, test.values)
		}
	}
	if _, explicit := listValues("(1)"); !explicit {
		t.Error("one value in brackets is no list")
	}
	if _, explicit := listValues("1"); explicit {
		t.Error("one value is a list")
	}
}

func TestTheStarOfASelectListIsFound(t *testing.T) {
	d := dialectFor("postgres")
	for _, test := range []struct {
		sql, qualifier string
		star           int
	}{
		{"select * from t", "", 7}, {"select count(*) from t", "", -1}, {"select a * b from t", "", -1},
		{"select s.o.* from s.o", "s.o", 11}, {"select a.*, b.* from a, b", "a", 9}, {"select distinct * from t", "", 16},
	} {
		star, qualifier := starAt(test.sql, d.tokenize(test.sql), statement{End: len(test.sql)}, 9)
		if star != test.star || qualifier != test.qualifier {
			t.Errorf("%q has the star at %d after %q", test.sql, star, qualifier)
		}
	}
}
