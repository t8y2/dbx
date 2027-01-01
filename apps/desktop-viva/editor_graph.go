package main

import (
	_ "embed"
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"
)

// graphLanguageData is written by graph_languages.mjs from the web client's profiles.
//
//go:embed graph_languages.json
var graphLanguageData []byte

// graphLanguage is Cypher or nGQL. Its completion is that of graphCompletion.ts and
// graphCompletionScope.ts.
type graphLanguage struct {
	Name      string          `json:"language"`
	Keywords  []string        `json:"keywords"`
	Reserved  []string        `json:"reserved"`
	Functions []graphFunction `json:"functions"`

	nebula                        bool
	keywords, reserved, functions map[string]bool
}

type graphFunction struct {
	Name       string   `json:"name"`
	Parameters []string `json:"parameters"`
	Template   string   `json:"template"`
}

var loadGraphLanguages = sync.OnceValue(func() map[string]*graphLanguage {
	languages := make(map[string]*graphLanguage)
	if err := json.Unmarshal(graphLanguageData, &languages); err != nil {
		panic("graph_languages.json: " + err.Error())
	}
	set := func(words []string) map[string]bool {
		known := make(map[string]bool)
		for _, word := range words {
			known[word] = true
		}
		return known
	}
	for name, g := range languages {
		g.nebula, g.keywords, g.reserved, g.functions = name == "nebula", set(g.Keywords), set(g.Reserved), make(map[string]bool)
		for _, function := range g.Functions {
			g.functions[strings.ToLower(function.Name)] = true
		}
	}
	return languages
})

// dialect is how the editor colors the language.
func (g *graphLanguage) dialect() dialect {
	d := dialect{language: g, slashComments: true, words: make(map[string]wordClass), builtins: make(map[string]bool)}
	for name := range g.functions {
		d.words[name], d.builtins[name] = keywordWord, true
	}
	for word := range g.keywords {
		word = strings.ToLower(word)
		d.words[word] = keywordWord
		delete(d.builtins, word)
	}
	return d
}

func isGraphWord(r rune) bool { return r == '$' || isWordStart(r) }

func (g *graphLanguage) tokenize(text string) []token {
	tokens := make([]token, 0, len(text)/5)
	for at := 0; at < len(text); {
		start, kind := at, symbolToken
		r, size := utf8.DecodeRuneInString(text[at:])
		rest := text[at:]
		switch {
		case unicode.IsSpace(r):
			at += size
			continue
		case strings.HasPrefix(rest, "//") || g.nebula && r == '#':
			kind, at = commentToken, lineEnd(text, at)
		case strings.HasPrefix(rest, "/*"):
			kind, at = commentToken, blockCommentEnd(text, at)
		case r == '"' || r == '\'' || r == '`':
			if kind = stringToken; r == '`' {
				kind = quotedToken
			}
			at, _ = graphQuoteEnd(text, at)
		case isGraphWord(r):
			kind = wordToken
			for at < len(text) {
				if r, size = utf8.DecodeRuneInString(text[at:]); !isGraphWord(r) && !unicode.IsDigit(r) {
					break
				}
				at += size
			}
		case unicode.IsDigit(r):
			kind, at = numberToken, max(numberEnd(text, at), at+size)
			if strings.HasSuffix(text[start:at], "..") { // a range of steps, as in *1..3
				at -= 2
			} else if dots := strings.Index(text[start:at], ".."); dots > 0 {
				at = start + dots
			}
		default:
			at += size
			const operators = "*+-<>=&|~%^"
			if strings.ContainsRune(operators, r) {
				for at < len(text) && strings.IndexByte(operators, text[at]) >= 0 {
					at++
				}
			}
		}
		tokens = append(tokens, token{kind, start, at})
	}
	return tokens
}

// graphQuoteEnd is the end of what is quoted at at, and whether it has its closing quote.
func graphQuoteEnd(text string, at int) (int, bool) {
	quote := text[at]
	for at++; at < len(text); at++ {
		switch {
		case text[at] == '\\' && quote != '`':
			at++
		case text[at] == quote:
			if at+1 >= len(text) || text[at+1] != quote {
				return at + 1, true
			}
			at++
		}
	}
	return len(text), false
}

