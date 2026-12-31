package main

import (
	"bytes"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
)

// nameFilter tells the names that one of the terms of a filter finds. A term is a part of
// the name or a /pattern/flags, and commas stand between them (databaseExportTableFilter.ts).
func nameFilter(filter string) func(name string) bool {
	terms := filterTerms(strings.TrimSpace(filter))
	return func(name string) bool {
		return len(terms) == 0 || slices.ContainsFunc(terms, func(term func(string) bool) bool { return term(name) })
	}
}

func isComma(r rune) bool { return r == ',' || r == '，' }

func filterTerms(filter string) []func(string) bool {
	parts := []string{filter}
	comma := strings.IndexFunc(filter, isComma)
	// A comma inside of one pattern does not divide it.
	if comma >= 0 {
		closed := strings.Contains(filter[min(1, comma):comma], "/")
		if closed || patternOf(filter) == nil {
			parts = strings.FieldsFunc(filter, isComma)
		}
	}
	var terms []func(string) bool
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if pattern := patternOf(part); pattern != nil {
			terms = append(terms, pattern.MatchString)
			continue
		}
		part = strings.ToLower(part)
		terms = append(terms, func(name string) bool { return strings.Contains(strings.ToLower(name), part) })
	}
	return terms
}

var writtenPattern = regexp.MustCompile(`(?s)^/(.*)/([dgimsuvy]*)$`)

// patternOf is a term written as /pattern/flags, or nil. It ignores case, as the web
// client's do.
func patternOf(term string) *regexp.Regexp {
	parts := writtenPattern.FindStringSubmatch(term)
	if parts == nil {
		return nil
	}
	flags := "i"
	for _, flag := range "ms" {
		if strings.ContainsRune(parts[2], flag) {
			flags += string(flag)
		}
	}
	pattern, err := regexp.Compile("(?" + flags + ")" + parts[1])
	if err != nil {
		return nil
	}
	return pattern
}

// sameJSON reports whether the core would be sent the same for a and b.
func sameJSON(a, b any) bool {
	one, _ := json.Marshal(a)
	other, _ := json.Marshal(b)
	return bytes.Equal(one, other)
}
