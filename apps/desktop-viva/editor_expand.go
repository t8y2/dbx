package main

import (
	"slices"
	"strings"

	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
)

// extendSelection selects what is around the selection: the word, what is between two
// brackets, and them too, the statement and at last everything.
func (e *sqlEditor) extendSelection() {
	sql, selection := e.text(), e.selection()
	best := textedit.Span{Start: 0, End: len(sql)}
	consider := func(start, end int) {
		inside := start <= selection.Start && end >= selection.End && end-start > selection.End-selection.Start
		if inside && end-start < best.End-best.Start {
			best = textedit.Span{Start: start, End: end}
		}
	}
	if word := e.wordAround(selection.Start); word.End > word.Start {
		consider(word.Start, word.End)
	}
	var open []int
	for _, token := range e.highlight.tokens {
		switch token.kind {
		case stringToken, quotedToken:
			consider(token.Start+1, token.End-1)
			consider(token.Start, token.End)
		case numberToken, commentToken:
			consider(token.Start, token.End)
		case symbolToken:
			switch sql[token.Start] {
			case '(', '[':
				open = append(open, token.Start)
			case ')', ']':
				if last := len(open) - 1; last >= 0 {
					consider(open[last]+1, token.Start)
					consider(open[last], token.End)
					open = open[:last]
				}
			}
		}
	}
	if found, ok := e.statement(); ok {
		consider(found.Start, found.End)
	}
	e.selectBytes(best.Start, best.End)
}

// starAt is the * of a SELECT list at a place of the script, or the only one in the
// statement there, with the names and dots before it. It is -1 when there is none.
func starAt(sql string, tokens []token, within statement, caret int) (star int, qualifier string) {
	var stars []int
	code := make([]token, 0, len(tokens))
	for _, token := range tokens {
		if token.kind != commentToken && token.Start >= within.Start && token.End <= within.End {
			code = append(code, token)
		}
	}
	word := func(i int) string {
		if i < 0 || i >= len(code) {
			return ""
		}
		return strings.ToUpper(sql[code[i].Start:code[i].End])
	}
	for i := range code {
		// A product has a value before it, and count(*) a bracket.
		if before := word(i - 1); word(i) != "*" || !slices.Contains([]string{"SELECT", "DISTINCT", "ALL", ",", "."}, before) || !slices.Contains([]string{"FROM", ",", ""}, word(i+1)) {
			continue
		}
		if code[i].Start <= caret && caret <= code[i].End {
			stars = []int{i}
			break
		}
		stars = append(stars, i)
	}
	if len(stars) != 1 {
		return -1, ""
	}
	start := stars[0]
	for start >= 2 && word(start-1) == "." {
		start -= 2
	}
	return code[stars[0]].Start, strings.TrimSuffix(sql[code[start].Start:code[stars[0]].Start], ".")
}

// expandStar writes the columns in place of the * of a SELECT list. It waits for them when
// they have not been read.
func (e *sqlEditor) expandStar() {
	w, sql := e.tab.workspace, e.text()
	unavailable := func() {
		w.toaster.Show(tr("Unable to load columns for this table"), "", ui.ToastDefault)
	}
	found, ok := e.statement()
	star, qualifier := -1, ""
	if ok {
		star, qualifier = starAt(sql, e.highlight.tokens, found, e.caret())
	}
	if star < 0 {
		unavailable()
		return
	}
	context, ok := readContext(e.dialect, sql, star)
	if !ok {
		unavailable()
		return
	}
	s := suggester{workspace: w, at: e.tab.at, dialect: e.dialect, context: context, index: w.metadata.database(w, e.tab.at)}
	columns, waiting := s.starColumns(qualifier)
	switch {
	case waiting:
		version := w.metadata.version
		e.expanding = func() {
			if w.metadata.version != version {
				e.expanding = nil
				if e.text() == sql {
					e.expandStar()
				}
			}
		}
	case len(columns) == 0:
		unavailable()
	default:
		e.replace(textedit.Span{Start: star, End: star + 1}, strings.Join(columns, ", "))
		e.focus = true
	}
}

// starColumns are the columns that * stands for, or `qualifier.*`, as they are written.
func (s *suggester) starColumns(qualifier string) (columns []string, waiting bool) {
	tables := s.context.tables
	if s.index.reading > 0 && len(tables) > 0 {
		for _, table := range tables {
			if !table.common && s.index.table(table.schema, table.name, s.preferredSchema()) == nil {
				return nil, true
			}
		}
	}
	first := true
	for _, table := range tables {
		name := firstText(table.alias, table.name)
		if qualifier != "" && !strings.EqualFold(strings.Trim(qualifier[strings.LastIndexByte(qualifier, '.')+1:], "\"`"), name) {
			continue
		}
		names := table.columns
		if !table.common {
			object := s.index.table(table.schema, table.name, s.preferredSchema())
			if object == nil {
				return nil, false
			}
			details := s.workspace.metadata.tableColumns(s.workspace, s.at, object)
			if !details.loaded {
				return nil, true
			}
			names = nil
			for _, column := range details.Columns {
				names = append(names, column.Apply)
			}
		}
		for _, column := range names {
			switch {
			case qualifier != "" && !first:
				column = qualifier + "." + column
			case qualifier == "" && (len(tables) > 1 || table.alias != "" && prefs.AutoAlias):
				column = name + "." + column
			}
			columns, first = append(columns, column), false
		}
	}
	return columns, false
}
