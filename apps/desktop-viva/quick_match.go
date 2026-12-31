package main

import (
	"math"
	"regexp"
	"strings"
	"unicode"
)

// quickQuery is what is typed in quick open: filters such as kind:table, and the words
// around them. It follows quickSearch.ts.
type quickQuery struct {
	text    string
	filters []quickFilter // in the order they were typed
}

type quickFilter struct{ key, value string }

func (q quickQuery) filter(key string) string {
	for _, filter := range q.filters {
		if filter.key == key {
			return filter.value
		}
	}
	return ""
}

var (
	quickFilterPattern = regexp.MustCompile(`(?i)(^|\s)([a-z][a-z-]*):("[^"]*"|'[^']*'|\S+)`)
	quickFilterNames   = map[string]string{
		"kind": "kind", "type": "kind", "db": "database", "database": "database", "schema": "schema", "comment": "comment",
		"file": "file", "path": "file", "conn": "connection", "connection": "connection", "source": "source",
		"category": "category", "group": "category",
	}
	quickKindNames = map[string]string{
		"field": "column", "fields": "column", "col": "column", "cols": "column", "relation": "table", "relations": "table",
		"sql": "sql_file", "package_body": "package-body",
	}
)

func parseQuickQuery(typed string) quickQuery {
	q := quickQuery{}
	rest, end := "", 0
	for _, at := range quickFilterPattern.FindAllStringSubmatchIndex(typed, -1) {
		key := quickFilterNames[strings.ToLower(typed[at[4]:at[5]])]
		value := typed[at[6]:at[7]]
		if len(value) > 1 && (value[0] == '"' || value[0] == '\'') && value[len(value)-1] == value[0] {
			value = value[1 : len(value)-1]
		}
		if value = strings.TrimSpace(value); key == "" || value == "" {
			continue
		}
		if key == "kind" {
			value = strings.ReplaceAll(strings.ToLower(value), "-", "_")
			if name, ok := quickKindNames[value]; ok {
				value = name
			}
		} else if key == "source" || key == "category" {
			value = strings.ToLower(value)
		}
		rest += typed[end:at[0]] + " "
		end = at[1]
		q.filters = append(q.filters, quickFilter{key, value})
	}
	q.text = strings.Join(strings.Fields(rest+typed[end:]), " ")
	return q
}

// quickMatch is how well a text matches: less is better, and none is no match.
type quickMatch struct {
	score int
	runes []int // the characters to mark
}

const noQuickMatch = math.MaxInt

// matchName matches the name of something as useQuickOpen.ts does in its enhanced mode:
// all of it, the first letters of its words, its start, the starts of its words, a part of
// it, or the letters in their order. The web client also matches Chinese names by the
// first letters of their pinyin.
func matchName(query, name string) quickMatch {
	wanted, text, lower := []rune(strings.ToLower(query)), []rune(name), []rune(strings.ToLower(name))
	if len(lower) != len(text) {
		lower = text // a letter that becomes several in lower case
	}
	run := func(start, count int) []int {
		runes := make([]int, count)
		for i := range runes {
			runes[i] = start + i
		}
		return runes
	}
	if len(wanted) == 0 {
		return quickMatch{}
	}
	rest := min(max(len(text)-len(wanted), 0), 99)
	if string(lower) == string(wanted) {
		return quickMatch{1, run(0, len(text))}
	}
	words := nameWords(text)
	if len(words) == len(wanted) && len(words) > 1 {
		starts := make([]int, len(words))
		for i, word := range words {
			starts[i] = word[0]
		}
		if matchesAt(lower, wanted, starts) {
			return quickMatch{100 + min(len(words), 99), starts}
		}
	}
	if strings.HasPrefix(string(lower), string(wanted)) {
		return quickMatch{200 + rest, run(0, len(wanted))}
	}
	if runes := matchWordStarts(lower, words, wanted); runes != nil {
		return quickMatch{300 + rest, runes}
	}
	if at := strings.Index(string(lower), string(wanted)); at >= 0 {
		start := len([]rune(string(lower)[:at]))
		return quickMatch{400 + min(start, 99), run(start, len(wanted))}
	}
	if len(wanted) < 2 {
		return quickMatch{score: noQuickMatch}
	}
	var runes []int
	for i, r := range lower {
		if len(runes) < len(wanted) && r == wanted[len(runes)] {
			runes = append(runes, i)
		}
	}
	if len(runes) < len(wanted) {
		return quickMatch{score: noQuickMatch}
	}
	span := runes[len(runes)-1] - runes[0] + 1
	return quickMatch{500 + min(span-len(wanted), 99), runes}
}

func matchesAt(text, wanted []rune, places []int) bool {
	for i, place := range places {
		if text[place] != wanted[i] {
			return false
		}
	}
	return true
}

// nameWords are the start and the end of the words of a name, which separators and capitals
// tell apart.
func nameWords(name []rune) (words [][2]int) {
	start := -1
	for i, r := range name {
		if strings.ContainsRune(`_-. /\`, r) {
			if start >= 0 {
				words = append(words, [2]int{start, i})
			}
			start = -1
		} else if start < 0 {
			start = i
		} else if unicode.IsLower(name[i-1]) && unicode.IsUpper(r) {
			words = append(words, [2]int{start, i})
			start = i
		}
	}
	if start >= 0 {
		words = append(words, [2]int{start, len(name)})
	}
	return words
}

// matchWordStarts spreads wanted over the starts of two words or more, leaving out as few
// between them as it can. It returns nil when it does not fit.
func matchWordStarts(name []rune, words [][2]int, wanted []rune) []int {
	type state struct {
		first, last, used int
		runes             []int
	}
	cost := func(s state) int { return (s.last-s.first-s.used+1)*10 + s.used }
	// The best way there is to have matched so much of wanted with so many words.
	best := map[[2]int]state{{0, 0}: {}}
	for i, word := range words {
		next := map[[2]int]state{}
		keep := func(key [2]int, s state) {
			if known, ok := next[key]; !ok || cost(s) < cost(known) {
				next[key] = s
			}
		}
		for key, s := range best {
			keep(key, s)
			runes := s.runes
			for at := word[0]; at < word[1] && key[0]+at-word[0] < len(wanted) && name[at] == wanted[key[0]+at-word[0]]; at++ {
				runes = append(runes[:len(runes):len(runes)], at)
				first := s.first
				if s.used == 0 {
					first = i
				}
				keep([2]int{key[0] + at - word[0] + 1, key[1] + 1}, state{first, i, s.used + 1, runes})
			}
		}
		best = next
	}
	var found *state
	for key, s := range best {
		if key[0] == len(wanted) && s.used > 1 && (found == nil || cost(s) < cost(*found)) {
			found = &s
		}
	}
	if found == nil {
		return nil
	}
	return found.runes
}

// matchText is how well something else than the name matches.
func matchText(query, text string) int {
	query, text = strings.ToLower(query), strings.ToLower(text)
	switch at := strings.Index(text, query); {
	case text == "" || at < 0:
		return noQuickMatch
	case text == query:
		return 5
	case at == 0:
		return 220 + min(len(text)-len(query), 99)
	default:
		return 420 + min(at, 99)
	}
}