// graphToken is a token with what completion asks of it. Word is its text in upper case, and
// name the identifier it can be.
type graphToken struct {
	token
	text, word, name string
	named            bool
	keyword          bool
}

func (g *graphLanguage) read(text string) []graphToken {
	var tokens []graphToken
	for _, t := range g.tokenize(text) {
		if t.kind == commentToken {
			continue
		}
		part := graphToken{token: t, text: text[t.Start:t.End]}
		switch t.kind {
		case wordToken:
			part.name, part.named, part.word = part.text, true, strings.ToUpper(part.text)
			part.keyword = g.keywords[part.word]
		case quotedToken:
			part.name, part.named = part.text[1:], true
			if _, closed := graphQuoteEnd(text, t.Start); closed {
				part.name = strings.TrimSuffix(part.name, "`")
			}
			part.name = strings.ReplaceAll(part.name, "``", "`")
			part.word = strings.ToUpper(part.text)
		case stringToken:
		default:
			part.word = part.text
		}
		tokens = append(tokens, part)
	}
	return tokens
}

// graphMode is what Cypher expects where the caret is.
type graphMode uint8

const (
	graphNothing graphMode = iota
	graphExpression
	graphLabel
	graphRelationship
	graphObject // either of them
	graphProperty
	graphDatabase
	graphFunctionName // after the namespace of a function
)

type graphContext struct {
	mode            graphMode
	quoted          bool
	called          bool   // a parenthesis follows
	contextual      string // a keyword that is one only here
	objects         []string
	variables       []string
	namespace       string
	localProperties []string
}

func (g *graphLanguage) place(text string, caret int) *languagePlace {
	c := graphContext{mode: graphExpression}
	place := &languagePlace{}
	place.typed.Start, place.typed.End = caret, caret
	source := text[:caret]
	all := g.tokenize(source)
	if len(all) > 0 {
		switch last := all[len(all)-1]; last.kind {
		case stringToken:
			if _, closed := graphQuoteEnd(source, last.Start); !closed {
				return nil
			}
		case commentToken:
			if line := source[last.Start:last.End]; !strings.HasPrefix(line, "/*") && !strings.Contains(source[last.End:], "\n") ||
				strings.HasPrefix(line, "/*") && blockCommentEnd(source+"*/", last.Start) > last.End {
				return nil
			}
		}
	}
	tokens := g.read(source)
	if count := len(tokens); count > 0 && tokens[count-1].End == caret && tokens[count-1].named {
		last := tokens[count-1]
		tokens = tokens[:count-1]
		place.typed.Start, place.word = last.Start, last.name
		if c.quoted = last.kind == quotedToken; c.quoted {
			place.typed.Start++
			if end, closed := graphQuoteEnd(text, last.Start); closed && !strings.Contains(text[caret:end], "\n") {
				place.typed.End = end
			}
		} else {
			for place.typed.End < len(text) {
				r, size := utf8.DecodeRuneInString(text[place.typed.End:])
				if !isGraphWord(r) && !unicode.IsDigit(r) {
					break
				}
				place.typed.End += size
			}
		}
	}
	for i := len(tokens) - 1; i >= 0; i-- {
		if tokens[i].text == ";" {
			tokens = tokens[i+1:]
			break
		}
	}
	c.called = strings.HasPrefix(strings.TrimLeftFunc(text[place.typed.End:], unicode.IsSpace), "(")
	g.locate(tokens, &c)
	if c.mode == graphNothing {
		return nil
	}
	place.opens = place.word != "" || c.mode != graphExpression
	place.items = func(s *languageSuggester) { g.complete(s, &c) }
	return place
}

