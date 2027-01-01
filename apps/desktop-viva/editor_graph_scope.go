package main

import (
	"slices"
	"strings"
)

// graphBinding is a name a graph query has given to something.
type graphBinding struct {
	objects      []string // the labels or types it is known to have
	relationship bool
}

// graphScope is what is known where the tokens end.
type graphScope struct {
	bindings     map[string]*graphBinding
	names        []string // in the order they were given
	pipeline     []string // the columns before the last | of nGQL
	stage        int      // how many tokens follow that |, or -1
	inProperties bool     // a name of a property is asked for, in { }
	objects      []string // of what those are the properties
}

func (s *graphScope) bind(name string, binding *graphBinding) {
	if s.bindings[name] == nil {
		s.names = append(s.names, name)
	}
	s.bindings[name] = binding
}

var (
	graphClauses       = strings.Fields("MATCH CREATE MERGE WHERE WITH RETURN UNWIND CALL YIELD ORDER SKIP LIMIT SET REMOVE DELETE UNION GO LOOKUP FETCH")
	graphBeforeOperand = strings.Fields(", . AS DISTINCT AND OR XOR NOT IN CASE WHEN WITH BY WHERE YIELD RETURN")
	graphInfix         = strings.Fields("LIMIT SKIP CONTAINS THEN ELSE")
)

// project is the scope after WITH or YIELD: the names these give on.
func (s *graphScope) project(tokens []graphToken) *graphScope {
	out := &graphScope{bindings: map[string]*graphBinding{}}
	add := func(part []graphToken) {
		if len(part) > 0 && part[0].word == "DISTINCT" {
			part = part[1:]
		}
		if len(part) == 1 && part[0].text == "*" {
			for _, name := range s.names {
				out.bind(name, s.bindings[name])
			}
		}
		alias := slices.IndexFunc(part, func(t graphToken) bool { return t.keyword && t.word == "AS" })
		var name graphToken
		switch {
		case alias >= 0 && alias+1 < len(part):
			name = part[alias+1]
		case alias < 0 && len(part) == 1:
			name = part[0]
		}
		if !name.named || name.name == "" {
			return
		}
		binding := new(graphBinding)
		if known := s.bindings[part[0].name]; part[0].named && known != nil && (alias == 1 || len(part) == 1) {
			binding = known
		}
		out.bind(name.name, binding)
	}
	depth, start := 0, 0
	for i, t := range tokens {
		switch t.text {
		case "(", "[", "{":
			depth++
		case ")", "]", "}":
			depth--
		case ",":
			if depth == 0 {
				add(tokens[start:i])
				start = i + 1
			}
		}
	}
	add(tokens[start:])
	return out
}

// graphFrame is an open parenthesis, bracket or brace.
type graphFrame struct {
	kind    string // node, relationship, properties or nothing
	objects []string
}

