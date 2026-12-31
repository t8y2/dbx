package main

import (
	"cmp"
	"regexp"
	"slices"
	"strings"
)

// What WHERE and ORDER BY offer while they are typed follows
// useDataGridConditionEditor.ts of the web client; change both sides together.

type conditionKind uint8

const (
	whereCondition conditionKind = iota
	orderCondition
)

type conditionColumn struct {
	name, insert string // insert is the name as SQL has to write it
	comment      string
	dataType     string
}

type suggestionKind uint8

const (
	keywordSuggestion suggestionKind = iota
	columnSuggestion
	historySuggestion
)

type suggestion struct {
	kind            suggestionKind
	label, insert   string
	comment         string
	keepsSuggesting bool // what comes next is offered at once
}

// conditionText is a condition as it is typed, with the bytes that are selected.
type conditionText struct {
	kind         conditionKind
	databaseType string
	quote        string // what quotes a name
	columns      []conditionColumn
	value        string
	start, end   int
}

// completionTarget is the word at the caret, which a suggestion replaces.
type completionTarget struct {
	token    string
	from, to int
	quoted   bool // it is a name in quotes
	inString bool
}

const conditionSuggestionLimit = 8

var (
	whereToken, whereTokenAhead = regexp.MustCompile(`[^\s,()><=!&|]+$`), regexp.MustCompile(`^[^\s,()><=!&|]+`)
	orderToken, orderTokenAhead = regexp.MustCompile(`[^\s,()]+$`), regexp.MustCompile(`^[^\s,()]+`)

	afterIsNot         = regexp.MustCompile(`(?i)(?:^|[\s(])IS\s+NOT$`)
	afterIs            = regexp.MustCompile(`(?i)(?:^|[\s(])IS$`)
	afterNot           = regexp.MustCompile(`(?i)(?:^|\s)NOT$`)
	afterIn            = regexp.MustCompile(`(?i)(?:^|[\s(])(?:NOT\s+)?IN\s*$`)
	afterWordOperator  = regexp.MustCompile(`(?i)(?:^|[\s(])(?:(?:NOT\s+)?(?:LIKE|ILIKE|BETWEEN)|SIMILAR\s+TO|REGEXP|RLIKE|GLOB|MATCH)\s*$`)
	afterComparison    = regexp.MustCompile(`(?:<>|!=|<=|>=|=|<|>)$`)
	afterConnector     = regexp.MustCompile(`(?i)(?:^|\s)(?:AND|OR)$`)
	afterLogic         = regexp.MustCompile(`(?i)(?:^|\s)(?:AND|OR|NOT)$`)
	afterExpression    = regexp.MustCompile(`[,(+\-*/~]$`)
	afterListOrBracket = regexp.MustCompile(`[,(]$`)
	trailingName       = regexp.MustCompile("(\"(?:[^\"]|\"\")*\"|`(?:[^`]|``)*`|\\[(?:\\]\\]|[^\\]])*\\]|[A-Za-z_][\\w$]*)$")
	predicateStart     = regexp.MustCompile(`(?i)(?:^|(?:^|\s)(AND|OR)\b\s*)(?:NOT\b\s*|\(\s*)*$`)
	temporalName       = regexp.MustCompile(`(?:^|[^a-z])(?:date|datetime|datetime2|datetimeoffset|smalldatetime|time|timestamp|timestamptz|timetz|year)(?:$|[^a-z])`)
	booleanName        = regexp.MustCompile(`(?:^|[^a-z0-9])(?:bool|boolean)(?:$|[^a-z0-9])`)
	bitName            = regexp.MustCompile(`(?:^|[^a-z0-9])bit(?:$|[^a-z0-9])`)
)

// target finds the word at the caret.
func (c *conditionText) target() completionTarget {
	before := c.value[:c.start]
	if c.kind == whereCondition {
		if inString, name := c.openQuote(); inString {
			return completionTarget{from: c.start, to: c.end, inString: true}
		} else if name >= 0 {
			t := completionTarget{token: c.value[name:c.start], from: name, to: c.end, quoted: true}
			if c.start != c.end {
				t.token, t.from = c.value[c.start:c.end], c.start
			} else if at := strings.Index(c.value[c.start:], closingQuote(c.quote)); at >= 0 {
				t.to = c.start + at
			}
			return t
		}
	}
	if c.start != c.end {
		return completionTarget{token: c.value[c.start:c.end], from: c.start, to: c.end}
	}
	behind, ahead := whereToken, whereTokenAhead
	if c.kind == orderCondition {
		behind, ahead = orderToken, orderTokenAhead
	}
	token := behind.FindString(before)
	return completionTarget{token: token, from: c.start - len(token), to: c.start + len(ahead.FindString(c.value[c.start:]))}
}

