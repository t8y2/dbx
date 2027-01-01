package main

import (
	"cmp"
	"regexp"
	"slices"
	"strings"
	"unicode"
)

// This is lib/sql/semantic/aliasRename.ts of the web client, with what it reads of
// model.ts and tokens.ts: which names of a statement are one table alias or common table
// expression, so that they can be renamed together. Where it cannot tell, nothing is
// renamed.

const (
	maxRenameBytes  = 128 << 10
	maxRenameTokens = 20_000
	maxRenameBlocks = 256
)

type aliasKind uint8

const (
	aliasWord aliasKind = iota
	aliasQuoted
	aliasSymbol // punctuation and operators
	aliasValue  // strings, numbers, parameters
	aliasComment
)

type aliasToken struct {
	kind       aliasKind
	start, end int
	depth      int // in parentheses; a parenthesis has the depth outside it
	text       string
	word       string // a word in lower case
}

// renameDialect is how a database compares names.
type renameDialect struct {
	id    string
	lexer *dialect
}

func renameDialectFor(databaseType string) renameDialect {
	id := "generic"
	switch databaseType {
	case "postgres", "redshift", "opengauss", "gaussdb", "highgo", "uxdb", "questdb":
		id = "postgres"
	case "mysql", "mariadb", "tidb", "oceanbase", "manticoresearch", "gbase":
		id = "mysql"
	case "sqlserver":
		id = "sqlserver"
	case "sqlite", "rqlite", "turso", "cloudflare-d1":
		id = "sqlite"
	case "duckdb":
		id = "duckdb"
	case "clickhouse":
		id = "clickhouse"
	case "doris", "starrocks":
		id = "doris"
	case "snowflake":
		id = "snowflake"
	case "oracle", "oceanbase-oracle", "dameng", "kingbase", "vastbase", "goldendb", "yashandb":
		id = "oracle"
	}
	return renameDialect{id: id, lexer: dialectFor(databaseType)}
}

// key is what two spellings of one name have in common.
func (d renameDialect) key(t aliasToken) string {
	name := t.text
	if t.kind == aliasQuoted && len(name) >= 2 {
		quote := name[len(name)-1:]
		name = strings.ReplaceAll(name[1:len(name)-1], quote+quote, quote)
	} else {
		switch d.id {
		case "postgres":
			name = strings.ToLower(name)
		case "oracle", "snowflake":
			name = strings.ToUpper(name)
		}
	}
	switch d.id {
	case "mysql", "sqlserver", "sqlite":
		return strings.ToLower(name)
	}
	return name
}

// tokens splits a statement. It reports false when a string, a name or a comment is not
// closed.
func (d renameDialect) tokens(sql string) ([]aliasToken, bool) {
	var tokens []aliasToken
	depth := 0
	for at := 0; ; {
		next, ok := d.lexer.next(sql, at)
		if !ok {
			return tokens, true
		}
		at = next.End
		t := aliasToken{start: next.Start, end: next.End, depth: depth, text: sql[next.Start:next.End]}
		switch next.kind {
		case commentToken:
			if strings.HasPrefix(t.text, "/*") && (len(t.text) < 4 || !strings.HasSuffix(t.text, "*/")) {
				return nil, false
			}
			t.kind = aliasComment
		case stringToken:
			if len(t.text) < 2 || !strings.HasSuffix(t.text, "'") {
				return nil, false
			}
			t.kind = aliasValue
		case quotedToken:
			closing := t.text[:1]
			if closing == "[" {
				closing = "]"
			}
			if len(t.text) < 2 || !strings.HasSuffix(t.text, closing) {
				return nil, false
			}
			t.kind = aliasQuoted
			if d.id == "mysql" && t.text[0] == '"' {
				t.kind = aliasValue // a string there
			}
		case numberToken:
			t.kind = aliasValue
		case wordToken:
			for at < len(sql) && sql[at] == '$' { // a$b is one name
				at = wordEnd(sql, at+1)
			}
			t.end, t.text = at, sql[t.start:at]
			t.kind, t.word = aliasWord, strings.ToLower(t.text)
		default:
			t.kind = aliasSymbol
			switch t.text {
			case "$":
				if tag := dollarTag.FindString(sql[t.start:]); tag != "" {
					closing := strings.Index(sql[t.start+len(tag):], tag)
					if closing < 0 {
						return nil, false
					}
					at = t.start + 2*len(tag) + closing
					t.kind, t.end, t.text = aliasValue, at, sql[t.start:at]
				}
			case ":", "?": // a parameter, whose name is no alias
				at = wordEnd(sql, at)
				t.kind, t.end, t.text = aliasValue, at, sql[t.start:at]
			case "(":
				depth++
			case ")":
				depth = max(0, depth-1)
				t.depth = depth
			}
		}
		tokens = append(tokens, t)
	}
}

