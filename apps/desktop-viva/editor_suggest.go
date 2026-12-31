package main

import (
	"fmt"
	"slices"
	"strings"
)

type completionKind uint8

const (
	keywordCompletion completionKind = iota
	snippetCompletion
	functionCompletion
	schemaCompletion
	tableCompletion
	columnCompletion
)

// kindBoost orders the kinds among equally good matches.
var kindBoost = [...]float64{keywordCompletion: 0, snippetCompletion: 40, functionCompletion: 90, schemaCompletion: 120, tableCompletion: 160, columnCompletion: 180}

// completion is a row of the list. Apply is what it inserts; ${name} in it is a place
// the user fills in, one after the other.
type completion struct {
	kind   completionKind
	label  string
	detail string
	apply  string
	score  float64
	more   bool // accepting it opens the list for what follows
	over   int  // how much of what follows the caret it takes the place of
}

const maxCompletions = 200

// suggester gathers the completions for one place in a script.
type suggester struct {
	workspace *workspace
	at        target
	dialect   *dialect
	lowerCase bool
	context   sqlContext
	index     *databaseIndex
	items     []completion
}

func (s *suggester) suggest() []completion {
	c := &s.context
	switch {
	case len(c.qualifier) > 0:
		s.qualified()
	case c.position == tablePosition:
		s.tables("")
		s.schemas()
	case c.position == insertPosition || c.position == updatePosition:
		if c.target != nil {
			s.columnsOf(*c.target, "")
		}
	case c.position == typePosition:
		s.types()
	default:
		if c.position == expressionPosition || c.position == clausePosition {
			s.columns()
		}
		s.joinConditions()
		s.functions()
		s.keywords()
		s.snippets()
	}
	slices.SortStableFunc(s.items, func(a, b completion) int {
		switch difference := b.score + kindBoost[b.kind] - a.score - kindBoost[a.kind]; {
		case difference > 0:
			return 1
		case difference < 0:
			return -1
		}
		return 0
	})
	return s.items[:min(len(s.items), maxCompletions)]
}

func (s *suggester) add(item completion, boost float64) {
	if item.score = completionScore(item.label, s.context.prefix); item.score >= 0 {
		item.score += boost
		s.items = append(s.items, item)
	}
}

// qualified completes what follows a dot: the columns of a table or an alias, or the
// tables of a schema.
func (s *suggester) qualified() {
	c := &s.context
	name := c.qualifier[len(c.qualifier)-1]
	if c.position != tablePosition {
		for _, table := range c.tables {
			if strings.EqualFold(table.alias, name) || table.alias == "" && strings.EqualFold(table.name, name) {
				s.columnsOf(table, "")
				return
			}
		}
	}
	if slices.ContainsFunc(s.index.schemas, func(schema string) bool { return strings.EqualFold(schema, name) }) {
		s.tables(name)
		return
	}
	if object := s.index.table("", name, s.preferredSchema()); object != nil {
		s.columnsOf(tableReference{schema: object.Schema, name: object.Name}, "")
	}
}

// preferredSchema is the schema unqualified names are looked up in.
func (s *suggester) preferredSchema() string {
	if s.at.Schema != "" {
		return s.at.Schema
	}
	for _, schema := range []string{"public", "dbo"} {
		if slices.Contains(s.index.schemas, schema) {
			return schema
		}
	}
	return ""
}

func (s *suggester) tables(schema string) {
	c := &s.context
	taken := make(map[string]bool)
	for _, table := range c.tables {
		taken[strings.ToLower(table.alias)] = true
	}
	related := s.related()
	if schema == "" {
		for _, common := range c.common {
			s.add(completion{kind: tableCompletion, label: common.name, detail: "cte", apply: common.name + " "}, 1200)
		}
	}
	for _, object := range s.index.objects {
		if schema != "" && !strings.EqualFold(object.Schema, schema) {
			continue
		}
		apply := object.Apply
		if schema == "" && object.Schema != "" && object.Schema != s.preferredSchema() {
			apply = object.Schema + "." + apply
		}
		if c.aliases && prefs.AutoAlias {
			if alias := tableAlias(s.dialect, object.Name, taken); alias != "" {
				apply += " " + alias
			}
		}
		item := completion{kind: tableCompletion, label: object.Name, apply: apply + " "}
		switch {
		case object.Comment != "":
			item.detail = "→ " + object.Comment
		case object.Kind != "table":
			item.detail = object.Kind
		}
		boost := 1000.0
		if relation := related[object.Schema+"."+object.Name]; relation != "" {
			item.detail, boost = relation, 3600
		}
		s.add(item, boost)
	}
}

