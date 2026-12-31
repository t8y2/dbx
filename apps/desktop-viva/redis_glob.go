package main

import (
	"cmp"
	"strings"
	"unicode"
)

// keyPattern is a pattern of Redis' MATCH, to tell which of the keys that are already here
// it finds. It works on bytes, as the server does.
type keyPattern []globToken

type globToken struct {
	kind   globKind
	value  byte
	negate bool
	ranges [][2]int8 // of a class, by signed bytes as in the server's C
}

type globKind uint8

const (
	literalGlob globKind = iota
	starGlob
	anyGlob
	classGlob
)

const everyKey = "*"

func compileKeyPattern(text string) keyPattern {
	var pattern keyPattern
	for i := 0; i < len(text); i++ {
		switch c := text[i]; {
		case c == '\\' && i+1 < len(text):
			i++
			pattern = append(pattern, globToken{value: text[i]})
		case c == '*':
			if n := len(pattern); n == 0 || pattern[n-1].kind != starGlob {
				pattern = append(pattern, globToken{kind: starGlob})
			}
		case c == '?':
			pattern = append(pattern, globToken{kind: anyGlob})
		case c == '[':
			var class globToken
			class, i = globClass(text, i)
			pattern = append(pattern, class)
		default:
			pattern = append(pattern, globToken{value: c})
		}
	}
	return pattern
}

// globClass reads a class that starts at i and returns where it ends.
func globClass(text string, i int) (globToken, int) {
	class := globToken{kind: classGlob}
	if i++; i < len(text) && text[i] == '^' {
		class.negate = true
		i++
	}
	for ; i < len(text) && text[i] != ']'; i++ {
		from, to := int8(text[i]), int8(text[i])
		if text[i] == '\\' && i+1 < len(text) {
			i++
			from, to = int8(text[i]), int8(text[i])
		} else if i+2 < len(text) && text[i+1] == '-' {
			i += 2
			to = int8(text[i])
		}
		class.ranges = append(class.ranges, [2]int8{min(from, to), max(from, to)})
	}
	return class, i
}

func (t globToken) takes(c byte) bool {
	switch t.kind {
	case literalGlob:
		return t.value == c
	case anyGlob:
		return true
	case classGlob:
		for _, r := range t.ranges {
			if r[0] <= int8(c) && int8(c) <= r[1] {
				return !t.negate
			}
		}
		return t.negate
	}
	return false
}

func (p keyPattern) matches(name string) bool {
	token, at := 0, 0
	star, retry := -1, 0
	for at < len(name) {
		switch {
		case token < len(p) && p[token].takes(name[at]):
			token++
			at++
		case token < len(p) && p[token].kind == starGlob:
			star, retry = token, at
			token++
		case star >= 0:
			retry++
			token, at = star+1, retry
		default:
			return false
		}
	}
	for token < len(p) && p[token].kind == starGlob {
		token++
	}
	return token == len(p)
}

// searchPattern is what is sent for the text of the search field. A fuzzy one finds the
// text anywhere, where * and ? still are wildcards.
func searchPattern(text string, fuzzy bool) string {
	text = strings.TrimSpace(text)
	switch {
	case text == "":
		return everyKey
	case fuzzy:
		return "*" + strings.NewReplacer(`\`, `\\`, "[", `\[`, "]", `\]`).Replace(text) + "*"
	}
	return text
}

// subtreePattern finds the keys below a folder, and only those.
func subtreePattern(path []string, separator string) string {
	return globText(strings.Join(path, separator)+separator) + "*"
}

// globText is a pattern for a text itself.
func globText(text string) string {
	return strings.NewReplacer(`\`, `\\`, "*", `\*`, "?", `\?`, "[", `\[`, "]", `\]`).Replace(text)
}

// collationOrder are the marks in the order browsers sort them, before the digits.
const collationOrder = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$"

func collationRank(r rune) int {
	if i := strings.IndexRune(collationOrder, r); i >= 0 {
		return i + 1
	}
	if r < ' ' {
		return -1
	}
	return int(unicode.ToLower(r)) + 1000
}

// compareLocale sorts names as localeCompare of the web client does, in the default order
// of Unicode for what keys are usually made of.
func compareLocale(a, b string) int {
	x, y := []rune(a), []rune(b)
	for i := range min(len(x), len(y)) {
		if order := cmp.Compare(collationRank(x[i]), collationRank(y[i])); order != 0 {
			return order
		}
	}
	if order := cmp.Compare(len(x), len(y)); order != 0 {
		return order
	}
	return -strings.Compare(a, b) // small letters come first
}
