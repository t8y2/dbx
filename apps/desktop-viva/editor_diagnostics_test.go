package main

import (
	"reflect"
	"testing"

	textedit "github.com/vivaui/viva/text"
)

func TestDiagnosed(t *testing.T) {
	const text = "-- 查询 😀\nselect nope, id, id from missing"
	// In UTF-16 units the comment and its line break are 9.
	var reply diagnoseReply
	add := func(from, to int, message string, wrong, duplicate bool) {
		reply.Problems = append(reply.Problems, struct {
			From, To  int
			Message   string
			Error     bool
			Duplicate bool
		}{from, to, message, wrong, duplicate})
	}
	add(16, 20, "Unknown column nope", true, false)
	add(26, 28, "id", false, true)
	reply.Unknown = []struct{ From, To int }{{34, 41}, {16, 20}}
	found, red := diagnosed(text, reply)
	var underlined []string
	for _, problem := range found {
		underlined = append(underlined, text[problem.span.Start:problem.span.End]+": "+problem.message)
	}
	want := []string{"nope: Unknown column nope", "id: Duplicate result column “id”. Use AS to give it a unique alias."}
	if !reflect.DeepEqual(underlined, want) {
		t.Errorf("underlined %q, want %q", underlined, want)
	}
	var written []string
	for _, span := range red {
		written = append(written, text[span.Start:span.End])
	}
	if want := []string{"nope", "missing"}; !reflect.DeepEqual(written, want) {
		t.Errorf("red %q, want %q", written, want)
	}
	if _, red := diagnosed("abcdef", diagnoseReply{Unknown: []struct{ From, To int }{{2, 5}, {0, 3}}}); !reflect.DeepEqual(red, []textedit.Span{{Start: 0, End: 5}}) {
		t.Errorf("spans that overlap: %v", red)
	}
}

func TestLineOffset(t *testing.T) {
	const text = "a\nbb\n\nc"
	for line, want := range []int{0, 2, 5, 6, 7, 7} {
		if got := lineOffset(text, line); got != want {
			t.Errorf("line %d begins at %d, want %d", line, got, want)
		}
	}
}