// related tells how tables hang together by foreign keys with the ones the statement
// already reads.
func (s *suggester) related() map[string]string {
	related := make(map[string]string)
	if s.context.previous != "JOIN" && s.context.previous != "," {
		return related
	}
	for _, table := range s.context.tables {
		object := s.index.table(table.schema, table.name, s.preferredSchema())
		if object == nil {
			continue
		}
		for _, key := range s.workspace.metadata.tableColumns(s.workspace, s.at, object).ForeignKeys {
			schema := key.RefSchema
			if schema == "" {
				schema = object.Schema
			}
			related[schema+"."+key.RefTable] = fmt.Sprintf("related by %s → %s.%s.%s", key.Column, schema, key.RefTable, key.RefColumn)
		}
	}
	return related
}

func (s *suggester) schemas() {
	for _, schema := range s.index.schemas {
		s.add(completion{kind: schemaCompletion, label: schema, apply: schema + ".", more: true}, 900)
	}
}

// columns offers the columns of every table the statement reads. They carry the name of
// their table when there is an alias or more than one table.
func (s *suggester) columns() {
	tables := s.context.tables
	for _, table := range tables {
		qualifier := table.alias
		if qualifier == "" && len(tables) > 1 {
			qualifier = table.name
		}
		s.columnsOf(table, qualifier)
	}
}

func (s *suggester) columnsOf(table tableReference, qualifier string) {
	if qualifier != "" {
		qualifier += "."
	}
	add := func(name, apply, detail string, boost float64) {
		item := completion{kind: columnCompletion, label: qualifier + name, detail: detail, apply: qualifier + apply + " "}
		// The name alone counts as well as the qualified one.
		item.score = max(completionScore(name, s.context.prefix), completionScore(item.label, s.context.prefix))
		if item.score >= 0 {
			item.score += boost
			s.items = append(s.items, item)
		}
	}
	if table.common {
		for _, name := range table.columns {
			add(name, name, table.name, 2000)
		}
		return
	}
	object := s.index.table(table.schema, table.name, s.preferredSchema())
	if object == nil {
		return
	}
	details := s.workspace.metadata.tableColumns(s.workspace, s.at, object)
	columns := slices.Clone(details.Columns)
	slices.SortStableFunc(columns, func(a, b columnDetails) int { return strings.Compare(a.Name, b.Name) })
	owner := object.Name
	if object.Schema != "" {
		owner = object.Schema + "." + owner
	}
	for _, column := range columns {
		detail := owner + " [" + s.typeName(column.DataType) + "]"
		if column.PrimaryKey {
			detail += " PK"
		}
		if slices.ContainsFunc(details.ForeignKeys, func(key foreignKey) bool { return key.Column == column.Name }) {
			detail += " FK"
		}
		if !column.Nullable {
			detail += " NOT NULL"
		}
		if column.Comment != "" {
			detail += " -- " + column.Comment
		}
		boost := 2000.0
		if lower := strings.ToLower(column.Name); lower == "id" || strings.HasSuffix(lower, "_id") {
			boost += 500
			if column.PrimaryKey {
				boost++
			}
		}
		add(column.Name, column.Apply, detail, boost)
	}
}

// joinConditions offers what ON compares when a foreign key says it.
func (s *suggester) joinConditions() {
	if s.context.previous != "ON" || len(s.context.tables) < 2 {
		return
	}
	last := s.context.tables[len(s.context.tables)-1]
	for _, other := range s.context.tables[:len(s.context.tables)-1] {
		s.joinCondition(other, last)
		s.joinCondition(last, other)
	}
}

func (s *suggester) joinCondition(from, to tableReference) {
	object := s.index.table(from.schema, from.name, s.preferredSchema())
	if object == nil {
		return
	}
	called := func(table tableReference) string {
		if table.alias != "" {
			return table.alias
		}
		return table.name
	}
	for _, key := range s.workspace.metadata.tableColumns(s.workspace, s.at, object).ForeignKeys {
		if strings.EqualFold(key.RefTable, to.name) {
			condition := fmt.Sprintf("%s.%s = %s.%s", called(from), key.Column, called(to), key.RefColumn)
			s.add(completion{kind: snippetCompletion, label: condition, detail: "JOIN condition from foreign key", apply: condition}, 6000)
		}
	}
}

func (s *suggester) functions() {
	v := loadVocabulary()
	boost := 300.0
	switch s.context.position {
	case clausePosition:
		boost = -700
	case statementPosition:
		boost = -50 // a statement starts with a keyword
	}
	names := make([]string, 0, len(s.dialect.Functions))
	for name := range s.dialect.Functions {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		detail := v.FunctionDetails[name]
		if detail == "" {
			detail = "function"
		}
		s.add(completion{kind: functionCompletion, label: name, detail: detail, apply: functionCall(name, s.dialect.Functions[name])}, boost)
	}
}

// functionCall is a call with its parameters to fill in.
func functionCall(name, parameters string) string {
	if parameters == "" {
		return name + "()"
	}
	return name + "(${" + strings.ReplaceAll(parameters, ", ", "}, ${") + "})"
}

