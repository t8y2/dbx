package main

import (
	"strings"
)

// sqlPosition is what SQL expects where the caret is.
type sqlPosition uint8

const (
	statementPosition  sqlPosition = iota // the start of a statement
	tablePosition                         // the name of a table
	expressionPosition                    // a value: a column, a function
	clausePosition                        // after a table or a value: the next clause or an operator
	insertPosition                        // the columns of INSERT INTO table (
	updatePosition                        // the column that SET assigns
	typePosition                          // the type of a column that is being defined
)

// tableReference is a table a statement reads, and what the statement calls it.
type tableReference struct {
	schema, name, alias string
	columns             []string // of a common table expression, which only the statement knows
	common              bool
	scope               int
}

// sqlContext is what completion has to know of the statement around the caret.
type sqlContext struct {
	position  sqlPosition
	start     int      // where the word that is being typed starts
	prefix    string   // that word up to the caret
	qualifier []string // the names in front of it, each followed by a dot
	previous  string   // the word or symbol before all of that, in upper case
	following string   // the word after the one that is being typed, in upper case
	verb      string   // the first keyword of the statement
	tables    []tableReference
	common    []tableReference // the common table expressions
	target    *tableReference  // what INSERT or UPDATE writes
	aliases   bool             // a table named here takes an alias
}

// readContext reads the statement around the caret. It reports false in a string and in
// a comment, where nothing is completed.
func readContext(d *dialect, sql string, caret int) (sqlContext, bool) {
	return contextIn(d, sql, caret, d.tokenize(sql))
}

// contextAt is readContext of the text in the editor, whose tokens are kept from one
// edit to the next: lexing a long script again for each key would be felt.
func (e *sqlEditor) contextAt(sql string, caret int) (sqlContext, bool) {
	if e.dialect.requests {
		return readContext(e.dialect, sql, caret)
	}
	e.highlight.update(e.dialect, sql)
	return contextIn(e.dialect, sql, caret, e.highlight.tokens)
}

func contextIn(d *dialect, sql string, caret int, tokens []token) (sqlContext, bool) {
	first, last := 0, len(tokens)
	for i, token := range tokens {
		if token.kind == symbolToken && sql[token.Start] == ';' {
			if token.End <= caret {
				first = i + 1
			} else {
				last = i
				break
			}
		}
		inside := token.Start < caret && caret < token.End
		open := token.End == caret && (token.kind == commentToken && !strings.HasSuffix(sql[token.Start:token.End], "*/") ||
			token.kind == stringToken && (token.End-token.Start == 1 || sql[token.End-1] != '\''))
		if (token.kind == stringToken || token.kind == commentToken) && (inside || open) {
			return sqlContext{}, false
		}
	}
	r := contextReader{dialect: d, sql: sql, caret: caret}
	for _, token := range tokens[first:last] {
		if token.kind != commentToken {
			r.tokens = append(r.tokens, token)
		}
	}
	return r.read(), true
}

type contextReader struct {
	dialect *dialect
	sql     string
	caret   int
	tokens  []token
	context sqlContext
}

func (r *contextReader) text(i int) string {
	if i < 0 || i >= len(r.tokens) {
		return ""
	}
	return r.sql[r.tokens[i].Start:r.tokens[i].End]
}

// word is a token in upper case, or empty when it is no plain word.
func (r *contextReader) word(i int) string {
	if i < 0 || i >= len(r.tokens) || r.tokens[i].kind != wordToken {
		return ""
	}
	return strings.ToUpper(r.text(i))
}

// name is the token as an identifier without its quotes, or empty.
func (r *contextReader) name(i int) string {
	if i < 0 || i >= len(r.tokens) {
		return ""
	}
	text := r.text(i)
	switch r.tokens[i].kind {
	case quotedToken:
		return strings.Trim(text, "\"`[]")
	case wordToken:
		if r.dialect.classify(text) != keywordWord || partOfName(r.sql, r.tokens[i]) {
			return text
		}
	}
	return ""
}

func (r *contextReader) read() sqlContext {
	c := &r.context
	before := 0 // the tokens in front of the caret
	for before < len(r.tokens) && r.tokens[before].End <= r.caret {
		before++
	}
	c.start = r.caret
	if before < len(r.tokens) && r.tokens[before].kind == wordToken && r.tokens[before].Start < r.caret {
		c.start = r.tokens[before].Start // the caret is in a word
	} else if before > 0 && r.tokens[before-1].kind == wordToken && r.tokens[before-1].End == r.caret {
		before--
		c.start = r.tokens[before].Start
	}
	c.prefix = r.sql[c.start:r.caret]
	c.following = r.word(before)
	if c.prefix != "" {
		c.following = r.word(before + 1)
	}
	for before >= 2 && r.text(before-1) == "." && r.tokens[before-1].End == c.start-len(strings.Join(c.qualifier, "."))-min(len(c.qualifier), 1) {
		part := r.text(before - 2)
		c.qualifier = append([]string{strings.Trim(part, "\"`[]")}, c.qualifier...)
		before -= 2
		if part != c.qualifier[0] {
			break // a quoted name: its length is not what was typed
		}
	}
	c.verb = r.word(0)
	c.previous = strings.ToUpper(r.text(before - 1))
	r.readTables(before)
	r.readPosition(before)
	return *c
}

