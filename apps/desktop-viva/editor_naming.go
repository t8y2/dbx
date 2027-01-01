package main

import (
	"regexp"
	"strings"
	"unicode/utf8"

	textedit "github.com/vivaui/viva/text"
)

// This is lib/naming of the web client: a selected identifier goes on to the next style,
// camelCase, PascalCase, snake_case, SCREAMING_SNAKE_CASE, kebab-case and round again.

type namingStyle uint8

const (
	camelCase namingStyle = iota
	pascalCase
	snakeCase
	screamingCase
	kebabCase
	namingStyles // how many there are
)

var (
	singleIdentifier = regexp.MustCompile(`^[A-Za-z0-9_$-]+$`)
	separatorRun     = regexp.MustCompile(`[_$-]+`)
)

const identifierSeparators = "_$-"

func styleOf(name string) namingStyle {
	switch {
	case strings.Contains(name, "-"):
		return kebabCase
	case strings.Contains(name, "_") && name == strings.ToUpper(name):
		return screamingCase
	case strings.Contains(name, "_"):
		return snakeCase
	case name[0] >= 'A' && name[0] <= 'Z':
		return pascalCase
	}
	return camelCase
}

// styleWords splits where a word ends without a separator: userName, HTTPServer and
// user2Name. A digit after a letter stays with it, as in sha256.
func styleWords(part string) []string {
	lower := func(i int) bool { return i < len(part) && part[i] >= 'a' && part[i] <= 'z' }
	upper := func(i int) bool { return part[i] >= 'A' && part[i] <= 'Z' }
	var words []string
	start := 0
	for i := 1; i < len(part); i++ {
		if lower(i-1) && upper(i) || upper(i-1) && upper(i) && lower(i+1) || isDigit(part[i-1]) && (lower(i) || upper(i)) {
			words, start = append(words, part[start:i]), i
		}
	}
	return append(words, part[start:])
}

// capitalized begins a word with a capital. Only a word of capitals loses those after it.
func capitalized(word string) string {
	rest := word[1:]
	if word == strings.ToUpper(word) {
		rest = strings.ToLower(rest)
	}
	return strings.ToUpper(word[:1]) + rest
}

// nextNamingStyle is text with its identifier in the style that follows its own. Text that
// is not one identifier, with or without space around it, stays as it is.
func nextNamingStyle(text string) string {
	name := strings.TrimSpace(text)
	if !singleIdentifier.MatchString(name) {
		return text
	}
	// The separators at both ends stay.
	rest := strings.TrimLeft(name, identifierSeparators)
	inner := strings.TrimRight(rest, identifierSeparators)
	var words []string
	for _, part := range separatorRun.Split(inner, -1) {
		if part != "" {
			words = append(words, styleWords(part)...)
		}
	}
	if !strings.ContainsFunc(inner, func(r rune) bool { return r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' }) {
		return text
	}
	style, between := (styleOf(name)+1)%namingStyles, ""
	for i, word := range words {
		switch {
		case style == pascalCase || style == camelCase && i > 0:
			words[i] = capitalized(word)
		case style == screamingCase:
			words[i], between = strings.ToUpper(word), "_"
		default:
			words[i] = strings.ToLower(word)
		}
		switch style {
		case snakeCase:
			between = "_"
		case kebabCase:
			between = "-"
		}
	}
	converted := name[:len(name)-len(rest)] + strings.Join(words, between) + rest[len(inner):]
	return strings.Replace(text, name, converted, 1)
}

// toggleNamingStyle converts what each cursor has selected, as one step that can be undone.
func (e *sqlEditor) toggleNamingStyle() {
	doc := e.doc()
	selections, sql := doc.Selections(), e.text()
	main := doc.Selection()
	var edits []textedit.Replacement
	carets := make([]textedit.Range, len(selections))
	moved, primary := 0, 0
	for i, selected := range selections {
		if selected.Start == min(main.Start, main.End) {
			primary = i
		}
		text := sql[doc.ByteOffset(selected.Start):doc.ByteOffset(selected.End)]
		converted := nextNamingStyle(text)
		start := selected.Start + moved
		carets[i] = textedit.Range{Start: start, End: start + utf8.RuneCountInString(converted)}
		moved += utf8.RuneCountInString(converted) - (selected.End - selected.Start)
		if converted != text {
			edits = append(edits, textedit.Replacement{Range: selected, Text: converted})
		}
	}
	if len(edits) == 0 || doc.ReplaceRanges(edits) != nil {
		return
	}
	doc.SetSelections(carets, primary)
	e.view.Code.Reveal(e.caret())
}
