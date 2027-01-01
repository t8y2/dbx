package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/components"
	textedit "github.com/vivaui/viva/text"
)

// columnHints are the names of the columns, shown before the values of INSERT statements
// (insertValueHints.ts of the web client).
type columnHints struct {
	text    string
	found   []components.CodeEditorInlay
	known   int  // the version of the metadata the names were read from
	waiting bool // for the columns of a table that the statement does not name them of
	moved   bool // along with edits, and not read since
}

const maxColumnHints = 1000

// insertValues is an INSERT with values: the table, the columns it names, if it does,
// and where the values of each row begin, also of a row that is still being typed.
type insertValues struct {
	table   []string
	columns []string
	rows    [][]int
}

func (h *columnHints) find(e *sqlEditor, sql string) []components.CodeEditorInlay {
	if !prefs.InsertHints || e.shell() || e.tab.speaksRedis() || takesRequests(e.tab.databaseType()) {
		return nil
	}
	w := e.tab.workspace
	if e.script.reading {
		h.move(sql) // until the statements of a long script are known again
		return h.found
	}
	if h.text == sql && !h.moved && (!h.waiting || h.known == w.metadata.version) {
		return h.found
	}
	h.text, h.known, h.waiting, h.moved = sql, w.metadata.version, false, false
	h.found = h.found[:0]
	for _, statement := range e.script.statements {
		first, _ := slices.BinarySearchFunc(e.highlight.tokens, statement.Start, func(t token, at int) int { return t.Start - at })
		tokens := e.highlight.tokens[first:]
		if !hasInsert(sql, tokens, statement.End) {
			continue
		}
		insert := readInsert(sql, tokensIn(tokens, textedit.Span{Start: statement.Start, End: statement.End}))
		if insert.rows == nil {
			continue
		}
		if insert.columns == nil {
			insert.columns = h.tableColumns(e, insert.table)
		}
		h.found = appendHints(h.found, insert)
		if len(h.found) >= maxColumnHints {
			break
		}
	}
	return h.found
}

// move keeps the hints outside an edit where their values went.
func (h *columnHints) move(sql string) {
	if h.text == sql {
		return
	}
	prefix, suffix := commonEnds(h.text, sql)
	kept := h.found[:0]
	for _, hint := range h.found {
		switch {
		case hint.Offset < prefix:
			kept = append(kept, hint)
		case hint.Offset >= len(h.text)-suffix:
			hint.Offset += len(sql) - len(h.text)
			kept = append(kept, hint)
		}
	}
	h.text, h.found, h.moved = sql, kept, true
}

// hasInsert spares copying the tokens of a statement that inserts nothing.
func hasInsert(sql string, tokens []token, end int) bool {
	for _, t := range tokens {
		if t.Start >= end {
			break
		}
		if t.kind == wordToken && strings.EqualFold(sql[t.Start:t.End], "insert") {
			return true
		}
	}
	return false
}

func appendHints(hints []components.CodeEditorInlay, insert insertValues) []components.CodeEditorInlay {
	for _, row := range insert.rows {
		for i, at := range row[:min(len(row), len(insert.columns))] {
			if len(hints) == maxColumnHints {
				return hints
			}
			hints = append(hints, components.CodeEditorInlay{Offset: at, Label: insert.columns[i]})
		}
	}
	return hints
}

// tableColumns are the columns of a table once the server has told them.
func (h *columnHints) tableColumns(e *sqlEditor, name []string) []string {
	w, at := e.tab.workspace, e.tab.at
	index := w.metadata.database(w, at)
	s := suggester{workspace: w, at: at, dialect: e.dialect, index: index}
	schema := ""
	if len(name) > 1 {
		schema = name[len(name)-2]
	}
	object := index.table(schema, name[len(name)-1], s.preferredSchema())
	if object == nil {
		h.waiting = index.reading > 0
		return nil
	}
	details := w.metadata.tableColumns(w, at, object)
	if h.waiting = h.waiting || !details.loaded; !details.loaded {
		return nil
	}
	columns := make([]string, len(details.Columns))
	for i, column := range details.Columns {
		columns[i] = unquotedName(column.Apply)
	}
	return columns
}

func unquotedName(name string) string { return strings.Trim(name, "\"`[]") }

// readInsert takes an INSERT apart. It has no rows when there are no values.
func readInsert(sql string, tokens []token) (insert insertValues) {
	table, columns, i := insertHead(sql, tokens)
	if i < 0 {
		return insert
	}
	insert.table = table
	for _, column := range columns {
		name := sql[column.Start:column.End]
		insert.columns = append(insert.columns, unquotedName(name[strings.LastIndexByte(name, '.')+1:]))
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
		var row []int
		for depth, expected := 0, false; i < len(tokens); {
			symbol := text(i)
			if expected && depth == 1 && symbol != "," && symbol != ")" {
				row, expected = append(row, tokens[i].Start), false
			}
			i++
			switch symbol {
			case "(":
				depth++
				expected = expected || depth == 1
			case ")":
				depth--
			case ",":
				expected = expected || depth == 1
			}
			if depth == 0 {
				break
			}
		}
		insert.rows = append(insert.rows, row)
	}
	return insert
}