func wordSet(list string) map[string]bool {
	set := map[string]bool{}
	for word := range strings.FieldsSeq(list) {
		set[word] = true
	}
	return set
}

var (
	// reservedAliases cannot be a bare alias in one dialect or another.
	reservedAliases     = wordSet("all alter and anti apply as asc between by case connect create cross default delete desc distinct drop else end except exists false fetch for from full group having ilike in inner insert intersect into is join lateral left like limit merge model natural not null offset on or order outer over pivot qualify recursive returning right select semi set start straight_join table tablesample then true union unpivot update using values when where window with")
	setOperators        = wordSet("union intersect except")
	blockBoundaries     = wordSet("select update delete merge insert with")
	statementWords      = wordSet("select insert delete merge create alter drop truncate call exec execute grant revoke")
	tableIntroducers    = wordSet("from join straight_join update into using apply")
	joinModifiers       = wordSet("left right inner outer cross full natural")
	clauseBoundaries    = wordSet("where group having order limit offset union intersect except on set values returning")
	fromBoundaries      = wordSet("where group having order limit offset union intersect except set values returning window qualify fetch for connect start model")
	notAliases          = wordSet("where group having order limit offset union intersect except set values returning window qualify fetch for connect start model on join straight_join left right inner outer cross full natural as select from with using when into lateral tablesample pivot unpivot apply semi anti default then else end and or not")
	tableFunctionNames  = wordSet("table xmltable json_table the read_csv read_parquet read_json unnest")
	updateModifiers     = wordSet("low_priority ignore only")
	conflictActions     = wordSet("abort fail ignore replace rollback")
	deleteModifiers     = wordSet("low_priority quick ignore")
	unquotedAliasSyntax = regexp.MustCompile(`^[\pL_][\pL\pN_$]*$`)
)

func identifier(t aliasToken) bool { return t.kind == aliasWord || t.kind == aliasQuoted }

// statementTokens reads the tokens of one statement.
type statementTokens struct {
	t       []aliasToken
	dialect renameDialect
}

// at is the token at i, or one that is nothing.
func (s statementTokens) at(i int) aliasToken {
	if i < 0 || i >= len(s.t) {
		return aliasToken{kind: aliasSymbol, depth: -1}
	}
	return s.t[i]
}

// closing is the parenthesis that closes the one at open, or -1.
func (s statementTokens) closing(open int) int {
	if s.at(open).text != "(" {
		return -1
	}
	for i := open + 1; i < len(s.t); i++ {
		if s.t[i].text == ")" && s.t[i].depth == s.t[open].depth {
			return i
		}
	}
	return -1
}

// rowSource is something a query reads rows from.
type rowSource struct {
	parts          []int // the tokens of its name, with their schema
	alias          int   // the token of its alias, or -1
	subquery       bool
	function       bool
	mutationTarget bool
}

// groupedScope is a parenthesized join that has an alias of its own.
type groupedScope struct {
	start, end int // tokens
	depth      int
	sources    []rowSource
}

// sourceReader reads the sources of one query block, tokens[first:end].
type sourceReader struct {
	statementTokens
	kind    string // the first word of the block
	grouped []groupedScope
}

// aliasAfter is the alias that follows a source, which may begin with AS.
func (r *sourceReader) aliasAfter(i int) (alias, next int) {
	at := i
	if r.at(at).word == "as" {
		at++
	}
	t := r.at(at)
	if !identifier(t) {
		return -1, i
	}
	following := r.at(at + 1).word
	hint := (t.word == "use" || t.word == "force" || t.word == "ignore") && (following == "index" || following == "key")
	if hint || t.kind == aliasWord && notAliases[t.word] {
		return -1, i
	}
	next = at + 1
	if close := r.closing(next); close >= 0 && r.dialect.id != "sqlserver" {
		next = close + 1 // the names of its columns
	}
	return at, next
}

