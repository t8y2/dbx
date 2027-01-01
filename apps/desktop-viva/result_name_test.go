package main

import (
	"slices"
	"testing"
)

func TestResultsAreNamedByTheCommentsOverTheirStatements(t *testing.T) {
	script := "select 1;\n-- name: Customers\nselect 2;\n\n-- far away\n\nselect 3;\n# only MySQL\nselect 4"
	statements := []statementRun{{SQL: "select 1"}, {SQL: "-- name: Customers\nselect 2"}, {SQL: "select 3"}, {SQL: "select 4"}}
	if names := resultNames("-- the first\n", script, statements, false); !slices.Equal(names, []string{"the first", "Customers", "", ""}) {
		t.Errorf("the results are named %q", names)
	}
	if names := resultNames("", script, statements, true); names[3] != "only MySQL" {
		t.Errorf("the results of MySQL are named %q", names)
	}
}

func TestAResultIsOfTheTableItWrites(t *testing.T) {
	for sql, table := range map[string]string{
		"insert into a.b select * from c": "a.b", "-- x\nUPDATE `t` set x = 1": "t", "delete from \"q\".t": "q.t", "select * from a, b": "a", "select 1": "",
	} {
		if got := tableReadBy(sql); got != table {
			t.Errorf("%q is of %q", sql, got)
		}
	}
}
