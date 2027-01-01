package main

import (
	"fmt"
	"testing"
)

func TestJSONFoldsAreTheBlocksOfSeveralLines(t *testing.T) {
	text := `[
  {
    "a": "}{ \" [",
    "b": [{
      "c": 1
    }],
    "d": {},
    "e": EJSON.deserialize({"$numberInt":"1"}),
    "f": {
    }
  }
]`
	var got []string
	for _, fold := range jsonFolds(text) {
		got = append(got, fmt.Sprintf("%d-%d", fold.Header, fold.LastLine))
	}
	// The whole page, the document and the array, which counts for the object that begins
	// on its line.
	if want := "[0-10 1-9 3-4]"; fmt.Sprint(got) != want {
		t.Errorf("got %v, want %v", got, want)
	}
}