// qualifiedName reads a name with the schema and database in front of it.
func (r *sourceReader) qualifiedName(i int) (parts []int, next int, ok bool) {
	for identifier(r.at(i)) {
		parts = append(parts, i)
		if r.at(i+1).text != "." {
			return parts, i + 1, true
		}
		i += 2
		if r.dialect.id == "sqlserver" {
			for r.at(i).text == "." { // database..table
				i++
			}
		}
		if !identifier(r.at(i)) {
			return nil, 0, false
		}
	}
	return parts, i, len(parts) > 0
}

// source reads the one source at target.
func (r *sourceReader) source(target int, introducer string) (rowSource, int, bool) {
	none := rowSource{alias: -1}
	if r.dialect.id == "postgres" && r.at(target).word == "lateral" && (introducer == "from" || introducer == "join") {
		if parts, next, ok := r.qualifiedName(target + 1); r.at(target+1).text == "(" || ok && len(parts) > 0 && r.at(next).text == "(" {
			target++
		}
	}
	if r.at(target).word == "only" && identifier(r.at(target+1)) && !notAliases[r.at(target+1).word] {
		target++
	}
	if t := r.at(target); (t.text == "$" || t.text == "#") && r.at(target+1).text == "{" {
		return none, 0, false
	}
	if r.at(target).text == "(" {
		close := r.closing(target)
		if close < 0 {
			return none, 0, false
		}
		alias, next := r.aliasAfter(close + 1)
		return rowSource{alias: alias, subquery: true}, next, alias >= 0
	}
	parts, next, ok := r.qualifiedName(target)
	if !ok {
		return none, 0, false
	}
	mutation := introducer == "update" || introducer == "into" || r.kind == "delete" && introducer == "from"
	if !mutation && r.at(next).text == "(" && (r.dialect.id == "postgres" || tableFunctionNames[strings.ToLower(r.at(parts[len(parts)-1]).text)]) {
		after := next + 1
		if close := r.closing(next); close >= 0 {
			after = close + 1
		}
		if r.dialect.id == "postgres" && r.at(after).word == "with" && r.at(after+1).word == "ordinality" {
			after += 2
		}
		alias, end := r.aliasAfter(after)
		return rowSource{parts: parts, alias: alias, function: true}, end, true
	}
	if r.dialect.id == "oracle" {
		next = r.skipOracleClauses(next)
	}
	alias, end := r.aliasAfter(next)
	if r.dialect.id == "sqlserver" { // WITH (NOLOCK)
		open := end
		if r.at(end).word == "with" && r.at(end+1).text == "(" {
			open++
		}
		if close := r.closing(open); close >= 0 {
			end = close + 1
		}
	}
	return rowSource{parts: parts, alias: alias, mutationTarget: mutation}, end, true
}

// skipOracleClauses passes PARTITION (…) and SAMPLE (…), which stand in front of the alias.
func (r *sourceReader) skipOracleClauses(start int) int {
	arguments := func(open int) (int, bool) {
		if r.at(open).text != "(" {
			return 0, false
		}
		if close := r.closing(open); close >= 0 {
			return close + 1, true
		}
		return len(r.t), true
	}
	i := start
	if word := r.at(i).word; word == "partition" || word == "subpartition" {
		open := i + 1
		if r.at(open).word == "for" {
			open++
		}
		end, ok := arguments(open)
		if !ok {
			return i
		}
		i = end
	}
	if r.at(i).word != "sample" {
		return i
	}
	open := i + 1
	if r.at(open).word == "block" {
		open++
	}
	end, ok := arguments(open)
	if !ok {
		return i
	}
	if r.at(end).word == "seed" {
		if after, ok := arguments(end + 1); ok {
			return after
		}
	}
	return end
}

// list is source, or the sources of a parenthesized join.
func (r *sourceReader) list(target int, introducer string) (sources []rowSource, next int, ok bool) {
	if open := r.at(target); open.text == "(" && open.depth < 128 {
		close := r.closing(target)
		if first := r.at(target + 1).word; close >= 0 && first != "select" && first != "with" {
			inner := &sourceReader{statementTokens: r.statementTokens, kind: r.kind}
			inner.t = r.t[:close]
			sources = inner.sources(target+1, open.depth+1, true)
			r.grouped = append(r.grouped, inner.grouped...)
			alias, _ := r.aliasAfter(close + 1)
			if alias < 0 {
				return sources, close + 1, true
			}
			r.grouped = append(r.grouped, groupedScope{start: target + 1, end: close, depth: open.depth + 1, sources: sources})
		}
	}
	source, next, ok := r.source(target, introducer)
	if !ok {
		return nil, 0, false
	}
	return []rowSource{source}, next, true
}