// locate finds out what the tokens before the word ask for.
func (g *graphLanguage) locate(before []graphToken, c *graphContext) {
	at := func(i int) graphToken { // from the end
		if i = len(before) - i; i < 0 {
			return graphToken{}
		}
		return before[i]
	}
	scope := g.scope(before)
	c.variables = scope.names
	tail, previous := at(1), at(2)
	if !g.nebula && typePosition5(before) {
		c.contextual = "RELATIONSHIP"
	}
	if scope.stage == 0 {
		c.contextual = "OFFSET"
	}
	if scope.stage == 2 && tail.kind == numberToken {
		switch previous.word {
		case "LIMIT":
			c.contextual = "OFFSET"
		case "OFFSET":
			c.contextual = "LIMIT"
		}
	}
	switch {
	case tail.text == ".":
		c.mode = graphProperty
		if binding, known := scope.bindings[previous.name]; known && previous.named {
			c.objects = binding.objects
		} else if previous.named && g.nebula {
			c.objects = []string{previous.name}
		}
		var parts []string
		for i := 2; at(i).named; i += 2 {
			parts = append([]string{at(i).name}, parts...)
			if at(i+1).text != "." {
				break
			}
		}
		if len(parts) > 0 && scope.bindings[parts[0]] == nil {
			namespace := strings.ToLower(strings.Join(parts, ".")) + "."
			for name := range g.functions {
				if strings.HasPrefix(name, namespace) {
					c.mode, c.namespace, c.objects = graphFunctionName, namespace, nil
				}
			}
		}
		if g.nebula { // it qualifies the properties of nodes with a tag: v.player.name
			binding := scope.bindings[previous.name]
			switch {
			case at(3).text == "." && previous.named:
				c.objects = []string{previous.name}
			case previous.named && binding != nil && !binding.relationship, previous.name == "$$", previous.text == "^":
				c.mode = graphLabel
			}
			if previous.text == "-" && at(3).text == "$" {
				c.mode, c.objects, c.localProperties = graphProperty, nil, scope.pipeline
			}
		}
	case tail.text == ":" && c.contextual == "":
		var open []string
		for _, t := range before {
			switch t.text {
			case "(", "[", "{":
				open = append(open, t.text)
			case ")", "]", "}":
				open = open[:max(len(open)-1, 0)]
			}
		}
		c.mode = graphNothing
		if len(open) > 0 && open[len(open)-1] == "[" {
			c.mode = graphRelationship
		} else if len(open) > 0 && open[len(open)-1] == "(" {
			c.mode = graphLabel
		}
	case g.nebula:
		asks := func(words ...string) bool {
			return slices.ContainsFunc(before, func(t graphToken) bool { return slices.Contains(words, t.word) })
		}
		switch {
		case tail.word == "USE":
			c.mode = graphDatabase
		case slices.Contains([]string{"OVER", "EDGE", "EDGES"}, tail.word):
			c.mode = graphRelationship
		case slices.Contains([]string{"TAG", "TAGS", "VERTEX"}, tail.word):
			c.mode = graphLabel
		case tail.word == "ON" && asks("LOOKUP", "FETCH"):
			c.mode = graphObject
		case tail.text == ",":
			for i := 2; i <= len(before); i++ {
				if word := at(i).word; word == "OVER" {
					c.mode = graphRelationship
					break
				} else if slices.Contains([]string{"YIELD", "WHERE", "RETURN", "|", ";"}, word) {
					break
				}
			}
		}
	}
	if scope.inProperties {
		c.mode, c.objects = graphProperty, scope.objects
	}
	for i := 1; i <= len(before); i++ {
		if t := at(i); t.word == "CALL" && t.keyword {
			if !slices.ContainsFunc(before[len(before)-i+1:], func(t graphToken) bool { return !t.named && t.text != "." }) {
				c.mode = graphNothing // a procedure, which nobody knows the names of
			}
			break
		} else if t.keyword && slices.Contains([]string{"RETURN", "WITH", "YIELD", "MATCH", "WHERE"}, t.word) {
			break
		}
	}
	if c.quoted && c.mode == graphExpression {
		c.mode = graphNothing
	}
}