// readTables collects the tables in the scopes the caret is in: a subquery sees the
// tables of the query around it, and not the other way around.
func (r *contextReader) readTables(caret int) {
	scopes, next := []int{0}, 0
	open := map[int]bool{0: true}
	var all []tableReference
	for i := 0; i < len(r.tokens); i++ {
		if i == caret {
			open = make(map[int]bool)
			for _, scope := range scopes {
				open[scope] = true
			}
		}
		switch r.text(i) {
		case "(":
			next++
			scopes = append(scopes, next)
			continue
		case ")":
			if len(scopes) > 1 {
				scopes = scopes[:len(scopes)-1]
			}
			continue
		}
		word := r.word(i)
		if word == "AS" && r.text(i+1) == "(" && r.name(i-1) != "" && r.verb() == "WITH" {
			r.context.common = append(r.context.common, tableReference{name: r.name(i - 1), columns: r.projection(i + 2), common: true})
			continue
		}
		if word != "FROM" && word != "JOIN" && word != "INTO" && word != "UPDATE" && word != "USING" {
			continue
		}
		for {
			if r.word(i+1) == "ONLY" {
				i++
			}
			if i+1 == caret || r.name(i+1) == "" {
				break // the name that is being typed
			}
			i++
			reference := tableReference{name: r.name(i), scope: scopes[len(scopes)-1]}
			for r.text(i+1) == "." && r.name(i+2) != "" {
				i += 2
				reference.schema, reference.name = reference.name, r.name(i)
			}
			if r.text(i+1) == "(" && word != "INTO" {
				break
			}
			if r.word(i+1) == "AS" {
				i++
			}
			if alias := r.name(i + 1); alias != "" && i+1 != caret {
				i++
				reference.alias = alias
			}
			all = append(all, reference)
			if (word == "INTO" || word == "UPDATE") && r.context.target == nil {
				r.context.target = &all[len(all)-1]
			}
			if r.text(i+1) != "," || word != "FROM" && word != "USING" {
				break
			}
			i++
		}
	}
	for _, reference := range all {
		if !open[reference.scope] {
			continue
		}
		for _, common := range r.context.common {
			if reference.schema == "" && strings.EqualFold(common.name, reference.name) {
				reference.columns, reference.common = common.columns, true
			}
		}
		r.context.tables = append(r.context.tables, reference)
	}
	if r.context.target != nil {
		target := *r.context.target
		r.context.target = &target
	}
}

func (r *contextReader) verb() string { return r.word(0) }

// projection is the names of the columns that the query starting at token i returns, as
// far as they can be read from it.
func (r *contextReader) projection(i int) []string {
	var names []string
	depth, last := 0, ""
	if r.word(i) != "SELECT" {
		return nil
	}
	for i++; i < len(r.tokens); i++ {
		text := r.text(i)
		switch {
		case text == "(":
			depth++
		case text == ")" && depth > 0:
			depth--
			last = ""
		case depth > 0:
		case text == "," || r.word(i) == "FROM" || text == ")":
			if last != "" {
				names = append(names, last)
			}
			last = ""
			if text != "," {
				return names
			}
		case r.word(i-1) == "AS":
			last = strings.Trim(text, "\"`[]") // a name, even when it is a keyword too
		default:
			last = r.name(i)
		}
	}
	return names
}

// readPosition tells what is expected at the token caret from the ones before it.
func (r *contextReader) readPosition(caret int) {
	c := &r.context
	clause, opener := r.clause(caret)
	afterComma := c.previous == ","
	switch {
	case caret == 0:
		c.position = statementPosition
	case c.previous == "FROM" || c.previous == "JOIN" || c.previous == "INTO" || c.previous == "UPDATE" || c.previous == "ONLY" ||
		afterComma && clause == "FROM":
		c.position = tablePosition
		c.aliases = c.verb == "SELECT" || c.verb == "WITH" || c.verb == "EXPLAIN"
	case (c.previous == "TABLE" || c.previous == "VIEW" || c.previous == "TRUNCATE" || c.previous == "EXISTS" && clause != "WHERE") && c.verb != "CREATE" && c.verb != "SELECT":
		c.position = tablePosition
	case opener == "INTO" && (c.previous == "(" || afterComma):
		c.position = insertPosition
	case clause == "SET" && (c.previous == "SET" || afterComma):
		c.position = updatePosition
	case c.verb == "CREATE" && opener == "TABLE" && r.name(caret-1) != "" && (r.text(caret-2) == "(" || r.text(caret-2) == ","):
		c.position = typePosition
	case r.operand(caret - 1):
		c.position = clausePosition
	default:
		c.position = expressionPosition
	}
}

// operand reports a token that ends a value or a table, so that an operator or a clause
// has to follow.
func (r *contextReader) operand(i int) bool {
	switch r.tokens[i].kind {
	case quotedToken, stringToken, numberToken:
		return true
	case wordToken:
		word := r.word(i)
		return r.name(i) != "" || word == "NULL" || word == "TRUE" || word == "FALSE" || word == "END"
	}
	text := r.text(i)
	return text == ")" || text == "*" && (r.word(i-1) == "SELECT" || r.text(i-1) == ".")
}

// clause is the last clause that was opened around token i and, inside parentheses, the
// keyword that made them a list: INTO for the columns of an INSERT, TABLE for the ones
// of a CREATE TABLE.
func (r *contextReader) clause(i int) (clause, opener string) {
	depth := 0
	for i--; i >= 0; i-- {
		switch text := r.text(i); text {
		case ")":
			depth++
			continue
		case "(":
			if depth > 0 {
				depth--
				continue
			}
			at := i - 1
			for at > 0 && (r.name(at) != "" || r.text(at) == ".") {
				at--
			}
			return clause, r.word(at)
		}
		if depth > 0 || clause != "" {
			continue
		}
		switch word := r.word(i); word {
		case "SELECT", "FROM", "WHERE", "ON", "HAVING", "SET", "VALUES", "BY", "RETURNING", "LIMIT", "USING":
			if !partOfName(r.sql, r.tokens[i]) {
				clause = word
			}
		case "JOIN":
			clause = "JOIN"
		}
	}
	return clause, ""
}
