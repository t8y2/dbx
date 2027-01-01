package main

import (
	"slices"
	"sort"
	"strings"

	"github.com/vivaui/viva/components"
	textedit "github.com/vivaui/viva/text"
)

// highlighter colors a document. It reads the whole text once after each change,
// because a string or a comment can start many lines above the one that is painted.
type highlighter struct {
	dialect *dialect
	text    string
	tokens  []token
	inks    []codeInk // one for each token
	lines   []int     // where each line starts
	wrong   []textedit.Span
}

func (h *highlighter) update(d *dialect, text string) {
	if h.dialect == d && h.text == text {
		return
	}
	h.dialect, h.text = d, text
	h.lines = append(h.lines[:0], 0)
	for at := range len(text) {
		if text[at] == '\n' {
			h.lines = append(h.lines, at+1)
		}
	}
	if d.requests {
		h.tokens, h.inks = requestTokens(text)
		return
	}
	h.tokens = d.tokenize(text)
	h.inks = make([]codeInk, len(h.tokens))
	for i, token := range h.tokens {
		h.inks[i] = d.ink(token, text[token.Start:token.End])
		// A part of a dotted name is no keyword, whatever it is called.
		if token.kind == wordToken && partOfName(text, token) {
			h.inks[i] = identifierInk
		}
	}
	if d.language != nil {
		return
	}
	for _, i := range tableNames(d, text, h.tokens) {
		h.inks[i] = tableInk
	}
}

func (d *dialect) ink(token token, word string) codeInk {
	switch token.kind {
	case quotedToken:
		return identifierInk
	case stringToken:
		return stringInk
	case numberToken:
		return numberInk
	case commentToken:
		return noteInk
	case wordToken:
		switch d.classify(word) {
		case keywordWord:
			if d.builtin(word) {
				return builtinInk
			}
			return keywordInk
		case typeWord:
			return typeInk
		}
		return identifierInk
	}
	if strings.Contains("*=<>!|+-/%&^~@?", word) {
		return operatorInk
	}
	return plainInk
}

// line is the colors of one line for the code editor.
func (h *highlighter) line(_ string, index int, line string, runs []components.CodeEditorRun) []components.CodeEditorRun {
	if index >= len(h.lines) {
		return runs
	}
	start := h.lines[index]
	end := start + len(line)
	first := sort.Search(len(h.tokens), func(i int) bool { return h.tokens[i].End > start })
	for i := first; i < len(h.tokens) && h.tokens[i].Start < end; i++ {
		color, colored := codeColors[h.inks[i]], h.inks[i] != plainInk
		if slices.ContainsFunc(h.wrong, func(span textedit.Span) bool { return span.Start < h.tokens[i].End && h.tokens[i].Start < span.End }) {
			color, colored = failedFill, true
		}
		if colored {
			runs = append(runs, components.CodeEditorRun{
				Start: max(h.tokens[i].Start, start) - start, End: min(h.tokens[i].End, end) - start, Color: color,
			})
		}
	}
	return runs
}

// tableNames finds the tokens that name the tables a statement reads and writes: the
// last part of a name after FROM, JOIN, INTO, UPDATE or USING.
func tableNames(d *dialect, text string, tokens []token) []int {
	var names []int
	word := func(i int) string {
		if i >= len(tokens) || tokens[i].kind != wordToken {
			return ""
		}
		return strings.ToUpper(text[tokens[i].Start:tokens[i].End])
	}
	symbol := func(i int, s string) bool {
		return i < len(tokens) && tokens[i].kind == symbolToken && text[tokens[i].Start:tokens[i].End] == s
	}
	name := func(i int) bool {
		return i < len(tokens) && (tokens[i].kind == quotedToken || tokens[i].kind == wordToken && (d.classify(word(i)) != keywordWord || symbol(i+1, ".")))
	}
	part := func(i int) bool {
		return i < len(tokens) && (tokens[i].kind == quotedToken || tokens[i].kind == wordToken)
	}
	for i := 0; i < len(tokens); i++ {
		introducer := word(i)
		switch introducer {
		case "FROM", "JOIN", "INTO", "UPDATE", "USING":
		default:
			continue
		}
		for {
			if word(i+1) == "ONLY" {
				i++
			}
			if !name(i + 1) {
				break
			}
			i++
			for symbol(i+1, ".") && part(i+2) {
				i += 2
			}
			if symbol(i+1, "(") && introducer != "INTO" {
				break // a function that returns rows
			}
			names = append(names, i)
			// An alias, then the next table of a list.
			next := i + 1
			if word(next) == "AS" {
				next++
			}
			if name(next) {
				next++
			}
			if !symbol(next, ",") || introducer != "FROM" && introducer != "USING" {
				break
			}
			i = next
		}
	}
	return names
}
