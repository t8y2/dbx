package main

import (
	"os"
	"slices"
	"strings"
	"testing"
)

// pending are the files that are not marked yet.
var pending = []string{"connection_", "driver_", "mongo_", "redis_"}

// Whoever adds a text gets here what is missing for the other languages. Put tr where it is
// drawn, or run go run ./language/mark with the file. A text the web client does not have
// needs a line in texts.json; what is no text to translate, one in main.go.
func TestEveryTextIsMarked(t *testing.T) {
	p, err := load("../..", keptInEnglish)
	if err != nil {
		t.Fatal(err)
	}
	files := map[string]bool{}
	for name := range p.files {
		files[name] = true
	}
	for _, line := range slices.Concat(p.mark(files).report(), p.looksUpData(), p.untranslated()) {
		if !slices.ContainsFunc(pending, func(prefix string) bool { return strings.HasPrefix(line, prefix) }) {
			t.Error(line)
		}
	}
}

func TestTextsAreMarkedAndDataIsNot(t *testing.T) {
	p, err := load("testdata/sample", nil)
	if err != nil {
		t.Fatal(err)
	}
	source, err := os.ReadFile("testdata/sample/sample.go")
	if err != nil {
		t.Fatal(err)
	}
	m := p.mark(map[string]bool{"sample.go": true})
	got := string(apply(source, m.edits["sample.go"]))
	want, err := os.ReadFile("testdata/marked/sample.go")
	if err != nil || got != string(want) {
		t.Errorf("%v\n%s", err, got)
	}
	if found := p.looksUpData(); len(found) > 0 {
		t.Error(found)
	}
}
