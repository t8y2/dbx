package main

import (
	"strings"

	textedit "github.com/vivaui/viva/text"
)

// insertPairs marks which column a value of an INSERT is for: with the caret in a value
// that value and its column, and with the caret in a column the values of all rows. It
// follows insertValueHints.ts of the web client.
type insertPairs struct {
	text  string
	caret int
	spans []textedit.Span
}

const maxInsertPairs = 1000

func (p *insertPairs) find(e *sqlEditor) []textedit.Span {
	selection := e.selection()
	if selection.Start != selection.End {
		return nil
	}
	if sql := e.text(); p.text != sql || p.caret != selection.Start {
		p.text, p.caret, p.spans = sql, selection.Start, nil
		if statement, ok := e.script.at(selection.Start); ok {
			p.spans = insertPairsAt(sql, tokensIn(e.highlight.tokens, textedit.Span{Start: statement.Start, End: statement.End}), selection.Start)
		}
	}
	return p.spans
}

// tokensIn are the tokens in a part of the SQL, without the comments.
func tokensIn(tokens []token, span textedit.Span) []token {
	var within []token
	for _, token := range tokens {
		if token.Start >= span.End {
			break
		}
		if token.Start >= span.Start && token.kind != commentToken {
			within = append(within, token)
		}
	}
	return within
}

func insertPairsAt(sql string, tokens []token, caret int) []textedit.Span {
	columns, rows := insertParts(sql, tokens)
	at := func(spans []textedit.Span) int {
		for i, span := range spans {
			if span.Start <= caret && caret <= span.End {
				return i
			}
		}
		return -1
	}
	column := at(columns)
	var pairs []textedit.Span
	for _, row := range rows {
		index := column
		if column < 0 {
			index = at(row)
		}
		if len(row) != len(columns) || index < 0 {
			continue
		}
		if pairs == nil {
			pairs = append(pairs, columns[index])
		}
		if pairs = append(pairs, row[index]); column < 0 || len(pairs) >= maxInsertPairs {
			break
		}
	}
	return pairs
}

// insertParts are the columns that an INSERT names and the values of its complete rows.
func insertParts(sql string, tokens []token) (columns []textedit.Span, rows [][]textedit.Span) {
	_, columns, i := insertHead(sql, tokens)
	if i < 0 || columns == nil {
		return nil, nil
	}
	text := func(i int) string {
		if i >= len(tokens) {
			return ""
		}
		return sql[tokens[i].Start:tokens[i].End]
	}
	for i++; text(i) == "(" || text(i) == ","; {
		if text(i) == "," {
			i++
			continue
		}
		var row []textedit.Span
		if row, i = listItems(sql, tokens, i); row != nil {
			rows = append(rows, row)
		}
	}
	return columns, rows
}

// insertHead reads an INSERT up to its VALUES: the parts of the table's name, the columns
// it names, and the token that says VALUES, or -1 without one.
func insertHead(sql string, tokens []token) (table []string, columns []textedit.Span, values int) {
	text := func(i int) string {
		if i >= len(tokens) {
			return ""
		}
		return sql[tokens[i].Start:tokens[i].End]
	}
	is := func(i int, word string) bool { return strings.EqualFold(text(i), word) }
	name := func(i int) bool {
		return i < len(tokens) && (tokens[i].kind == wordToken || tokens[i].kind == quotedToken)
	}
	i := 0
	for i < len(tokens) && !is(i, "insert") {
		i++
	}
	for i < len(tokens) && !is(i, "into") {
		i++
	}
	i++
	if !name(i) {
		return nil, nil, -1
	}
	table = []string{unquotedName(text(i))}
	for i++; text(i) == "." && name(i+1); i += 2 {
		table = append(table, unquotedName(text(i+1)))
	}
	// Hints of SQL Server and the partition of MySQL and Hive are before the columns.
	for _, word := range []string{"with", "partition"} {
		if is(i, word) && text(i+1) == "(" {
			_, i = listItems(sql, tokens, i+1)
		}
	}
	if is(i, "as") {
		i++
	}
	if name(i) && !is(i, "values") && !is(i, "select") && !is(i, "default") {
		i++
	}
	if text(i) == "(" {
		columns, i = listItems(sql, tokens, i)
	}
	for depth := 0; depth > 0 || !is(i, "values"); i++ {
		switch {
		case i >= len(tokens) || depth == 0 && is(i, "select"):
			return nil, nil, -1
		case text(i) == "(":
			depth++
		case text(i) == ")":
			depth--
		}
	}
	return table, columns, i
}

// listItems is what the commas separate between the parenthesis at a token and the one that
// closes it, and the token after that. There is none when an item is missing or the list
// has no end.
func listItems(sql string, tokens []token, open int) (items []textedit.Span, next int) {
	depth, start, whole := 0, open+1, true
	for i := open; i < len(tokens); i++ {
		symbol := sql[tokens[i].Start:tokens[i].End]
		if symbol == "(" {
			depth++
		}
		if end := symbol == ")" && depth == 1; end || symbol == "," && depth == 1 {
			if start < i {
				items = append(items, textedit.Span{Start: tokens[start].Start, End: tokens[i-1].End})
			} else {
				whole = false
			}
			start = i + 1
			if end {
				if !whole {
					items = nil
				}
				return items, i + 1
			}
		}
		if symbol == ")" {
			depth--
		}
	}
	return nil, len(tokens)
}