func (g *graphLanguage) scope(tokens []graphToken) *graphScope {
	s := &graphScope{bindings: map[string]*graphBinding{}}
	at := func(i int) graphToken {
		if i < 0 || i >= len(tokens) {
			return graphToken{}
		}
		return tokens[i]
	}
	var (
		clause, projects string
		projection       int
		stage            int
		pipeline         []string
		stack            []graphFrame
		expectsOperand   = true
	)
	takeOver := func(from *graphScope) { s.bindings, s.names = from.bindings, from.names }
	for i := 0; i < len(tokens); i++ {
		t, previous := tokens[i], at(i-1)
		// In "x CONTAINS limit LIMIT 1" the first limit is a value, and only the second a clause.
		operand := expectsOperand
		if len(stack) == 0 {
			if !operand && (t.word == "STARTS" || t.word == "ENDS") && at(i+1).word == "WITH" {
				i++
				expectsOperand = true
				continue
			}
			symbols := t.kind == symbolToken && strings.Trim(t.text, "+*/%^<>=!~&|-") == ""
			expectsOperand = previous.text != "." && !(t.text == "*" && operand) &&
				(slices.Contains(graphBeforeOperand, t.word) || !operand && slices.Contains(graphInfix, t.word) || symbols)
		}
		if t.kind == stringToken {
			continue
		}
		if len(stack) == 0 && previous.text != "." && t.keyword && slices.Contains(graphClauses, t.word) {
			if projects != "" && !g.reserved[t.word] && (operand || t.word == "LOOKUP") {
				continue
			}
			if projects == "WITH" {
				takeOver(s.project(tokens[projection:i]))
			}
			projects = ""
			if t.word == "UNION" {
				takeOver(&graphScope{bindings: map[string]*graphBinding{}})
			}
			clause = t.word
			if t.word == "WITH" || t.word == "RETURN" || t.word == "YIELD" {
				projects, projection = t.word, i+1
			}
		}
		if next := at(i + 1); len(stack) == 0 && clause == "UNWIND" && t.word == "AS" && next.named {
			s.bind(next.name, new(graphBinding))
		}
		if g.nebula && len(stack) == 0 && t.text == "|" {
			// Sorting and pages change the rows and keep the columns.
			if projects != "" {
				takeOver(s.project(tokens[projection:i]))
			} else if stage == 0 || !slices.Contains([]string{"ORDER", "OFFSET", "LIMIT"}, at(stage).word) {
				takeOver(&graphScope{bindings: map[string]*graphBinding{}})
			}
			pipeline, stage, projects, clause = slices.Clone(s.names), i+1, "", ""
		}
		switch t.text {
		case "(", "[", "{":
			stack = append(stack, g.open(s, tokens, i, clause, stack))
		case ")", "]", "}":
			stack = stack[:max(len(stack)-1, 0)]
		}
	}
	s.pipeline, s.stage = pipeline, -1
	if stage > 0 && len(stack) == 0 {
		s.stage = len(tokens) - stage
	}
	if len(stack) > 0 {
		tail := at(len(tokens) - 1).text
		top := stack[len(stack)-1]
		s.inProperties, s.objects = top.kind == "properties" && (tail == "{" || tail == ","), top.objects
	}
	return s
}

// open reads what the parenthesis, bracket or brace at token i begins. That of a pattern names
// a node or a relationship.
func (g *graphLanguage) open(s *graphScope, tokens []graphToken, i int, clause string, stack []graphFrame) graphFrame {
	at := func(i int) graphToken {
		if i < 0 || i >= len(tokens) {
			return graphToken{}
		}
		return tokens[i]
	}
	t, previous := tokens[i], at(i-1)
	arrow := previous.text != "" && strings.Trim(previous.text, "<>-") == ""
	boundary := i == 0 || previous.keyword || previous.text == "=" || previous.text == "," || previous.text == "(" || arrow
	pattern := clause == "MATCH" || clause == "CREATE" || clause == "MERGE"
	switch {
	case pattern && boundary && (t.text == "(" || t.text == "[" && strings.Contains(previous.text, "-")):
		frame := graphFrame{kind: "node"}
		if t.text == "[" {
			frame.kind = "relationship"
		}
		variable, next := at(i+1), i+1
		if variable.named {
			next++
		}
		for at(next).text == ":" || at(next).text == "|" || at(next).text == "&" {
			if at(next+1).text == ":" {
				next++
			}
			if label := at(next + 1); label.named {
				frame.objects = append(frame.objects, label.name)
			}
			next += 2
		}
		// A keyword that is not reserved can still name something.
		if variable.named && variable.name != "" && (!variable.keyword || !g.reserved[variable.word]) {
			objects := frame.objects
			if known := s.bindings[variable.name]; len(objects) == 0 && known != nil {
				objects = known.objects
			}
			s.bind(variable.name, &graphBinding{objects: objects, relationship: frame.kind == "relationship"})
		}
		if path := at(i - 2); t.text == "(" && previous.text == "=" && path.named {
			s.bind(path.name, new(graphBinding))
		}
		return frame
	case t.text == "{" && len(stack) > 0 && (stack[len(stack)-1].kind == "node" || stack[len(stack)-1].kind == "relationship"):
		return graphFrame{kind: "properties", objects: stack[len(stack)-1].objects}
	}
	return graphFrame{}
}
