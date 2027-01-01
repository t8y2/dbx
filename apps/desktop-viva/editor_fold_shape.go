package main

import (
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/vivaui/viva/components"
)

// What is folded only depends on a few things in a script, so that it is not looked
// for again after every character that is typed.

// foldsAfter are the ranges of the text as it is, which are those of before unless an
// edit changed what they depend on.
func (h *highlighter) foldsAfter() []components.CodeEditorFoldRange {
	if h.folded != h.shaped {
		h.folded, h.ranges = h.shaped, h.folds()
	}
	return h.ranges
}

// editedLines are the first and last line that differ between the text that was read and
// another one with as many lines, whose lines start at the offsets in lines. The texts
// share prefix bytes at their start and suffix bytes at their end.
func (h *highlighter) editedLines(text string, lines []int, prefix, suffix int) (first, last int) {
	lineOf := func(lines []int, at int) int { return sort.SearchInts(lines, at+1) - 1 }
	return lineOf(h.lines, prefix), max(lineOf(h.lines, len(h.text)-suffix), lineOf(lines, len(text)-suffix))
}

// foldShape is what folding depends on in the lines from first to last: where brackets,
// semicolons and keywords are, and what else stands between them. The tokens before and
// after those lines are counted, as a quote that was typed takes in what follows it.
func (h *highlighter) foldShape(first, last int) string {
	start, end := h.lines[first], len(h.text)
	if last+1 < len(h.lines) {
		end = h.lines[last+1]
	}
	from := sort.Search(len(h.tokens), func(i int) bool { return h.tokens[i].End > start })
	to := sort.Search(len(h.tokens), func(i int) bool { return h.tokens[i].Start >= end })
	var shape strings.Builder
	line, previous := -1, ""
	for i := from; i < to; i++ {
		token := h.tokens[i]
		word := h.text[token.Start:token.End]
		what := "x"
		switch {
		case token.kind == commentToken:
			if what = "c"; regionMark.MatchString(word) {
				what = word
			}
		case token.kind == wordToken && h.inks[i] != identifierInk && keyword(word) != "":
			what = keyword(word)
		case token.kind == symbolToken && (word == "(" || word == ")" || word == ";"):
			what = word
		}
		if at := h.lineOf(token.Start); at != line {
			line, previous = at, ""
			shape.WriteString("\n" + strconv.Itoa(at) + " ")
		}
		// One name more or less between two of the others changes nothing.
		if what != previous || what != "x" && what != "c" {
			shape.WriteString(what + " ")
		}
		previous = what
	}
	// The body that a DO runs ends at the next tag like its first, wherever that is.
	if lines := h.text[start:end]; strings.Contains(lines, "$") {
		shape.WriteString(lines)
	}
	after := 0
	if to < len(h.tokens) {
		after = len(h.text) - h.tokens[to].Start
	}
	return strings.Join(slices.Concat([]string{strconv.Itoa(from), strconv.Itoa(len(h.tokens) - to), strconv.Itoa(after)}, []string{shape.String()}), " ")
}