// sources reads what the block from first reads at depth. joined says that tokens[first]
// follows an opening parenthesis and names a source itself.
func (r *sourceReader) sources(first, depth int, joined bool) []rowSource {
	var found []rowSource
	inFrom := false
	add := func(target int, introducer string) (int, bool) {
		sources, next, ok := r.list(target, introducer)
		if ok {
			found = append(found, sources...)
		}
		return next, ok
	}
	i := first
	if joined {
		inFrom = true
		if next, ok := add(first, "from"); ok {
			i = next
		}
	}
	for ; i < len(r.t); i++ {
		t := r.t[i]
		if t.depth != depth {
			continue
		}
		if r.dialect.id == "mysql" && r.kind == "select" && t.word == "into" {
			inFrom = false
			continue
		}
		mutation := t.word == "update" && r.introducesTarget(i)
		if t.kind == aliasWord {
			if t.word == "from" && (r.kind == "select" || r.kind == "update" || r.kind == "delete") || mutation {
				inFrom = true
			} else if inFrom && fromBoundaries[t.word] {
				inFrom = false
			}
		}
		if inFrom && t.text == "," {
			if next, ok := add(i+1, "from"); ok {
				i = next - 1
			}
			continue
		}
		if !tableIntroducers[t.word] || t.word == "update" && !mutation {
			continue
		}
		target := i + 1
		for joinModifiers[r.at(target).word] {
			target++
		}
		target = r.skipUpdateModifiers(target, t.word)
		introducer := t.word
		for {
			next, ok := add(target, introducer)
			if !ok {
				break
			}
			i = next - 1
			separator := r.at(next)
			if t.word != "from" && t.word != "update" && t.word != "using" || separator.text != "," || separator.depth != depth {
				break
			}
			if introducer == "update" {
				introducer = "from"
			}
			target = next + 1
		}
	}
	return found
}

// maintenanceTarget passes the words of SQL Server's UPDATE STATISTICS.
func (s statementTokens) maintenanceTarget(target int, introducer string) int {
	if s.dialect.id != "sqlserver" || introducer != "update" {
		return target
	}
	if s.at(target).word == "statistics" {
		return target + 1
	}
	if word := s.at(target).word; (word == "all" || word == "index" || word == "table") && s.at(target+1).word == "statistics" {
		return target + 2
	}
	return target
}

// skipUpdateModifiers passes what may stand between UPDATE and its table.
func (s statementTokens) skipUpdateModifiers(target int, introducer string) int {
	at := s.maintenanceTarget(target, introducer)
	if introducer != "update" || at != target {
		return at
	}
	follows := func(i int) bool {
		t := s.at(i)
		return t.depth >= 0 && !(t.kind == aliasWord && clauseBoundaries[t.word])
	}
	for at < len(s.t) && s.t[at].kind == aliasWord {
		word, next := s.t[at].word, s.at(at+1)
		if updateModifiers[word] && follows(at+1) {
			at++
			continue
		}
		if word == "or" && next.kind == aliasWord && conflictActions[next.word] && follows(at+2) {
			at += 2
			continue
		}
		if s.dialect.id == "sqlserver" && word == "top" {
			after := at
			if next.text == "(" {
				if close := s.closing(at + 1); close > at+1 {
					after = close + 1
				}
			} else if next.kind == aliasValue {
				after = at + 2
			}
			if after > at {
				if s.at(after).word == "percent" {
					after++
				}
				at = after
				continue
			}
		}
		break
	}
	return at
}

// introducesTarget reports an UPDATE that begins a statement, and not ON UPDATE or the
// like.
func (s statementTokens) introducesTarget(update int) bool {
	of := s.at(update)
	if of.word != "update" {
		return false
	}
	for i := update - 1; i >= 0; i-- {
		t := s.t[i]
		if t.depth != of.depth {
			continue
		}
		if t.text == ";" {
			break
		}
		if t.kind == aliasWord && (t.word == "update" || statementWords[t.word]) {
			return false
		}
	}
	return true
}

// aliasGroup is a name and everything that refers to it.
type aliasGroup struct {
	common     bool // a common table expression, and not a table alias
	key        string
	declared   int   // the token
	references []int // tokens
	owner      *queryBlock
	from       map[*queryBlock]bool // the blocks it is referred to in
	// Of a common table expression.
	unaliased map[*queryBlock]bool // which read it without an alias
	siblings  map[string]bool
}