func closingQuote(open string) string {
	if open == "[" {
		return "]"
	}
	return open
}

// openQuote reports whether the caret is inside a string, or else where the quoted name
// it is in begins, and -1 when it is in none.
func (c *conditionText) openQuote() (inString bool, name int) {
	closing, start := "", -1
	for at := 0; at < c.start; at++ {
		rest := c.value[at:]
		switch {
		case closing == "" && c.quote != "" && strings.HasPrefix(rest, c.quote):
			closing, start = closingQuote(c.quote), at+len(c.quote)
			at += len(c.quote) - 1
		case closing == "" && (rest[0] == '\'' || rest[0] == '"'):
			closing, start = rest[:1], -1
		case closing == "":
		case start < 0 && rest[0] == '\\':
			at++
		case strings.HasPrefix(rest, closing+closing) && at+2*len(closing) <= c.start:
			at += 2*len(closing) - 1
		case strings.HasPrefix(rest, closing):
			at += len(closing) - 1
			closing, start = "", -1
		}
	}
	return closing != "" && start < 0, start
}

// conditionRole is what can stand at a place of a condition.
type conditionRole uint8

const (
	nothingRole conditionRole = iota
	fieldRole
	connectorRole
	operatorRole
	valueRole
	afterIsRole
	afterIsNotRole
	afterNotRole
	directionRole
)

func (c *conditionText) role(t completionTarget) conditionRole {
	prefix := strings.TrimSpace(c.value[:t.from])
	if c.kind == orderCondition {
		if prefix == "" || strings.HasSuffix(prefix, ",") {
			return fieldRole
		}
		return directionRole
	}
	switch {
	case t.inString:
		return nothingRole
	case t.quoted:
		return fieldRole
	case afterIsNot.MatchString(prefix):
		return afterIsNotRole
	case afterIs.MatchString(prefix):
		return afterIsRole
	case afterIn.MatchString(prefix):
		return nothingRole
	case afterWordOperator.MatchString(prefix), afterComparison.MatchString(prefix):
		return valueRole
	case c.inList(t.from):
		return nothingRole
	case prefix == "", afterConnector.MatchString(prefix), afterExpression.MatchString(prefix):
		return fieldRole
	case afterNot.MatchString(prefix):
		return afterNotRole
	case c.afterColumn(prefix):
		return operatorRole
	}
	return connectorRole
}

// inList reports whether a place is among the values of IN ( ... ).
func (c *conditionText) inList(at int) bool {
	var open []int
	quote := byte(0)
	for i := 0; i < at; i++ {
		switch b := c.value[i]; {
		case quote != 0 && b == '\\':
			i++
		case quote != 0 && b == quote:
			quote = 0
		case quote != 0:
		case b == '\'' || b == '"' || b == '`':
			quote = b
		case b == '(':
			open = append(open, i)
		case b == ')' && len(open) > 0:
			open = open[:len(open)-1]
		}
	}
	return len(open) > 0 && afterIn.MatchString(c.value[:open[len(open)-1]])
}

func (c *conditionText) column(name string) *conditionColumn {
	if open := name[:1]; (open == `"` || open == "`" || open == "[") && len(name) > 1 {
		closing := closingQuote(open)
		name = strings.ReplaceAll(name[1:len(name)-1], closing+closing, closing)
	}
	i := slices.IndexFunc(c.columns, func(column conditionColumn) bool { return strings.EqualFold(column.name, name) })
	if i < 0 {
		return nil
	}
	return &c.columns[i]
}

// afterColumn reports whether text ends in a column that nothing is compared with yet.
func (c *conditionText) afterColumn(prefix string) bool {
	at := trailingName.FindStringIndex(prefix)
	if at == nil || c.column(prefix[at[0]:]) == nil {
		return false
	}
	before := strings.TrimSpace(prefix[:at[0]])
	return before == "" || afterListOrBracket.MatchString(before) || afterLogic.MatchString(before)
}

