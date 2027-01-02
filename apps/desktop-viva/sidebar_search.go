package main

import (
	"regexp"
	"slices"
	"strings"
	"unicode"
)

type matchMode uint8

const (
	fuzzyMatch matchMode = iota
	containedMatch
	exactMatch
)

// sidebarSearch is what the search row asks for. Its rules are those of sidebarSearch.ts
// and sidebarSearchTree.ts, without the pinyin of connection names.
type sidebarSearch struct {
	query    string
	mode     matchMode
	regex    bool
	expanded bool // only what open branches show
	pattern  *regexp.Regexp
}

// compile prepares the search. It reports false for a regular expression that is not
// one, which finds nothing.
func (s *sidebarSearch) compile() bool {
	s.pattern = nil
	if !s.regex || s.query == "" {
		return true
	}
	pattern, err := regexp.Compile("(?i)" + s.query)
	if err != nil {
		pattern = regexp.MustCompile(`[^\s\S]`)
	}
	s.pattern = pattern
	return err == nil
}

// score is how well a name matches, or 0.
func (s *sidebarSearch) score(name string) int {
	if s.pattern != nil {
		if s.pattern.MatchString(name) {
			return 95
		}
		return 0
	}
	return matchScore(name, s.query, s.mode)
}

// mark is the part of a text the search matched, to be highlighted: empty when it is
// scattered over the text.
func (s *sidebarSearch) mark(text string) string {
	if s.query == "" {
		return ""
	}
	if s.pattern != nil {
		return s.pattern.FindString(text)
	}
	if s.mode == exactMatch && !strings.EqualFold(text, s.query) {
		return ""
	}
	return s.query
}

// matchScore ranks a name against a query: the whole name, its start, the start of a
// word in it, any part of it, and below those the looser ways people shorten names.
func matchScore(name, query string, mode matchMode) int {
	if query == "" {
		return 0
	}
	original := []rune(name)
	text, wanted := []rune(strings.ToLower(name)), []rune(strings.ToLower(query))
	if len(text) != len(original) { // a letter whose lower case is longer
		original = text
	}
	lower, find := string(text), string(wanted)
	switch {
	case lower == find:
		return 100
	case mode == exactMatch:
		return 0
	case strings.HasPrefix(lower, find):
		return 90
	}
	for i := range text {
		if wordStart(original, i) && hasPrefix(text[i:], wanted) {
			return 80
		}
	}
	if strings.Contains(lower, find) {
		return 70
	}
	if mode != fuzzyMatch || len(wanted) < 2 {
		return 0
	}
	if abbreviates(original, text, wanted) {
		return 60
	}
	if withinWord(original, text, wanted) {
		return 40
	}
	if joined := strings.Map(dropSeparator, lower); joined != lower {
		if strings.HasPrefix(joined, find) {
			return 65
		}
		if strings.Contains(joined, find) {
			return 55
		}
	}
	if joinsWordStarts(original, text, wanted) {
		return 50
	}
	return 0
}