type queryBlock struct {
	start, end, depth int
	starter           string
	parent            *queryBlock
	sources           []rowSource
	aliases           map[string]*aliasGroup // nil for a name that is not one alias
	unaliased         map[string]*aliasGroup // common table expressions read by their name
	names             map[string]bool        // of the tables and aliases declared here
	captured          map[string]bool        // of outer blocks, referred to from here
}

type commonTable struct {
	visibleStart, visibleEnd int
	group                    *aliasGroup
}

type commonScope struct {
	start, end, depth int
	tables            map[string]*commonTable
}

// commonScopes are the WITH clauses of a statement.
func (s statementTokens) commonScopes() []commonScope {
	var scopes []commonScope
	for with := range s.t {
		if s.t[with].word != "with" {
			continue
		}
		depth := s.t[with].depth
		end := with + 1
		for end < len(s.t) && s.t[end].depth >= depth {
			end++
		}
		at, recursive := with+1, false
		if s.at(at).word == "recursive" && s.at(at).depth == depth {
			recursive, at = true, at+1
		}
		tables, keys, count := map[string]*commonTable{}, map[string]bool{}, 0
		for at < end {
			name := s.at(at)
			if !identifier(name) || name.depth != depth {
				break
			}
			next := at + 1
			if s.at(next).text == "(" && s.at(next).depth == depth {
				close := s.closing(next)
				if close < 0 || close >= end {
					break
				}
				next = close + 1
			}
			if s.at(next).word != "as" || s.at(next).depth != depth {
				break
			}
			next++
			if s.at(next).word == "not" && s.at(next+1).word == "materialized" {
				next += 2
			} else if s.at(next).word == "materialized" {
				next++
			}
			if s.at(next).text != "(" || s.at(next).depth != depth {
				break
			}
			close := s.closing(next)
			if close < 0 || close >= end {
				break
			}
			key := s.dialect.key(name)
			keys[key] = true
			if _, twice := tables[key]; twice {
				tables[key] = nil
			} else {
				table := &commonTable{visibleStart: close + 1, visibleEnd: end, group: &aliasGroup{common: true, key: key, declared: at, from: map[*queryBlock]bool{}, unaliased: map[*queryBlock]bool{}, siblings: keys}}
				if recursive {
					table.visibleStart = next
				}
				tables[key], count = table, count+1
			}
			at = close + 1
			if s.at(at).text == "," && s.at(at).depth == depth {
				at++
				continue
			}
			break
		}
		if count > 0 {
			scopes = append(scopes, commonScope{start: with, end: end, depth: depth, tables: tables})
		}
	}
	return scopes
}

// visibleCommon is the common table expression that key names at token i.
func visibleCommon(scopes []commonScope, key string, i int) *commonTable {
	var found *commonScope
	for n := range scopes {
		scope := &scopes[n]
		if _, has := scope.tables[key]; !has || i < scope.start || i >= scope.end {
			continue
		}
		if found == nil || scope.depth > found.depth || scope.depth == found.depth && scope.start > found.start {
			found = scope
		}
	}
	if found == nil {
		return nil
	}
	if table := found.tables[key]; table != nil && i >= table.visibleStart && i < table.visibleEnd {
		return table
	}
	return nil
}

// blockEnd is where the query that starts at token start ends.
func (s statementTokens) blockEnd(start int, starter string) int {
	depth := s.t[start].depth
	end := start + 1
	for ; end < len(s.t); end++ {
		next := s.t[end]
		if next.depth < depth {
			break
		}
		if next.depth != depth || next.kind != aliasWord {
			continue
		}
		switch starter {
		case "select":
			if setOperators[next.word] || blockBoundaries[next.word] && next.word != "select" {
				return end
			}
		case "insert":
			if blockBoundaries[next.word] && (next.word != "update" || s.introducesTarget(end)) {
				return end
			}
		case "merge":
			if next.word == "select" || next.word == "merge" || next.word == "with" {
				return end
			}
		default:
			if blockBoundaries[next.word] {
				return end
			}
		}
	}
	return end
}

// aliasRename is a name at the caret that can be renamed.
type aliasRename struct {
	common      bool
	name        string // as it is declared
	key         string
	occurrences []span // in the statement, sorted
	active      int    // the occurrence the caret or the selection is in
	conflicting map[string]bool
	dialect     renameDialect
}

