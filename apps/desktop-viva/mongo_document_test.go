package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestDocumentCheckNamesTheProblem(t *testing.T) {
	for _, c := range []struct {
		reply string
		edits bool
		want  string
	}{
		{`{"count":1}`, true, ""},
		{`{"count":2,"list":true}`, false, ""},
		{`{"count":1,"list":true}`, true, "single JSON object"},
		{`{"error":{"kind":"not-object"}}`, true, "single JSON object"},
		{`{"error":{"kind":"not-object"}}`, false, "or an array"},
		{`{"error":{"kind":"empty"}}`, true, "Enter a JSON"},
		{`{"error":{"kind":"empty-array"}}`, false, "no documents"},
		{`{"error":{"kind":"syntax","message":"bad","line":3}}`, false, "line 3, column 1: bad"},
		{`{"error":{"kind":"syntax","message":"bad"}}`, false, "Invalid JSON: bad"},
	} {
		var check documentCheck
		if err := json.Unmarshal([]byte(c.reply), &check); err != nil {
			t.Fatal(err)
		}
		if got := check.problem(c.edits); (got == "") != (c.want == "") || !strings.Contains(got, c.want) {
			t.Errorf("%s (edits %v) says %q, want %q", c.reply, c.edits, got, c.want)
		}
	}
}