// suggest is what can be typed at the caret, the range of bytes it replaces, and
// whether Enter takes the first of it.
func (c *conditionText) suggest() (items []suggestion, from, to int, chosen bool) {
	t := c.target()
	if strings.TrimSpace(c.value) == "" || t.token == "" && c.kind == orderCondition {
		return nil, 0, 0, false
	}
	role, limit := c.role(t), conditionSuggestionLimit
	token := strings.ToLower(t.token)
	switch role {
	case fieldRole:
		items = c.matchingColumns(t)
	case afterNotRole:
		if items = c.matchingColumns(t); token != "" {
			items = append(items, c.keywords(token, "BETWEEN", "IN", "LIKE", "ILIKE")...)
		}
	case operatorRole:
		items, limit = c.operators(token), len(comparisonOperators)
	case valueRole:
		items = c.values(t, token)
	case afterIsRole:
		if token != "" {
			items = c.keywords(token, "NULL", "NOT NULL", "TRUE", "FALSE")
		}
	case afterIsNotRole:
		if token != "" {
			items = c.keywords(token, "NULL", "TRUE", "FALSE")
		}
	case connectorRole:
		if items = c.keywords("", "AND", "OR"); token != "" {
			items = c.keywords(token, whereKeywords...)
		}
	case directionRole:
		items = c.keywords(token, "ASC", "DESC")
	}
	items = items[:min(len(items), limit)]
	chosen = len(items) > 0 && items[0].kind == columnSuggestion && (role == fieldRole || role == afterNotRole) &&
		(c.kind == orderCondition || t.token != "" && startsPredicate(strings.TrimRight(c.value[:t.from], " \t\n")))
	return items, t.from, t.to, chosen
}

// startsPredicate reports whether what follows text begins a comparison, and is not the
// end of a BETWEEN or a part of an expression.
func startsPredicate(text string) bool {
	at := predicateStart.FindStringSubmatchIndex(text)
	if at == nil {
		return false
	}
	if at[2] < 0 || !strings.EqualFold(text[at[2]:at[3]], "AND") {
		return true
	}
	words := strings.FieldsFunc(strings.ToUpper(text[:at[2]]), func(r rune) bool { return r == ' ' || r == '(' || r == ')' })
	for _, word := range slices.Backward(words) {
		switch word {
		case "BETWEEN":
			return false
		case "AND", "OR":
			return true
		}
	}
	return true
}

func (c *conditionText) matchingColumns(t completionTarget) []suggestion {
	type match struct {
		suggestion
		score int
	}
	token := strings.ToLower(t.token)
	var found []match
	for _, column := range c.columns {
		name, score := strings.ToLower(column.name), 0
		switch {
		case token == "":
		case name == token:
			return nil
		case strings.HasPrefix(name, token):
			score = 400
		case strings.Contains(name, token):
			score = 200
		case completionScore(column.name, token) < 0:
			continue
		default:
			score = 50
		}
		item := suggestion{kind: columnSuggestion, label: column.name, insert: column.insert, comment: strings.TrimSpace(column.comment)}
		if t.quoted {
			item.insert = column.name
		}
		found = append(found, match{item, score})
	}
	slices.SortStableFunc(found, func(a, b match) int { return cmp.Compare(b.score, a.score) })
	items := make([]suggestion, len(found))
	for i, match := range found {
		items[i] = match.suggestion
	}
	return items
}

var (
	whereKeywords = []string{
		"AND", "OR", "BETWEEN", "NOT BETWEEN", "LIKE", "NOT LIKE", "ILIKE", "NOT ILIKE", "IN", "NOT IN", "IS NULL", "IS NOT NULL", "IS", "NOT", "REGEXP",
	}
	comparisonOperators = []string{"=", "<>", ">", ">=", "<", "<=", "LIKE", "NOT LIKE", "IN", "BETWEEN", "IS NULL", "IS NOT NULL"}

	ilikeDatabases = strings.Fields("postgres redshift duckdb snowflake clickhouse databend kingbase highgo uxdb vastbase gaussdb opengauss questdb vertica databricks kwdb h2")
	// SQLite reads REGEXP and has no function for it, so its family is not here.
	regexpDatabases = strings.Fields("mysql doris starrocks goldendb manticoresearch gbase hive spark kyuubi impala")
)

// keywords are those that token begins.
func (c *conditionText) keywords(token string, words ...string) []suggestion {
	var items []suggestion
	for _, word := range words {
		lower := strings.ToLower(word)
		if token != "" && (!strings.HasPrefix(lower, token) || lower == token) ||
			strings.HasSuffix(word, "ILIKE") && !slices.Contains(ilikeDatabases, c.databaseType) ||
			word == "REGEXP" && !slices.Contains(regexpDatabases, c.databaseType) {
			continue
		}
		item := suggestion{label: word, insert: word}
		if strings.HasSuffix(word, "BETWEEN") && len(words) != len(comparisonOperators) {
			item.comment = word + " ... AND ..."
		}
		items = append(items, item)
	}
	return items
}

