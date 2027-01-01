package main

import (
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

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
	// shaped counts the edits that may have changed what folds, and folded is its
	// value when ranges were found.
	shaped, folded int
	ranges         []components.CodeEditorFoldRange
	// base are the inks without those of the names of tables.
	base   []codeInk
	spare  []int
	unused []token // the tokens of the text before, to write the next ones over
}

func (h *highlighter) update(d *dialect, text string) {
	if h.dialect == d && h.text == text {
		return
	}
	lines := append(h.spare[:0], 0)
	for at := 0; ; {
		next := strings.IndexByte(text[at:], '\n')
		if next < 0 {
			break
		}
		at += next + 1
		lines = append(lines, at)
	}
	kept := h.dialect == d && !d.requests && d.language == nil
	prefix, suffix := 0, 0
	if kept {
		prefix, suffix = commonEnds(h.text, text)
	}
	first, last, shape := 0, 0, ""
	if kept && len(lines) == len(h.lines) {
		first, last = h.editedLines(text, lines, prefix, suffix)
		shape = h.foldShape(first, last)
	}
	defer func() {
		if shape == "" || h.foldShape(first, last) != shape {
			h.shaped++
		}
	}()
	before := h.text
	h.dialect, h.text, h.lines, h.spare = d, text, lines, h.lines
	if d.requests {
		h.tokens, h.inks = requestTokens(text)
		return
	}
	if d.language != nil {
		// Its lexer is its own, and reads the whole text.
		h.tokens, h.inks = d.language.tokenize(text), h.inks[:0]
		for _, t := range h.tokens {
			h.inks = append(h.inks, d.inkIn(text, t))
		}
		return
	}
	// What the edit did not reach keeps its tokens, as the lexer has no state between two.
	head := 0
	if kept {
		head = sort.Search(len(h.tokens), func(i int) bool { return h.tokens[i].End+utf8.UTFMax >= prefix })
	}
	old, oldBase := h.tokens, h.base
	tokens := append(h.unused[:0], old[:head]...)
	at, delta := 0, len(text)-len(before)
	if head > 0 {
		at = old[head-1].End
	}
	tail, same := len(old), 0 // where the tokens that are as before begin, in old and new
	for {
		next, ok := d.next(text, at)
		if !ok {
			same = len(tokens)
			break
		}
		// After the edit, and at a start there was before, all goes on as before.
		if kept && next.Start > len(text)-suffix {
			if i, found := slices.BinarySearchFunc(old, next.Start-delta, func(t token, at int) int { return t.Start - at }); found {
				tail, same = i, len(tokens)
				break
			}
		}
		tokens, at = append(tokens, next), next.End
	}
	for _, t := range old[tail:] {
		tokens = append(tokens, token{t.kind, t.Start + delta, t.End + delta})
	}
	base := make([]codeInk, len(tokens))
	if kept {
		copy(base, oldBase[:head])
		copy(base[same:], oldBase[tail:])
	}
	for i := head; i < same; i++ {
		base[i] = d.inkIn(text, tokens[i])
	}
	h.tokens, h.unused, h.base = tokens, old, base
	h.inks = append(h.inks[:0], base...)
	for _, i := range tableNames(d, text, h.tokens) {
		h.inks[i] = tableInk
	}
}

// commonEnds are how many bytes a and b share at their start, and of the rest at their end.
func commonEnds(a, b string) (prefix, suffix int) {
	const block = 1024
	n := min(len(a), len(b))
	for prefix+block <= n && a[prefix:prefix+block] == b[prefix:prefix+block] {
		prefix += block
	}
	for prefix < n && a[prefix] == b[prefix] {
		prefix++
	}
	n -= prefix
	for suffix+block <= n && a[len(a)-suffix-block:len(a)-suffix] == b[len(b)-suffix-block:len(b)-suffix] {
		suffix += block
	}
	for suffix < n && a[len(a)-1-suffix] == b[len(b)-1-suffix] {
		suffix++
	}
	return prefix, suffix
}

// inkIn is the color of a token where it stands in the text.
func (d *dialect) inkIn(text string, t token) codeInk {
	// A part of a dotted name is no keyword, whatever it is called.
	if t.kind == wordToken && partOfName(text, t) {
		return identifierInk
	}
	return d.ink(t, text[t.Start:t.End])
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

// keywords are the words that folding and the names of tables look for.
var keywords = func() map[string]string {
	words := map[string]string{}
	for _, word := range strings.Fields("AS BEGIN CASE COMMIT DELETE DISTRIBUTED DO END FROM IF INSERT INTO ISOLATION JOIN LOOP MERGE ONLY PREPARED " +
		"ROLLBACK SELECT START TO TRAN TRANSACTION UNION UPDATE USING WHILE WORK") {
		words[word] = word
	}
	return words
}()

// keyword is word in upper case if it is one of keywords, or "". It copies nothing: it is
// asked for every word of a script after each change.
func keyword(word string) string {
	var upper [16]byte
	if len(word) > len(upper) {
		return ""
	}
	for i := range len(word) {
		c := word[i]
		if 'a' <= c && c <= 'z' {
			c -= 'a' - 'A'
		}
		upper[i] = c
	}
	return keywords[string(upper[:len(word)])]
}

// tableNames finds the tokens that name the tables a statement reads and writes: the
// last part of a name after FROM, JOIN, INTO, UPDATE or USING.
func tableNames(d *dialect, text string, tokens []token) []int {
	var names []int
	word := func(i int) string {
		if i >= len(tokens) || tokens[i].kind != wordToken {
			return ""
		}
		return keyword(text[tokens[i].Start:tokens[i].End])
	}
	symbol := func(i int, s string) bool {
		return i < len(tokens) && tokens[i].kind == symbolToken && text[tokens[i].Start:tokens[i].End] == s
	}
	name := func(i int) bool {
		return i < len(tokens) && (tokens[i].kind == quotedToken || tokens[i].kind == wordToken && (d.classify(text[tokens[i].Start:tokens[i].End]) != keywordWord || symbol(i+1, ".")))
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