// typePosition5 reports whether Cypher 5 takes the name of a type: in SHOW, and after
// IS [NOT] TYPED or ::, also inside a list or a union of types.
func typePosition5(tokens []graphToken) bool {
	word := func(i int) string {
		if i < 0 || i >= len(tokens) {
			return ""
		}
		return tokens[i].word
	}
	i := len(tokens) - 1
	if word(i-1) != "." && (word(i) == "SHOW" || word(i) == "IS") {
		return true
	}
	if word(i) == "ANY" {
		i--
	}
	if word(i) == "|" || word(i) == "<" && (word(i-1) == "LIST" || word(i-1) == "ANY") {
		for ; i >= 0 && word(i) != "TYPED" && word(i) != ":"; i-- {
			if word(i) == "" || strings.Trim(word(i), "ABCDEFGHIJKLMNOPQRSTUVWXYZ") != "" && strings.Trim(word(i), "<>|") != "" ||
				slices.Contains([]string{"AND", "OR", "RETURN", "WHERE", "IN", "AS"}, word(i)) {
				return false
			}
		}
	}
	if word(i) == ":" && word(i-1) == ":" {
		return true
	}
	if word(i) != "TYPED" {
		return false
	}
	if i--; word(i) == "NOT" {
		i--
	}
	return word(i) == "IS" && word(i-1) != "."
}

func (g *graphLanguage) complete(s *languageSuggester, c *graphContext) {
	named := func(name string, kind completionKind, detail string) {
		apply, plain := name, name != "" && !isDigit(name[0]) && !g.reserved[strings.ToUpper(name)]
		for _, r := range name {
			plain = plain && (isWordStart(r) || unicode.IsDigit(r))
		}
		if quoted := strings.ReplaceAll(name, "`", "``") + "`"; c.quoted {
			apply = quoted
		} else if !plain {
			apply = "`" + quoted
		}
		s.add(completion{kind: kind, label: name, detail: detail, apply: apply}, 100)
	}
	switch c.mode {
	case graphDatabase:
		for _, name := range s.workspace.metadata.databaseNames(s.workspace, s.at.ConnectionID) {
			named(name, schemaCompletion, "nGQL space")
		}
		return
	case graphProperty:
		for _, name := range c.objects {
			object := s.index.table("", name, "")
			if object == nil {
				continue
			}
			for _, column := range s.workspace.metadata.tableColumns(s.workspace, s.at, object).Columns {
				named(column.Name, columnCompletion, strings.TrimSuffix(object.Name+" - "+column.DataType, " - "))
			}
		}
		for _, name := range c.localProperties {
			named(name, columnCompletion, "nGQL pipeline column")
		}
		return
	case graphLabel, graphRelationship, graphObject:
		for _, object := range s.index.objects {
			edge := g.nebula && object.Kind == "view"
			detail := "Cypher label"
			switch {
			case edge:
				detail = "nGQL edge"
			case g.nebula:
				detail = "nGQL tag"
			}
			// What is known of a Neo4j database are the labels, and not the types of relationships.
			if c.mode == graphObject || (c.mode == graphRelationship) == edge {
				named(object.Name, tableCompletion, detail)
			}
		}
		return
	}
	relationship := false
	if c.mode == graphExpression {
		for _, word := range g.Keywords {
			if (word == "RELATIONSHIP" || word == "OFFSET") && word != c.contextual {
				continue
			}
			boost := 40.0
			if word == c.contextual {
				boost = 500
			}
			s.keyword(word, g.Name, boost)
		}
		if !c.called && c.contextual == "" {
			for _, name := range c.variables {
				relationship = relationship || !g.nebula && strings.EqualFold(name, "relationship")
				named(name, columnCompletion, g.Name+" variable")
			}
		}
		s.snippets()
	}
	for _, function := range g.Functions {
		name, known := strings.CutPrefix(function.Name, c.namespace)
		if !known {
			continue
		}
		var required []string
		for _, parameter := range function.Parameters {
			if !strings.HasSuffix(parameter, "?") && !strings.HasPrefix(parameter, "...") {
				required = append(required, "${"+parameter+"}")
			}
		}
		parameters := strings.Join(required, ", ")
		if function.Template != "" {
			parameters = function.Template
		}
		apply := name
		if !c.called {
			apply = name + "(" + parameters + ")"
		}
		boost := 30.0
		if relationship && function.Name == "relationships" {
			boost = -200 // not before the variable
		}
		s.add(completion{kind: functionCompletion, label: name, detail: g.Name + " - " + name + "(" + strings.Join(function.Parameters, ", ") + ")", apply: apply}, boost)
	}
}
