package main

import (
	"strings"
	"unicode"
)

// completionScore says how well query fits a candidate, more being better, and is negative
// when it does not. It follows computeMatchScore of the web client's sqlCompletion.ts.
func completionScore(candidate, query string) float64 {
	if query == "" {
		return 1
	}
	c, q := strings.ToLower(candidate), strings.ToLower(query)
	length := float64(len(c))
	if c == q {
		return 3000 - length
	}
	if strings.HasPrefix(c, q) {
		return 2000 - length
	}
	if initials := identifierInitials(candidate); strings.HasPrefix(initials, q) {
		if initials == q {
			return 2800 - length
		}
		return 2400 - length
	}
	if at := strings.Index(c, q); at >= 0 {
		bonus := max(0, 180-float64(at)*12)
		if identifierBoundary(candidate, at) {
			bonus = 400
		}
		return 900 + bonus - length
	}
	next, gaps, first, bonus := 0, 0, -1, 0.0
	for _, r := range q {
		at := strings.IndexRune(c[next:], r)
		if at < 0 {
			return -1
		}
		at += next
		if first < 0 {
			first = at
		}
		if identifierBoundary(candidate, at) {
			bonus += 40
		}
		gaps += at - next
		next = at + len(string(r))
	}
	early := max(0, 700-float64(first)*35) + bonus
	if gaps >= len(q) {
		return 400 + early*0.3 - float64(gaps)*20 - length
	}
	return 1200 + early - float64(gaps)*10 - length
}

// matchedBytes marks the bytes of the candidate that the query stands for.
func matchedBytes(candidate, query string) []bool {
	marks := make([]bool, len(candidate))
	c, q := strings.ToLower(candidate), strings.ToLower(query)
	if len(c) != len(candidate) || q == "" {
		return marks
	}
	if at := strings.Index(c, q); at >= 0 {
		for i := range len(q) {
			marks[at+i] = true
		}
		return marks
	}
	next := 0
	for _, r := range q {
		at := strings.IndexRune(c[next:], r)
		if at < 0 {
			return make([]bool, len(candidate))
		}
		for i := range len(string(r)) {
			marks[next+at+i] = true
		}
		next += at + len(string(r))
	}
	return marks
}

// identifierWords splits a name at its separators and where its case turns.
func identifierWords(name string) []string {
	var spaced strings.Builder
	lowerBefore := false
	for _, r := range name {
		if unicode.IsUpper(r) && lowerBefore {
			spaced.WriteByte('_')
		}
		lowerBefore = r < unicode.MaxASCII && (unicode.IsLower(r) || unicode.IsDigit(r))
		spaced.WriteRune(unicode.ToLower(r))
	}
	return strings.FieldsFunc(spaced.String(), func(r rune) bool { return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9') })
}

func identifierInitials(name string) string {
	var initials []byte
	for _, word := range identifierWords(name) {
		initials = append(initials, word[0])
	}
	return string(initials)
}

func identifierBoundary(name string, at int) bool {
	if at <= 0 || at >= len(name) {
		return at <= 0
	}
	before, here := rune(name[at-1]), rune(name[at])
	alphanumeric := unicode.IsLetter(before) || unicode.IsDigit(before)
	return !alphanumeric || !unicode.IsUpper(before) && unicode.IsUpper(here)
}

// tableAlias is a short name for a table that is none of the taken ones and no keyword.
func tableAlias(d *dialect, table string, taken map[string]bool) string {
	words := identifierWords(table)
	if len(words) == 0 {
		return ""
	}
	name := words[0]
	head := func(length int) string { return name[:min(length, len(name))] }
	var candidates []string
	if len(words) > 1 {
		candidates = []string{identifierInitials(table), head(2), head(3)}
	} else {
		consonants := strings.Map(func(r rune) rune {
			if strings.ContainsRune("aeiou0123456789", r) {
				return -1
			}
			return r
		}, name[1:])
		if len(name) <= 3 {
			candidates = append(candidates, name)
		}
		if consonants != "" {
			candidates = append(candidates, name[:1]+consonants[:1])
		}
		candidates = append(candidates, head(2))
		if len(consonants) > 1 {
			candidates = append(candidates, name[:1]+consonants[:2])
		}
		candidates = append(candidates, head(3))
	}
	for _, candidate := range candidates {
		if d.classify(candidate) == keywordWord {
			continue
		}
		for number := 2; taken[candidate]; number++ {
			candidate = strings.TrimRight(candidate, "0123456789") + string(rune('0'+number%10))
			if number > 9 {
				return ""
			}
		}
		return candidate
	}
	return ""
}
