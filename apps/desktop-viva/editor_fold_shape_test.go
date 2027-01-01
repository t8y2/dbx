package main

import (
	"math/rand"
	"slices"
	"strings"
	"testing"
)

// Tokens, colors and folds that are kept over edits have to be those of the text as it is.
func TestKeptFoldsAreThoseOfTheText(t *testing.T) {
	random := rand.New(rand.NewSource(1))
	pieces := []string{"a", "b1", " ", "\n", "(", ")", ";", "'", "$$", "$", "/*", "*/", "--", "-- region", "-- endregion",
		"e'", "x'", "0x1", ".5", "1e-", "`", "\"", "汉", "[", "*", "-", "/", "from ", "into ", "select ", "union ", "begin", "end", "case ", "do ", "commit", "start transaction", ".", "x"}
	base := "select a,\n  (select b\n   from t) u\nfrom t\nunion\nselect 2;\nbegin;\nupdate t set a = 1;\ncommit;\ndo $$\nbegin\n  null;\nend\n$$;\n-- region r\nselect 3\n-- endregion\n"
	d := dialectFor("postgres")
	var kept highlighter
	text, recomputed := base, 0
	for step := range 20000 {
		start := random.Intn(len(text) + 1)
		end := min(start+random.Intn(3)*random.Intn(3), len(text))
		var insert strings.Builder
		for range random.Intn(3) {
			insert.WriteString(pieces[random.Intn(len(pieces))])
		}
		edited := text[:start] + insert.String() + text[end:]
		// Most of the edits of someone typing keep the lines.
		if random.Intn(4) != 0 && strings.Count(edited, "\n") != strings.Count(text, "\n") {
			continue
		}
		text = edited
		before := kept.shaped
		kept.update(d, text)
		if kept.shaped != before {
			recomputed++
		}
		var fresh highlighter
		fresh.update(d, text)
		if !slices.Equal(kept.tokens, fresh.tokens) || !slices.Equal(kept.inks, fresh.inks) {
			t.Fatalf("step %d: the tokens or colors differ from those of %q", step, text)
		}
		if got, want := kept.foldsAfter(), fresh.folds(); !slices.Equal(got, want) {
			t.Fatalf("step %d: folds %+v, want %+v of %q", step, got, want, text)
		}
		if len(text) > 600 || step%500 == 0 {
			text = base
		}
	}
	if recomputed == 0 {
		t.Error("the folds were never looked for again")
	}
}

func TestTypingAName(t *testing.T) {
	d := dialectFor("postgres")
	var h highlighter
	h.update(d, "select a\nfrom t;")
	before := h.shaped
	for _, text := range []string{"select ab\nfrom t;", "select abc\nfrom t;", "select abc, d\nfrom t;"} {
		h.update(d, text)
	}
	if h.shaped != before {
		t.Error("the folds are looked for again after typing names")
	}
}

func TestEveryTokenTakesSomeText(t *testing.T) {
	// A full-width digit, as an input method types it, began a number of no length.
	sql := "１ ٣ .5 7x"
	tokens := dialectFor("postgres").tokenize(sql)
	at := 0
	for _, token := range tokens {
		if token.End <= token.Start || token.Start < at {
			t.Fatalf("the tokens are %+v", tokens)
		}
		at = token.End
	}
}