// span is a range of bytes.
type span struct{ start, end int }

// findAliasRename is the alias or common table expression of sql that the selection, from
// from to to, is on, or nil.
func findAliasRename(databaseType, sql string, from, to int) *aliasRename {
	if sql == "" || len(sql) > maxRenameBytes || from < 0 || to > len(sql) || from > to {
		return nil
	}
	d := renameDialectFor(databaseType)
	if d.lexer.requests || d.lexer.language != nil {
		return nil
	}
	s, ok := d.statement(sql, from, to)
	if !ok {
		return nil
	}

	scopes := s.commonScopes()
	var groups []*aliasGroup
	for _, scope := range scopes {
		for _, table := range scope.tables {
			if table != nil {
				groups = append(groups, table.group)
			}
		}
	}
	slices.SortFunc(groups, func(a, b *aliasGroup) int { return a.declared - b.declared })

	unqualified := map[int]string{} // the tables read by their bare name
	sourceNames := map[int]bool{}   // the tokens that name a source
	blocks, ok := s.blocks(scopes, unqualified, sourceNames)
	if !ok {
		return nil
	}
	if len(blocks) == 0 && len(groups) == 0 {
		return nil
	}

	slices.SortStableFunc(blocks, func(a, b *queryBlock) int { return cmp.Or(a.start-b.start, b.end-a.end) })
	var stack []*queryBlock
	for _, block := range blocks {
		for len(stack) > 0 {
			if top := stack[len(stack)-1]; top.end >= block.end && top.depth < block.depth {
				break
			}
			stack = stack[:len(stack)-1]
		}
		if len(stack) > 0 {
			block.parent = stack[len(stack)-1]
		}
		stack = append(stack, block)
		var declared []*aliasGroup
		for _, group := range block.aliases {
			if group != nil {
				declared = append(declared, group)
			}
		}
		slices.SortFunc(declared, func(a, b *aliasGroup) int { return a.declared - b.declared })
		groups = append(groups, declared...)
	}
	s.refer(blocks, sourceNames)

	for _, group := range groups {
		spans := []span{{s.t[group.declared].start, s.t[group.declared].end}}
		for _, i := range group.references {
			spans = append(spans, span{s.t[i].start, s.t[i].end})
		}
		slices.SortFunc(spans, func(a, b span) int { return cmp.Or(a.start-b.start, a.end-b.end) })
		spans = slices.Compact(spans)
		active := slices.IndexFunc(spans, func(at span) bool { return at.start <= from && to <= at.end })
		if active < 0 {
			continue
		}
		rename := &aliasRename{common: group.common, name: s.t[group.declared].text, key: group.key, occurrences: spans, active: active, conflicting: group.conflicts(), dialect: d}
		if group.common {
			// The new name could hide a table that is read where it can be seen.
			for _, scope := range scopes {
				if table := scope.tables[group.key]; table != nil && table.group == group {
					for i, key := range unqualified {
						if i >= table.visibleStart && i < table.visibleEnd {
							rename.conflicting[key] = true
						}
					}
					break
				}
			}
		}
		return rename
	}
	return nil
}