// operators are what compares a column. With nothing typed yet a space comes with them,
// so that the value can be typed at once.
func (c *conditionText) operators(token string) []suggestion {
	if token != "" {
		return c.keywords(token, whereKeywords[2:]...)
	}
	items := make([]suggestion, len(comparisonOperators))
	for i, operator := range comparisonOperators {
		items[i] = suggestion{label: operator, insert: operator + " ", keepsSuggesting: true}
		switch operator {
		case "IN":
			items[i].insert, items[i].keepsSuggesting = "IN (", false
		case "IS NULL", "IS NOT NULL":
			items[i].insert, items[i].keepsSuggesting = operator, false
		}
	}
	return items
}

// values are expressions of the type of the column a value is compared with.
func (c *conditionText) values(t completionTarget, token string) []suggestion {
	prefix := strings.TrimSpace(c.value[:t.from])
	at := afterWordOperator.FindStringIndex(prefix)
	if at == nil {
		at = afterComparison.FindStringIndex(prefix)
	}
	name := trailingName.FindString(strings.TrimSpace(prefix[:at[0]]))
	if name == "" {
		return nil
	}
	column := c.column(name)
	if column == nil {
		return nil
	}
	var items []suggestion
	for _, value := range valueExpressions(strings.ToLower(column.dataType), c.databaseType) {
		if strings.HasPrefix(strings.ToLower(value), token) {
			items = append(items, suggestion{label: value, insert: value})
		}
	}
	return items
}

func valueExpressions(dataType, databaseType string) []string {
	switch {
	case booleanName.MatchString(dataType), bitName.MatchString(dataType) && databaseType != "postgres":
		if databaseType == "sqlserver" {
			return []string{"1", "0"}
		}
		return []string{"TRUE", "FALSE"}
	case !temporalName.MatchString(dataType):
		return nil
	}
	switch databaseType {
	case "oracle", "oceanbase-oracle":
		return []string{"SYSTIMESTAMP", "TRUNC(SYSDATE)", "TRUNC(SYSDATE) - 1", "SYSTIMESTAMP - INTERVAL '7' DAY", "SYSTIMESTAMP - INTERVAL '30' DAY"}
	case "mysql", "doris", "starrocks", "goldendb", "databend":
		return []string{"NOW()", "CURDATE()", "CURDATE() - INTERVAL 1 DAY", "NOW() - INTERVAL 7 DAY", "NOW() - INTERVAL 30 DAY"}
	case "postgres", "redshift", "kingbase", "highgo", "uxdb", "vastbase", "gaussdb", "opengauss", "gbase8c", "questdb", "vertica":
		return []string{"now()", "CURRENT_DATE", "CURRENT_DATE - 1", "now() - interval '7 days'", "now() - interval '30 days'"}
	case "sqlite", "rqlite", "turso", "cloudflare-d1":
		return []string{"datetime('now')", "date('now')", "date('now','-1 day')", "datetime('now','-7 days')", "datetime('now','-30 days')"}
	case "sqlserver":
		return []string{"GETDATE()", "CAST(GETDATE() AS DATE)", "CAST(DATEADD(day,-1,GETDATE()) AS DATE)", "DATEADD(day,-7,GETDATE())", "DATEADD(day,-30,GETDATE())"}
	}
	return []string{"CURRENT_TIMESTAMP", "CURRENT_DATE"}
}

// conditionPart is a run of a condition in one color.
type conditionPart struct {
	text string
	ink  codeInk
}

var (
	conditionWords = strings.Fields("and or not like ilike rlike regexp in is null isnull notnull between exists true false asc desc case when then else end escape")
	conditionParts = regexp.MustCompile("'(?:\\\\.|''|[^'\\\\])*'?|\"(?:\\\\.|\"\"|[^\"\\\\])*\"?|`(?:\\\\.|``|[^`\\\\])*`?|\\[[^\\]]*\\]?|\\.?\\d[\\d.]*(?:[eE][+-]?\\d+)?|[\\p{L}_$][\\p{L}\\p{N}_$.]*")
)

// splitCondition splits a condition as dataGridConditionHighlight.ts does: keywords,
// names and values.
func splitCondition(text string) []conditionPart {
	var parts []conditionPart
	add := func(text string, ink codeInk) {
		if text != "" {
			parts = append(parts, conditionPart{text, ink})
		}
	}
	done := 0
	for _, at := range conditionParts.FindAllStringIndex(text, -1) {
		add(text[done:at[0]], plainInk)
		done = at[1]
		word, ink := text[at[0]:at[1]], identifierInk
		switch first := word[0]; {
		case first == '\'' || first == '"' || first == '.' || isDigit(first):
			ink = stringInk
		case slices.Contains(conditionWords, strings.ToLower(word)):
			ink = keywordInk
		}
		add(word, ink)
	}
	add(text[done:], plainInk)
	return parts
}