// clauseKeywords come first after a table or a condition, when they start as the user
// typed.
var clauseKeywords = strings.Split("WHERE,GROUP,GROUP BY,ORDER,ORDER BY,HAVING,UNION,INTERSECT,EXCEPT,JOIN,LEFT,RIGHT,INNER,CROSS,FULL,NATURAL,OFFSET,FETCH,WINDOW,QUALIFY,FOR UPDATE", ",")

var joinPhrases = strings.Split("LEFT JOIN,RIGHT JOIN,INNER JOIN,FULL JOIN,CROSS JOIN,NATURAL JOIN,LEFT OUTER JOIN,RIGHT OUTER JOIN,FULL OUTER JOIN", ",")

func (s *suggester) keywords() {
	v := loadVocabulary()
	c := &s.context
	if c.prefix == "" {
		return
	}
	changesData := slices.Contains([]string{"SELECT", "WITH", "INSERT", "UPDATE", "DELETE"}, c.verb)
	for _, keyword := range s.dialect.Complete {
		dataType := slices.Contains(v.DataTypes, keyword)
		if changesData && (dataType || slices.Contains(v.DDL, keyword)) {
			continue
		}
		detail := ""
		if dataType {
			detail = "data type"
		}
		boost := 0.0
		if slices.Contains(v.Frequent, keyword) {
			boost = 100
		}
		if slices.Contains(clauseKeywords, keyword) {
			boost += s.clauseBoost(keyword)
		}
		s.keyword(keyword, detail, boost)
	}
	for _, phrase := range joinPhrases {
		if c.following == "JOIN" {
			phrase = strings.TrimSuffix(phrase, " JOIN")
		}
		s.keyword(phrase, "join keyword", 1300+s.clauseBoost(phrase))
	}
}

func (s *suggester) keyword(word, detail string, boost float64) {
	if s.lowerCase {
		word = strings.ToLower(word)
	}
	s.add(completion{kind: keywordCompletion, label: word, detail: detail, apply: word + " "}, boost)
}

func (s *suggester) clauseBoost(keyword string) float64 {
	if s.context.position == clausePosition && strings.HasPrefix(keyword, strings.ToUpper(s.context.prefix)) {
		return 3000
	}
	return 0
}

func (s *suggester) types() {
	for _, name := range loadVocabulary().DataTypes {
		if slices.Contains(s.dialect.Complete, name) || s.dialect.classify(name) == typeWord {
			s.add(completion{kind: keywordCompletion, label: name, detail: "data type", apply: name + " "}, 2500)
		}
	}
}

// snippets are the templates of the web client, by what is typed for them.
var snippets = []struct{ prefix, label, body string }{
	{"sel", "select *", "SELECT *\nFROM ${table}\nLIMIT 100;"},
	{"ins", "insert into", "INSERT INTO ${table} (${columns})\nVALUES (${values});"},
	{"upd", "update set", "UPDATE ${table}\nSET ${column} = ${value}\nWHERE ${condition};"},
	{"cte", "common table expression", "WITH ${name} AS (\n  SELECT ${columns}\n  FROM ${table}\n)\nSELECT *\nFROM ${name};"},
	{"join", "join", "JOIN ${table} ON ${left_column} = ${right_column}"},
	{"case", "case when", "CASE\n  WHEN ${condition} THEN ${value}\n  ELSE ${default}\nEND"},
	{"ct", "create table", "CREATE TABLE ${table} (\n  ${column} ${type}\n);"},
	{"ex", "exists", "EXISTS (\n  SELECT 1\n  FROM ${table}\n  WHERE ${condition}\n)"},
	{"nex", "not exists", "NOT EXISTS (\n  SELECT 1\n  FROM ${table}\n  WHERE ${condition}\n)"},
	{"at", "alter table add column", "ALTER TABLE ${table}\nADD COLUMN ${column} ${type};"},
	{"ci", "create index", "CREATE INDEX ${idx_name}\nON ${table} (${column});"},
}

func (s *suggester) snippets() {
	typed := s.context.prefix
	if typed == "" {
		return
	}
	for _, snippet := range snippets {
		byPrefix, byLabel := completionScore(snippet.prefix, typed), completionScore(snippet.label, typed)
		if byPrefix < 0 && (len(typed) <= len(snippet.prefix) || byLabel < 0) {
			continue
		}
		body := snippet.body
		if s.lowerCase {
			body = strings.ToLower(body)
		}
		item := completion{kind: snippetCompletion, label: snippet.label, apply: body, score: max(byPrefix, byLabel)}
		item.detail = strings.NewReplacer("${", "", "}", "", "\n", " ").Replace(body)
		if byPrefix >= 1900 {
			item.score += 4000
		}
		s.items = append(s.items, item)
	}
}

// typeName is a type as the grid's headings show it.
func (s *suggester) typeName(dataType string) string {
	if connection := s.workspace.connection(s.at.ConnectionID); connection != nil && connection.DatabaseType == "postgres" {
		return postgresTypeName(dataType)
	}
	return dataType
}