// declare notes the aliases and tables a block declares.
func (s statementTokens) declare(block *queryBlock, scopes []commonScope, unqualified map[int]string, sourceNames map[int]bool) {
	// The explicit aliases.
	for _, source := range block.sources {
		for _, part := range source.parts {
			sourceNames[part] = true
		}
		if source.alias < 0 {
			continue
		}
		key := s.dialect.key(s.t[source.alias])
		block.names[key] = true
		if _, twice := block.aliases[key]; twice {
			block.aliases[key] = nil
		} else {
			block.aliases[key] = &aliasGroup{key: key, declared: source.alias, owner: block, from: map[*queryBlock]bool{}}
		}
	}
	// Tables without one hide outer aliases; SQL Server's UPDATE u … FROM users u refers
	// to the alias that comes later; and common table expressions are read by their name.
	for _, source := range block.sources {
		single := -1
		if len(source.parts) == 1 {
			single = source.parts[0]
		}
		if single >= 0 && !source.subquery && !source.function {
			key := s.dialect.key(s.t[single])
			if table := visibleCommon(scopes, key, single); table != nil {
				table.group.references = append(table.group.references, single)
				if source.alias < 0 {
					block.names[key] = true
					if _, claimed := block.aliases[key]; claimed {
						block.aliases[key] = nil
					} else {
						block.unaliased[key] = table.group
						table.group.unaliased[block] = true
					}
				}
				continue
			}
			unqualified[single] = key
		}
		if source.alias >= 0 || len(source.parts) == 0 {
			continue
		}
		local := source.parts[len(source.parts)-1]
		key := s.dialect.key(s.t[local])
		if existing := block.aliases[key]; existing != nil && block.starter == "update" && source.mutationTarget && len(source.parts) == 1 && local < existing.declared {
			existing.references = append(existing.references, local)
			existing.from[block] = true
			continue
		}
		block.names[key] = true
		block.aliases[key] = nil
	}
	// MySQL's DELETE u, o FROM users u JOIN orders o.
	if block.starter != "delete" {
		return
	}
	at := block.start + 1
	for at < block.end && s.t[at].depth == block.depth && deleteModifiers[s.t[at].word] {
		at++
	}
	for ; at < block.end; at++ {
		t := s.t[at]
		if t.depth == block.depth && (t.word == "from" || t.word == "using") {
			break
		}
		if t.depth == block.depth && identifier(t) && s.at(at-1).text != "." && s.at(at+1).text != "." {
			if group := block.aliases[s.dialect.key(t)]; group != nil {
				group.references = append(group.references, at)
				group.from[block] = true
			}
		}
	}
}

// refer finds the qualifiers, as in u.name and u.*, and gives each to its declaration.
func (s statementTokens) refer(blocks []*queryBlock, sourceNames map[int]bool) {
	next := 0
	var active []*queryBlock
	placeholder := false
	for i, qualifier := range s.t {
		if qualifier.text == "{" && (s.at(i-1).text == "$" || s.at(i-1).text == "#") {
			placeholder = true
			continue
		}
		if placeholder {
			placeholder = qualifier.text != "}"
			continue
		}
		for next < len(blocks) && blocks[next].start <= i {
			active = append(active, blocks[next])
			next++
		}
		for len(active) > 0 && active[len(active)-1].end <= i {
			active = active[:len(active)-1]
		}
		column := s.at(i + 2)
		if !identifier(qualifier) || s.at(i+1).text != "." || !identifier(column) && column.text != "*" {
			continue
		}
		if s.at(i-1).text == "." || s.at(i+3).text == "." || s.at(i+3).text == "(" || sourceNames[i] {
			continue
		}
		var block *queryBlock
		for n := len(active) - 1; n >= 0; n-- {
			if i < active[n].end {
				block = active[n]
				break
			}
		}
		if block == nil {
			continue
		}
		key := s.dialect.key(qualifier)
		var group *aliasGroup
		owner := block
		for ; owner != nil; owner = owner.parent {
			if found, has := owner.aliases[key]; has {
				group = found
				break
			}
			if found, has := owner.unaliased[key]; has {
				group = found
				break
			}
		}
		if group == nil {
			continue
		}
		group.references = append(group.references, i)
		group.from[block] = true
		// An inner alias of this name would hide what the reference means.
		if owner != block {
			for current := block; current != nil && current != owner; current = current.parent {
				current.captured[key] = true
			}
		}
	}
}

// conflicts are the names that the new one must not be.
func (group *aliasGroup) conflicts() map[string]bool {
	conflicts := map[string]bool{}
	add := func(keys map[string]bool) {
		for key := range keys {
			if key != group.key {
				conflicts[key] = true
			}
		}
	}
	if !group.common {
		if group.owner == nil {
			return conflicts
		}
		add(group.owner.names)
		add(group.owner.captured)
		for block := range group.from {
			for current := block; current != nil && current != group.owner; current = current.parent {
				add(current.names)
			}
		}
		return conflicts
	}
	add(group.siblings)
	for block := range group.unaliased {
		add(block.names)
		add(block.captured)
	}
	for block := range group.from {
		for current := block; current != nil && !group.unaliased[current]; current = current.parent {
			add(current.names)
		}
	}
	return conflicts
}

type renameProblem uint8

const (
	renameFine renameProblem = iota
	renameEmpty
	renameInvalid
	renameReserved
	renameConflict
)

