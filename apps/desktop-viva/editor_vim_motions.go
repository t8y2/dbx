package main

import (
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Where the motions and text objects of Vim lead. Positions are counted in characters, as
// the document counts them.

// vimText is the script as Vim reads it.
type vimText []rune

func (t vimText) lineStart(at int) int {
	for at > 0 && t[at-1] != '\n' {
		at--
	}
	return at
}

// lineEnd is the place of the line break that ends the line, or the end of the text.
func (t vimText) lineEnd(at int) int {
	for at < len(t) && t[at] != '\n' {
		at++
	}
	return at
}

// firstOfLine is the first character of the line that is no space.
func (t vimText) firstOfLine(at int) int {
	i := t.lineStart(at)
	for i < len(t) && (t[i] == ' ' || t[i] == '\t') {
		i++
	}
	return i
}

// clamp keeps the cursor of normal mode on a character: not behind the last one of a line.
func (t vimText) clamp(at int) int {
	at = max(0, min(at, len(t)))
	if end := t.lineEnd(at); at == end && at > t.lineStart(at) {
		at--
	}
	return at
}

// lineNumber counts from zero.
func (t vimText) lineNumber(at int) int {
	n := 0
	for _, r := range t[:min(at, len(t))] {
		if r == '\n' {
			n++
		}
	}
	return n
}

// lineAt is the start of line n, or of the last one.
func (t vimText) lineAt(n int) int {
	at := 0
	for ; n > 0; n-- {
		end := t.lineEnd(at)
		if end == len(t) {
			break
		}
		at = end + 1
	}
	return at
}

func (t vimText) lastLine() int { return t.lineNumber(len(t)) }

// vimClass tells words apart: space, the characters of names, and punctuation. A word of the
// big motions is anything but space.
func vimClass(r rune, big bool) int {
	switch {
	case unicode.IsSpace(r):
		return 0
	case big || r == '_' || unicode.IsLetter(r) || unicode.IsDigit(r):
		return 1
	}
	return 2
}

func (t vimText) emptyLine(at int) bool {
	return (at == 0 || t[at-1] == '\n') && (at == len(t) || t[at] == '\n')
}

// nextWord is w: the start of the word after at. An empty line counts as a word.
func (t vimText) nextWord(at int, big bool) int {
	if at >= len(t) {
		return at
	}
	if c := vimClass(t[at], big); c != 0 {
		for at < len(t) && vimClass(t[at], big) == c {
			at++
		}
	} else {
		at++
		if t.emptyLine(at-1) && t.emptyLine(at) {
			return at
		}
	}
	for at < len(t) && vimClass(t[at], big) == 0 && !t.emptyLine(at) {
		at++
	}
	return at
}

// previousWord is b.
func (t vimText) previousWord(at int, big bool) int {
	for at > 0 {
		at--
		if t.emptyLine(at) {
			return at
		}
		if vimClass(t[at], big) != 0 {
			break
		}
	}
	if at < len(t) {
		for c := vimClass(t[at], big); at > 0 && vimClass(t[at-1], big) == c && c != 0; {
			at--
		}
	}
	return at
}

// wordEnd is e.
func (t vimText) wordEnd(at int, big bool) int {
	at++
	for at < len(t) && vimClass(t[at], big) == 0 {
		at++
	}
	if at >= len(t) {
		return max(len(t)-1, 0)
	}
	for c := vimClass(t[at], big); at+1 < len(t) && vimClass(t[at+1], big) == c; {
		at++
	}
	return at
}

// previousWordEnd is ge.
func (t vimText) previousWordEnd(at int, big bool) int {
	if at < len(t) {
		if c := vimClass(t[at], big); c != 0 {
			for at > 0 && vimClass(t[at-1], big) == c {
				at--
			}
		}
	}
	for at > 0 {
		at--
		if vimClass(t[at], big) != 0 || t.emptyLine(at) {
			break
		}
	}
	return at
}

// find is f, F, t and T: the count'th char on the line, or -1.
func (t vimText) find(at int, char rune, command string, count int, again bool) int {
	forward := command == "f" || command == "t"
	till := command == "t" || command == "T"
	step := 1
	if !forward {
		step = -1
	}
	i := at
	if again && till {
		i += step // or ; would stay before the same one
	}
	for i += step; i >= t.lineStart(at) && i < t.lineEnd(at); i += step {
		if t[i] != char {
			continue
		}
		if count--; count == 0 {
			if till {
				return i - step
			}
			return i
		}
	}
	return -1
}

var vimBrackets = map[rune]rune{'(': ')', '[': ']', '{': '}'}

// matching is %: the bracket that belongs to the first one at or after at on its line, or -1.
func (t vimText) matching(at int) int {
	for ; at < t.lineEnd(at); at++ {
		r := t[at]
		if closing, ok := vimBrackets[r]; ok {
			return t.closingFrom(at+1, r, closing)
		}
		for open, closing := range vimBrackets {
			if r == closing {
				return t.openingFrom(at-1, open, closing)
			}
		}
	}
	return -1
}

func (t vimText) closingFrom(at int, open, closing rune) int {
	for depth := 0; at < len(t); at++ {
		switch t[at] {
		case open:
			depth++
		case closing:
			if depth == 0 {
				return at
			}
			depth--
		}
	}
	return -1
}

func (t vimText) openingFrom(at int, open, closing rune) int {
	for depth := 0; at >= 0; at-- {
		switch t[at] {
		case closing:
			depth++
		case open:
			if depth == 0 {
				return at
			}
			depth--
		}
	}
	return -1
}

// paragraph is { and }: the next empty line in a direction, or the end of the text.
func (t vimText) paragraph(at int, forward bool) int {
	step := -1
	if forward {
		step = 1
	}
	line := t.lineNumber(at)
	blank := func(n int) bool { return t.emptyLine(t.lineAt(n)) }
	last := t.lastLine()
	// The empty lines the cursor is in do not end what it is in.
	for line >= 0 && line <= last && blank(line) {
		line += step
	}
	for line >= 0 && line <= last && !blank(line) {
		line += step
	}
	switch {
	case line < 0:
		return 0
	case line > last:
		return max(len(t)-1, 0)
	}
	return t.lineAt(line)
}

// object is the text object named by around ("i" or "a") and of, at a position: the range
// [from, to) and whether it is of whole lines.
func (t vimText) object(at int, around bool, of rune, count int) (from, to int, lines, ok bool) {
	switch of {
	case 'w', 'W':
		big := of == 'W'
		if len(t) == 0 {
			return 0, 0, false, false
		}
		at = min(at, len(t)-1)
		from, to = at, at
		c := vimClass(t[at], big)
		same := func(i int) bool { return i >= 0 && i < len(t) && t[i] != '\n' && vimClass(t[i], big) == c }
		for same(from - 1) {
			from--
		}
		for same(to) {
			to++
		}
		for n := 1; n < count && to < len(t); n++ {
			for c = vimClass(t[to], big); same(to); {
				to++
			}
		}
		if around {
			space := func(i int) bool { return i >= 0 && i < len(t) && (t[i] == ' ' || t[i] == '\t') }
			switch {
			case c == 0:
				for d := 0; to < len(t) && d == 0 && t[to] != '\n'; d = 1 {
					for c = vimClass(t[to], big); same(to); {
						to++
					}
				}
			case space(to):
				for space(to) {
					to++
				}
			default:
				for space(from - 1) {
					from--
				}
			}
		}
		return from, to, false, true
	case '"', '\'', '`':
		// The quotes of a line pair up from its start.
		var quotes []int
		for i := t.lineStart(at); i < t.lineEnd(at); i++ {
			if t[i] == of {
				quotes = append(quotes, i)
			}
		}
		for i := 0; i+1 < len(quotes); i += 2 {
			if at <= quotes[i+1] {
				from, to = quotes[i], quotes[i+1]+1
				if !around {
					return from + 1, to - 1, false, true
				}
				for to < len(t) && t[to] == ' ' {
					to++
				}
				return from, to, false, true
			}
		}
		return 0, 0, false, false
	case '(', ')', 'b', '[', ']', '{', '}', 'B', '<', '>':
		open, closing := '(', ')'
		switch of {
		case '[', ']':
			open, closing = '[', ']'
		case '{', '}', 'B':
			open, closing = '{', '}'
		case '<', '>':
			open, closing = '<', '>'
		}
		start := at
		if at < len(t) && t[at] == closing {
			start--
		}
		left := t.openingFrom(min(start, len(t)-1), open, closing)
		for n := 1; n < count && left > 0; n++ {
			left = t.openingFrom(left-1, open, closing)
		}
		if left < 0 {
			return 0, 0, false, false
		}
		right := t.closingFrom(left+1, open, closing)
		if right < 0 {
			return 0, 0, false, false
		}
		if around {
			return left, right + 1, false, true
		}
		return left + 1, right, false, true
	case 'p':
		line, last := t.lineNumber(at), t.lastLine()
		blank := func(n int) bool { return strings.TrimSpace(string(t[t.lineAt(n):t.lineEnd(t.lineAt(n))])) == "" }
		in := blank(line)
		first, end := line, line
		for first > 0 && blank(first-1) == in {
			first--
		}
		for end < last && blank(end+1) == in {
			end++
		}
		if around {
			for end < last && blank(end+1) != in {
				end++
			}
		}
		return t.lineAt(first), t.lineEnd(t.lineAt(end)), true, true
	}
	return 0, 0, false, false
}

// wordUnder is the word that * and # look for: the one at the cursor, or the next one on
// its line.
func (t vimText) wordUnder(at int) string {
	for at < len(t) && t[at] != '\n' && vimClass(t[at], false) != 1 {
		at++
	}
	if at >= len(t) || t[at] == '\n' {
		return ""
	}
	from, to, _, _ := t.object(at, false, 'w', 1)
	return string(t[from:to])
}

// vimPattern is a search as Vim reads one: a pattern without a capital matches both cases.
// What is no regular expression is looked for as it is.
func vimPattern(pattern string) *regexp.Regexp {
	source := strings.NewReplacer(`\<`, `\b`, `\>`, `\b`).Replace(pattern)
	flags := "(?m)"
	if !strings.ContainsFunc(pattern, unicode.IsUpper) {
		flags = "(?mi)"
	}
	found, err := regexp.Compile(flags + source)
	if err != nil {
		found = regexp.MustCompile(flags + regexp.QuoteMeta(pattern))
	}
	return found
}

// matches are the places of a pattern, in characters.
func (t vimText) matches(pattern *regexp.Regexp, most int) [][2]int {
	text := string(t)
	var found [][2]int
	bytes, chars := 0, 0
	at := func(offset int) int {
		for bytes < offset {
			_, size := utf8.DecodeRuneInString(text[bytes:])
			bytes += size
			chars++
		}
		return chars
	}
	for _, match := range pattern.FindAllStringIndex(text, most) {
		if match[1] > match[0] {
			from := at(match[0])
			found = append(found, [2]int{from, at(match[1])})
		}
	}
	return found
}

// searchFrom is where the count'th match after at is, going round the ends of the text.
func (t vimText) searchFrom(pattern *regexp.Regexp, at int, backwards bool, count int) (int, bool) {
	found := t.matches(pattern, -1)
	if len(found) == 0 {
		return at, false
	}
	starts := make([]int, len(found))
	for i, match := range found {
		starts[i] = match[0]
	}
	i, exact := slices.BinarySearch(starts, at)
	switch {
	case backwards:
		i -= count
	case exact:
		i += count
	default:
		i += count - 1
	}
	return starts[((i%len(starts))+len(starts))%len(starts)], true
}
