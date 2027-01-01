package main

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

func TestFoldsOfAScript(t *testing.T) {
	for name, test := range map[string]struct {
		sql  string
		want []string // the header, the last hidden line and the line it ends on, from 1
	}{
		"a query":         {"select a,\n  b\nfrom t;\nselect 1;", []string{"1-3-3"}},
		"no query":        {"create table t (\n  a int,\n  b int\n);", []string{"1-3-4"}},
		"parentheses":     {"select *\nfrom t\nwhere a in (\n  1,\n  2\n)", []string{"1-6-6", "3-5-6"}},
		"a union":         {"select 1\nfrom a\nunion all\nselect 2\nfrom b", []string{"1-2-3", "4-5-5"}},
		"a block":         {"create function f()\nbegin\n  if a then\n    b;\n  end if;\n  select case\n    when 1 then 2\n  end;\nend", []string{"2-8-9", "6-7-8"}},
		"a transaction":   {"begin;\nupdate t\nset a = 1;\ncommit;", []string{"1-3-4", "2-3-3"}},
		"a region":        {"-- region one\nselect 1;\n-- endregion", []string{"1-3-3"}},
		"a body":          {"do $x$\nbegin\n  null;\nend\n$x$", []string{"1-4-5", "2-3-4"}},
		"text and a note": {"select '(\n' as a, -- (\n  1", []string{"1-3-3"}},
	} {
		var h highlighter
		h.update(dialectFor("postgres"), test.sql)
		var got []string
		for _, folded := range h.folds() {
			got = append(got, fmt.Sprintf("%d-%d-%d", folded.Header+1, folded.LastLine+1, folded.EndLine+1))
		}
		if !slices.Equal(got, test.want) {
			t.Errorf("%s: %s", name, strings.Join(got, " "))
		}
	}
}