// check says what is wrong with a new name, without the space around it.
func (r *aliasRename) check(name string) renameProblem {
	if name == "" {
		return renameEmpty
	}
	tokens, closed := r.dialect.tokens(name)
	if !closed || len(tokens) != 1 || tokens[0].start != 0 || tokens[0].end != len(name) {
		return renameInvalid
	}
	t := tokens[0]
	switch t.kind {
	case aliasQuoted:
		quotes := `"`
		switch r.dialect.id {
		case "mysql", "doris", "clickhouse":
			quotes = "`\""
		case "sqlserver":
			quotes = `["`
		case "sqlite":
			quotes = "\"`["
		}
		if !strings.ContainsRune(quotes, rune(name[0])) || len(name) <= 2 {
			return renameInvalid
		}
	case aliasWord:
		if !unquotedAliasSyntax.MatchString(name) || strings.ContainsFunc(name, unicode.IsSpace) {
			return renameInvalid
		}
		if reservedAliases[t.word] {
			return renameReserved
		}
	default:
		return renameInvalid
	}
	if key := r.dialect.key(t); key != r.key && r.conflicting[key] {
		return renameConflict
	}
	return renameFine
}

// renamed is sql with every occurrence called name, and where the caret goes.
func (r *aliasRename) renamed(sql, name string) (string, int) {
	var out strings.Builder
	at, caret := 0, 0
	for i, found := range r.occurrences {
		out.WriteString(sql[at:found.start])
		out.WriteString(name)
		at = found.end
		if i == r.active {
			caret = out.Len()
		}
	}
	out.WriteString(sql[at:])
	return out.String(), caret
}

// statement is the tokens of the statement that holds the bytes from from to to, without
// its comments. It reports false where the text cannot be read safely.
func (d renameDialect) statement(sql string, from, to int) (statementTokens, bool) {
	all, closed := d.tokens(sql)
	if !closed {
		return statementTokens{}, false
	}
	tokens := slices.DeleteFunc(all, func(t aliasToken) bool { return t.kind == aliasComment })
	if len(tokens) == 0 || len(tokens) > maxRenameTokens {
		return statementTokens{}, false
	}
	first, end := 0, len(tokens)
	for i, t := range tokens {
		if t.text != ";" || t.depth != 0 {
			continue
		}
		if t.end <= from {
			first = i + 1
			continue
		}
		if t.start >= to {
			end = i
			break
		}
		return statementTokens{}, false // the selection crosses two statements
	}
	s := statementTokens{t: tokens[first:end], dialect: d}
	open := 0
	for _, t := range s.t {
		if t.text == "(" {
			open++
		} else if t.text == ")" {
			if open--; open < 0 {
				return statementTokens{}, false
			}
		}
	}
	if open != 0 {
		return statementTokens{}, false
	}
	return s, true
}

// blocks are the queries of a statement with what each declares. unqualified and
// sourceNames take the tables that are read by a bare name and the tokens that name a
// source. It reports false for a statement with too many of them.
func (s statementTokens) blocks(scopes []commonScope, unqualified map[int]string, sourceNames map[int]bool) ([]*queryBlock, bool) {
	d := s.dialect
	var blocks []*queryBlock
	for i, t := range s.t {
		if t.kind != aliasWord {
			continue
		}
		previous := s.at(i - 1).word
		starts := false
		switch t.word {
		case "select", "merge":
			starts = true
		case "update":
			starts = s.introducesTarget(i) && s.maintenanceTarget(i+1, "update") == i+1
		case "delete":
			starts = previous != "on" && previous != "then"
		case "insert":
			starts = previous != "then"
		}
		if !starts {
			continue
		}
		if len(blocks) >= maxRenameBlocks {
			return nil, false
		}
		blockEnd := s.blockEnd(i, t.word)
		reader := &sourceReader{statementTokens: statementTokens{t: s.t[:blockEnd], dialect: d}, kind: t.word}
		sources := reader.sources(i, t.depth, false)
		found := []*queryBlock{{start: i, end: blockEnd, depth: t.depth, starter: t.word, sources: sources}}
		for _, group := range reader.grouped {
			found = append(found, &queryBlock{start: group.start, end: group.end, depth: group.depth, starter: "group", sources: group.sources})
		}
		for _, block := range found {
			if block.end <= block.start {
				continue
			}
			if len(blocks) >= maxRenameBlocks {
				return nil, false
			}
			block.aliases, block.unaliased = map[string]*aliasGroup{}, map[string]*aliasGroup{}
			block.names, block.captured = map[string]bool{}, map[string]bool{}
			s.declare(block, scopes, unqualified, sourceNames)
			blocks = append(blocks, block)
		}
	}
	return blocks, true
}
