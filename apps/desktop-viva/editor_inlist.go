package main

import (
	"regexp"
	"strings"

	"github.com/vivaui/viva/ui"
)

// The limits of sqlInListPaste.ts.
const (
	maxListText   = 1 << 20
	maxListValues = 10_000
)

var (
	leadingIn     = regexp.MustCompile(`(?is)^(?:not\s+)?in\b\s*(.*)$`)
	trailingIn    = regexp.MustCompile(`(?i)\b(?:not\s+)?in\s*$`)
	slashValue    = regexp.MustCompile(`^[A-Za-z0-9_.:-]+$`)
	startsWithURL = regexp.MustCompile(`(?i)^[a-z][a-z0-9+.-]*://`)
	slashedDate   = regexp.MustCompile(`^(?:\d{4}/\d{1,2}/\d{1,2}|\d{1,2}/\d{1,2}/\d{4})(?:\D|$)`)
)

// pasteInCondition pastes a list, such as a column of a spreadsheet, as IN ('a', 'b').
func (e *sqlEditor) pasteInCondition() {
	e.focus = true
	source, say := e.clipboard(), func(text string) { e.tab.workspace.toaster.Show(text, "", ui.ToastDefault) }
	if len(source) > maxListText {
		say(trf("Clipboard content is too large. Maximum supported length is %d characters.", maxListText))
		return
	}
	values, explicit := listValues(source)
	switch {
	case len(values) == 0:
		say(tr("Clipboard has no values for an IN condition"))
		return
	case len(values) == 1 && !explicit:
		say(tr("No convertible multi-value list was detected"))
		return
	case len(values) > maxListValues:
		say(trf("Too many values. Maximum supported count is %d.", maxListValues))
		return
	}
	sql := "(" + strings.Join(values, ", ") + ")"
	before := e.text()[:e.selection().Start]
	before = before[strings.LastIndexByte(before, '\n')+1:]
	if !trailingIn.MatchString(before) {
		in := "IN "
		if prefs.lowerCase() {
			in = "in "
		}
		if before != "" && !strings.HasSuffix(before, "(") && strings.TrimRight(before, " \t") == before {
			in = " " + in
		}
		sql = in + sql
	}
	e.insert(sql)
	say(trf("Pasted %d IN condition values", len(values)))
}

// listValues are the values of a list as SQL writes them. explicit is set for one in
// brackets, which can have a single value.
func listValues(source string) (values []string, explicit bool) {
	source = strings.TrimSpace(source)
	if found := leadingIn.FindStringSubmatch(source); found != nil {
		source = strings.TrimSpace(found[1])
	}
	inner := withoutBrackets(source)
	explicit = inner != source
	for _, part := range splitList(inner) {
		part = withoutBrackets(strings.TrimSpace(strings.TrimRight(strings.TrimSpace(part), ";,")))
		if part == "" {
			continue
		}
		quote := part[0]
		switch {
		case len(part) > 1 && (quote == '\'' || quote == '"') && part[len(part)-1] == quote:
			part = strings.ReplaceAll(part[1:len(part)-1], string([]byte{quote, quote}), string(quote))
		case strings.EqualFold(part, "null"):
			values = append(values, "NULL")
			continue
		}
		values = append(values, "'"+strings.ReplaceAll(part, "'", "''")+"'")
	}
	return values, explicit
}

// splitList splits at commas, tabs and line breaks, and a list like 1/2/3 at its slashes.
func splitList(source string) []string {
	slashes := slashList(source)
	var parts []string
	start, quote := 0, byte(0)
	for i := range len(source) {
		switch c := source[i]; {
		case quote != 0:
			if c == quote { // a doubled one opens it again at once
				quote = 0
			}
		case (c == '\'' || c == '"') && (strings.TrimSpace(source[start:i]) == "" || source[i-1] == c):
			quote = c
		case c == ',' || c == '\n' || c == '\r' || c == '\t' || slashes && c == '/':
			parts = append(parts, source[start:i])
			start = i + 1
		}
	}
	return append(parts, source[start:])
}

// slashList reports whether the slashes of a text are between values, and not those of a
// path, an address or a date.
func slashList(source string) bool {
	if !strings.Contains(source, "/") || strings.ContainsAny(source, ",\r\n\t'\"") || source[0] == '/' || startsWithURL.MatchString(source) || slashedDate.MatchString(source) {
		return false
	}
	for _, part := range strings.Split(source, "/") {
		if !slashValue.MatchString(strings.TrimSpace(part)) {
			return false
		}
	}
	return true
}

// withoutBrackets takes off the brackets that are around all of a text.
func withoutBrackets(text string) string {
	for text = strings.TrimSpace(text); bracketed(text); text = strings.TrimSpace(text[1 : len(text)-1]) {
	}
	return text
}

func bracketed(text string) bool {
	if len(text) < 2 || text[0] != '(' || text[len(text)-1] != ')' {
		return false
	}
	depth, quote := 0, byte(0)
	for i := range len(text) {
		switch c := text[i]; {
		case quote != 0:
			if c == quote {
				quote = 0
			}
		case c == '\'' || c == '"':
			quote = c
		case c == '(':
			depth++
		case c == ')':
			depth--
			if depth == 0 && i < len(text)-1 {
				return false
			}
		}
	}
	return depth == 0
}
