package main

import (
	"fmt"
	"strings"
	"testing"
)

func TestJSONTreeOpensToADepth(t *testing.T) {
	var tree jsonTree
	lines := func() string {
		var out []string
		for _, line := range tree.lines {
			out = append(out, fmt.Sprint(line.level, line.branch.name, line.branch.scalar, line.end))
		}
		return strings.Join(out, "|")
	}
	tree.show(`{"b": {"x": [1]}, "a": 12345678901234567890, "n": null}`, 1)
	if got, want := lines(), `0  false|1"b"  false|1"a" 12345678901234567890 false|1"n" null false|0  true`; strings.ReplaceAll(got, " ", "") != strings.ReplaceAll(want, " ", "") {
		t.Errorf("one level is %s, want %s", got, want)
	}
	tree.show(`[[], {"k": "v"}]`, 9)
	if len(tree.lines) != 7 || tree.lines[3].branch.name != "[1]" {
		t.Errorf("all levels are %s", lines())
	}
	tree.show("<html>", 1)
	if len(tree.lines) != 1 || tree.lines[0].branch.scalar != "<html>" {
		t.Errorf("what is no JSON is %s", lines())
	}
}
