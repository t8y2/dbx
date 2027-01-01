package main

import (
	"slices"
	"testing"
)

func TestTextOfRequestsIsNoSQL(t *testing.T) {
	for text, want := range map[string]bool{
		"GET /_cat/indices": true, "  post a/_search\n{}": true, "# a\n// b\n/* c\nGET /d */\nHEAD /e": true,
		"": false, "GET": false, "SELECT 1": false, "# GET /a": false, "/* open": false, "GETS /a": false,
	} {
		if got := isRequest(text); got != want {
			t.Errorf("isRequest(%q) = %v", text, got)
		}
	}
}

func TestRequestsAreColored(t *testing.T) {
	text := "# note\nGET /a/_search\n{\"size\": 10, \"q\": \"x\"}\n/* GET\n*/\nDELETE /b"
	tokens, inks := requestTokens(text)
	var got []string
	for _, token := range tokens {
		got = append(got, text[token.Start:token.End])
	}
	want := []string{"# note", "GET", `"size"`, "10", `"q"`, `"x"`, "/* GET\n*/", "DELETE"}
	if !slices.Equal(got, want) {
		t.Errorf("tokens %q", got)
	}
	if want := []codeInk{noteInk, keywordInk, identifierInk, numberInk, identifierInk, stringInk, noteInk, keywordInk}; !slices.Equal(inks, want) {
		t.Errorf("inks %v", inks)
	}
}

func TestCaretInCommentsIsInTheRequestAfterThem(t *testing.T) {
	text := "GET /a\n\n# about b\nGET /b\n{}\n"
	s := script{text: text, requests: true, statements: []statement{{0, 6, 6}, {18, 27, 27}}}
	for caret, want := range map[int]int{0: 0, 6: 0, 7: -1, 10: 18, 20: 18, 26: 18} {
		found, ok := s.at(caret)
		if got := found.Start; !ok && want >= 0 || ok && got != want {
			t.Errorf("at %d: %v %v", caret, found, ok)
		}
	}
}

func TestPageOfSelectIsFoundFromTheNearestKnownOne(t *testing.T) {
	r := &statementResult{page: resultPage{Size: 10, Offset: 20}}
	r.Cursors = []string{"1", "2", "3"}
	r.readAfter(nil)
	for _, test := range []struct {
		offset, size, steps int
		cursor              string
	}{{30, 10, 0, "3"}, {60, 10, 3, "3"}, {10, 10, 0, "1"}, {0, 10, 0, ""}, {20, 5, 4, ""}} {
		page, known := r.from(resultPage{Size: test.size, Offset: test.offset})
		if page.Steps != test.steps || page.Cursor != test.cursor || test.cursor != "" && known[len(known)-1] != test.cursor {
			t.Errorf("page at %d: %+v", test.offset, page)
		}
	}
	r.Cursors, r.Restarted = []string{"4"}, true
	if r.readAfter([]string{"1"}); !slices.Equal(r.cursors, []string{"4"}) {
		t.Errorf("after starting again: %q", r.cursors)
	}
}

func TestPagesOfItemsAreReadInOrder(t *testing.T) {
	read := func(page resultPage, rows int, cursors ...string) *statementResult {
		r := &statementResult{alone: true, page: page}
		r.CountSQL, r.Items, r.Cursors = "SELECT", true, append([]string{}, cursors...)
		r.result.Rows = make([][]value, rows)
		r.readAfter(nil)
		r.learnTotal()
		return r
	}
	page := resultPage{Size: 10}
	if r := read(page, 10); r.hasNext() {
		t.Error("a full page that is the last one has another after it")
	}
	// The server stops early when few of the items it reads fit.
	if r := read(page, 3, "2"); !r.hasNext() || r.counted || r.countable() || !r.canLoadAll() {
		t.Errorf("a short page with more after it: %v of %v", r.counted, r.total)
	}
}

func TestTimesOfProfile(t *testing.T) {
	for nanos, want := range map[float64]string{0: "0ns", 999: "999ns", 18400: "18.4µs", 756000: "756µs", 4.3e6: "4.3ms", 26e6: "26ms", 2e9: "2s", 1.256e9: "1.26s"} {
		if got := profileTime(nanos); got != want {
			t.Errorf("%v ns is %s, not %s", nanos, got, want)
		}
	}
}

func TestRequestsAreCompressed(t *testing.T) {
	text := "# a\nGET /a/_search\n{\n  \"size\": 1,\n  \"q\": \"a b\"\n}\n\nPOST _bulk\n{ \"index\": {} }\n{ \"a\": 1 }\n"
	want := "# a\nGET /a/_search\n{\"size\":1,\"q\":\"a b\"}\nPOST _bulk\n{ \"index\": {} }\n{ \"a\": 1 }"
	if got := compressRequests(text); got != want {
		t.Errorf("%q", got)
	}
}
