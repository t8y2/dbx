package main

import (
	"slices"
	"strings"

	textedit "github.com/vivaui/viva/text"
)

// rewrite replaces a range and keeps the caret where it was, as far as the new text
// allows. A selection covers the new text.
func (e *sqlEditor) rewrite(span textedit.Span, value string) {
	e.focus = true
	if e.text()[span.Start:span.End] == value {
		return
	}
	caret, selected := e.doc().Caret(), e.selection()
	e.replace(span, value)
	if selected.Start != selected.End {
		e.selectBytes(span.Start, span.Start+len(value))
		return
	}
	e.doc().SetSelection(textedit.Range{Start: caret, End: caret})
}

// recase writes the keywords of sql in one case. Types and functions stay as they are.
func (d *dialect) recase(sql string, lower bool) string {
	var out strings.Builder
	at := 0
	tokens := d.tokenize(sql)
	for i, token := range tokens {
		word := sql[token.Start:token.End]
		if token.kind != wordToken || d.classify(word) != keywordWord || d.builtin(word) || partOfName(sql, token) {
			continue
		}
		if i+1 < len(tokens) && sql[tokens[i+1].Start] == '(' && d.Functions[strings.ToUpper(word)] != "" {
			continue
		}
		out.WriteString(sql[at:token.Start])
		if lower {
			out.WriteString(strings.ToLower(word))
		} else {
			out.WriteString(strings.ToUpper(word))
		}
		at = token.End
	}
	return out.String() + sql[at:]
}

// partOfName reports a word next to a dot, which is a name whatever it says.
func partOfName(sql string, word token) bool {
	return word.End < len(sql) && sql[word.End] == '.' || word.Start > 0 && sql[word.Start-1] == '.'
}

// compress puts sql on one line, without comments. An optimizer hint and a comment
// that MySQL executes are code, and what a dollar quote holds is a string.
func (d *dialect) compress(sql string) string {
	var out strings.Builder
	end, quoted := 0, -1
	for _, token := range d.tokenize(sql) {
		if token.Start < quoted {
			continue
		}
		value := sql[token.Start:token.End]
		if token.kind == commentToken && !strings.HasPrefix(value, "/*+") && !strings.HasPrefix(value, "/*!") {
			if strings.HasPrefix(value, "/*") && !strings.HasSuffix(value, "*/") {
				// Without the comment, what it hides would run.
				return out.String() + sql[end:]
			}
			continue
		}
		if token.Start > end && out.Len() > 0 {
			if gap := sql[end:token.Start]; value[0] == '\'' && sql[end-1] == '\'' && strings.Contains(gap, "\n") {
				out.WriteByte('\n') // the line break joins two strings into one
			} else {
				out.WriteByte(' ')
			}
		}
		end = token.End
		if value == "$" {
			if length := dollarQuote(sql[token.Start:]); length > 0 {
				end = token.Start + length
				quoted = end
				value = sql[token.Start:end]
			}
		}
		out.WriteString(value)
	}
	return out.String()
}

// dollarQuote is the length of the dollar-quoted string sql begins with, or 0.
func dollarQuote(sql string) int {
	end := strings.IndexByte(sql[1:], '$') + 2
	if end < 2 || end > 2 && wordEnd(sql, 1) != end-1 {
		return 0
	}
	if closing := strings.Index(sql[end:], sql[:end]); closing >= 0 {
		return end + closing + end
	}
	return len(sql)
}

// changesSchema reports whether a statement of sql changes what completion knows.
func (d *dialect) changesSchema(sql string) bool {
	first := true
	for _, token := range d.tokenize(sql) {
		if token.kind == commentToken {
			continue
		}
		word := sql[token.Start:token.End]
		if first && token.kind == wordToken && slices.Contains([]string{"CREATE", "ALTER", "DROP", "RENAME", "COMMENT"}, strings.ToUpper(word)) {
			return true
		}
		first = word == ";"
	}
	return false
}
