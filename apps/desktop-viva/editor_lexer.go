package main

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

type tokenKind uint8

const (
	wordToken tokenKind = iota
	quotedToken
	stringToken
	numberToken
	commentToken
	symbolToken
)

// token is a piece of SQL: text[Start:End]. Space between tokens is left out.
type token struct {
	kind       tokenKind
	Start, End int
}

// tokenize splits SQL the way the web client's highlighter does. Text that is not
// finished, such as an open string, ends with the text.
func (d *dialect) tokenize(sql string) []token {
	if d.language != nil {
		return d.language.tokenize(sql)
	}
	tokens := make([]token, 0, len(sql)/5)
	for at := 0; ; {
		next, ok := d.next(sql, at)
		if !ok {
			return tokens
		}
		tokens, at = append(tokens, next), next.End
	}
}

// next reads the first token from at. It looks no further than the character after it,
// unless the token runs to where the text ends.
func (d *dialect) next(sql string, at int) (token, bool) {
	for at < len(sql) {
		start := at
		r, size := utf8.DecodeRuneInString(sql[at:])
		rest := sql[at:]
		kind := symbolToken
		switch {
		case unicode.IsSpace(r):
			at += size
			continue
		case strings.HasPrefix(rest, "--") && !d.slashComments || strings.HasPrefix(rest, "//") && d.slashComments || r == '#' && d.HashComments:
			kind, at = commentToken, lineEnd(sql, at)
		case strings.HasPrefix(rest, "/*"):
			kind, at = commentToken, blockCommentEnd(sql, at)
		case r == '\'':
			kind, at = stringToken, d.stringEnd(sql, at, d.BackslashEscapes)
		case strings.ContainsRune(d.IdentifierQuotes, r) || r == '`' || r == '"':
			kind, at = quotedToken, quotedEnd(sql, at, byte(r))
		case r < utf8.RuneSelf && isDigit(byte(r)) || r == '.' && len(rest) > 1 && isDigit(rest[1]):
			kind, at = numberToken, numberEnd(sql, at)
		case isWordStart(r):
			kind, at = wordToken, wordEnd(sql, at)
			if at < len(sql) && sql[at] == '\'' {
				kind, at = d.prefixed(sql, start, at)
			}
		default:
			at += size
		}
		return token{kind, start, at}, true
	}
	return token{}, false
}

// prefixed is the literal that the word at start introduces when a quote follows it
// at quote, as in E'\n', N'text' and x'ff'.
func (d *dialect) prefixed(sql string, start, quote int) (tokenKind, int) {
	switch strings.ToLower(sql[start:quote]) {
	case "e":
		return stringToken, d.stringEnd(sql, quote, true)
	case "n":
		return stringToken, d.stringEnd(sql, quote, d.BackslashEscapes)
	case "b", "x":
		return numberToken, d.stringEnd(sql, quote, false)
	}
	return wordToken, quote
}

func (d *dialect) stringEnd(sql string, at int, escapes bool) int {
	for at++; at < len(sql); at++ {
		switch {
		case sql[at] == '\\' && escapes:
			at++
		case sql[at] == '\'':
			if at+1 >= len(sql) || sql[at+1] != '\'' {
				return at + 1
			}
			at++
		}
	}
	return len(sql)
}

// quotedEnd is the end of the identifier whose opening quote is at at.
func quotedEnd(sql string, at int, quote byte) int {
	if quote == '[' {
		quote = ']'
	}
	if end := strings.IndexByte(sql[at+1:], quote); end >= 0 {
		return at + 1 + end + 1
	}
	return len(sql)
}

func lineEnd(sql string, at int) int {
	if end := strings.IndexByte(sql[at:], '\n'); end >= 0 {
		return at + end
	}
	return len(sql)
}

func blockCommentEnd(sql string, at int) int {
	depth := 1
	for at += 2; at < len(sql); at++ {
		switch {
		case strings.HasPrefix(sql[at:], "/*"):
			depth++
			at++
		case strings.HasPrefix(sql[at:], "*/"):
			at++
			if depth--; depth == 0 {
				return at + 1
			}
		}
	}
	return len(sql)
}

func numberEnd(sql string, at int) int {
	if strings.HasPrefix(sql[at:], "0x") || strings.HasPrefix(sql[at:], "0X") {
		return wordEnd(sql, at)
	}
	for ; at < len(sql); at++ {
		c := sql[at]
		exponent := c == 'e' || c == 'E'
		if exponent && at+1 < len(sql) && (sql[at+1] == '-' || sql[at+1] == '+') {
			at++
			continue
		}
		if !isDigit(c) && c != '.' && !exponent {
			break
		}
	}
	return at
}

func wordEnd(sql string, at int) int {
	for at < len(sql) {
		r, size := utf8.DecodeRuneInString(sql[at:])
		if !isWordStart(r) && !unicode.IsDigit(r) {
			break
		}
		at += size
	}
	return at
}

func isWordStart(r rune) bool { return r == '_' || unicode.IsLetter(r) }
func isDigit(c byte) bool     { return c >= '0' && c <= '9' }