func isSeparator(r rune) bool { return strings.ContainsRune(`_-. /\`, r) }

func dropSeparator(r rune) rune {
	if isSeparator(r) {
		return -1
	}
	return r
}

// wordStart reports whether a word starts at i: after a separator, or where camelCase
// turns to upper case.
func wordStart(name []rune, i int) bool {
	return i == 0 || isSeparator(name[i-1]) || unicode.IsLower(name[i-1]) && unicode.IsUpper(name[i])
}

func hasPrefix(text, prefix []rune) bool {
	return len(text) >= len(prefix) && slices.Equal(text[:len(prefix)], prefix)
}

// abbreviates reports whether query is made of the first letters of words of the name.
func abbreviates(name, text, query []rune) bool {
	at := 0
	for i := range text {
		if at < len(query) && wordStart(name, i) && text[i] == query[at] {
			at++
		}
	}
	return at == len(query)
}

// withinWord reports whether the letters of query are in one word in their order.
func withinWord(name, text, query []rune) bool {
	at := 0
	for i := range text {
		if i > 0 && wordStart(name, i) {
			at = 0
		}
		if text[i] == query[at] {
			if at++; at == len(query) {
				return true
			}
		}
	}
	return false
}

// joinsWordStarts reports whether query is the starts of words put together, of two
// letters or more each: "exclog" is in system_exception_log.
func joinsWordStarts(name, text, query []rune) bool {
	reached := make([]bool, len(query)+1) // the lengths of query some words have made up
	reached[0] = true
	for start := range text {
		if !wordStart(name, start) || isSeparator(text[start]) {
			continue
		}
		end := start + 1
		for end < len(text) && !isSeparator(text[end]) && !wordStart(name, end) {
			end++
		}
		for from := len(query) - 2; from >= 0; from-- { // backwards, so a word is used once
			if !reached[from] {
				continue
			}
			for size := 1; size <= end-start && from+size <= len(query) && text[start+size-1] == query[from+size-1]; size++ {
				if size >= 2 {
					reached[from+size] = true
				}
			}
		}
	}
	return reached[len(query)]
}

// treeRow is a visible node.
type treeRow struct {
	node     *treeNode
	depth    int
	expanded bool
	// found is a row of a search, which opens on its own to show what was found.
	found bool
}

// rows are the visible rows of the tree.
func (t *sidebarTree) rows(roots []*treeNode, search *sidebarSearch, folded map[*treeNode]bool) []treeRow {
	if search.query == "" {
		return t.appendRows(nil, roots, 0)
	}
	return t.appendMatches(nil, search.matches(roots), 0, folded)
}

func (t *sidebarTree) rowsIn(n *treeNode) []*treeNode {
	if t.below == nil {
		return n.children
	}
	return t.below(n)
}

func (t *sidebarTree) appendRows(rows []treeRow, nodes []*treeNode, depth int) []treeRow {
	for _, node := range nodes {
		open := node.expanded && node.loaded
		rows = append(rows, treeRow{node: node, depth: depth, expanded: open && len(node.children) > 0})
		if open {
			rows = t.appendRows(rows, t.rowsIn(node), depth+1)
		}
	}
	return rows
}

// searchMatch is a node a search shows, because it matches or something in it does.
type searchMatch struct {
	node    *treeNode
	score   int
	matches []searchMatch
	whole   bool // all that is in the node shows, as it would without the search
}

func (s *sidebarSearch) matches(nodes []*treeNode) []searchMatch {
	var found []searchMatch
	for _, node := range nodes {
		match := searchMatch{node: node, score: s.nodeScore(node)}
		switch {
		case s.expanded && !node.expanded:
		case match.score > 0 && node.keepsContents():
			match.whole = true
		default:
			match.matches = s.matches(node.children)
		}
		if match.score > 0 || len(match.matches) > 0 {
			found = append(found, match)
		}
	}
	slices.SortStableFunc(found, func(a, b searchMatch) int { return b.score - a.score })
	return found
}

func (s *sidebarSearch) nodeScore(node *treeNode) int {
	if node.kind == moreNode {
		return 0
	}
	if node.kind == usersNode || node.kind == linksNode || node.kind == systemNode || node.kind == gridFSNode { // it is always there
		return 0
	}
	score := s.score(node.shown())
	if s.mode != exactMatch && node.comment != "" {
		score = max(score, s.score(node.comment))
	}
	return score
}

// keepsContents reports whether a match shows all that is in the node, and not only
// what matches too.
func (n *treeNode) keepsContents() bool {
	switch n.kind {
	case connectionGroupNode, connectionNode, databaseNode, schemaNode:
		return true
	case objectNode:
		return n.of == tableKind || n.of == viewKind
	}
	return false
}

func (t *sidebarTree) appendMatches(rows []treeRow, matches []searchMatch, depth int, folded map[*treeNode]bool) []treeRow {
	for _, match := range matches {
		node := match.node
		has := len(match.matches) > 0 || match.whole && node.loaded && len(node.children) > 0
		row := treeRow{node: node, depth: depth, expanded: has && !folded[node], found: has}
		rows = append(rows, row)
		if row.expanded && match.whole {
			rows = t.appendRows(rows, t.rowsIn(node), depth+1)
		} else if row.expanded {
			rows = t.appendMatches(rows, match.matches, depth+1, folded)
		}
	}
	return rows
}

// discover loads what a search has to look through and nobody has opened yet: the
// objects of every schema of the databases in use.
func (t *sidebarTree) discover() {
	for _, root := range t.roots {
		if !root.loaded {
			continue
		}
		for _, node := range root.children {
			if node.kind == schemaNode || node.loaded {
				t.discoverIn(node)
			}
		}
	}
}

func (t *sidebarTree) discoverIn(n *treeNode) {
	switch n.kind {
	case databaseNode, schemaNode:
	case groupNode:
		if !n.loaded && !n.loading && n.failure == "" {
			t.load(n, nil)
		}
		return
	default:
		return
	}
	if !n.loaded {
		if !n.loading && n.failure == "" {
			t.load(n, func() { t.discoverIn(n) })
		}
		return
	}
	for _, child := range n.children {
		t.discoverIn(child)
	}
}
