package main

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// commandDoc is what a server says about one of its commands (redisCommandDocs.ts).
type commandDoc struct {
	name           string // with that of a subcommand after a space, in capitals
	summary, group string
	arity          int // with the name of the command; a negative one is the least
	keys           []keySpec
	arguments      []*commandArgument
}

// commandArgument is a part of the grammar of a command.
type commandArgument struct {
	name, token, kind, summary         string
	optional, multiple, multipleTokens bool
	values                             []string
	arguments                          []*commandArgument
}

// keySpec tells which of the arguments are keys.
type keySpec struct {
	index            int    // of the first, or 0 when keyword finds it
	keyword          string // that comes before the first
	from             int    // where the keyword is looked for
	counted          bool   // an argument says how many there are
	last, step       int
	limit            int
	countAt, firstAt int
}

func docMapOf(value any) *docMap {
	switch v := value.(type) {
	case *docMap:
		return v
	case []any:
		fields := newDocMap()
		alternating := len(v)%2 == 0
		for i := 0; i < len(v); i += 2 {
			_, isText := v[i].(string)
			alternating = alternating && isText
		}
		for i, item := range v {
			switch entry := item.(type) {
			case string:
				if alternating && i%2 == 0 {
					fields.set(entry, v[i+1])
				}
			case *docMap:
				if name, ok := entry.values["key"].(string); ok && !alternating {
					fields.set(name, entry.values["value"])
				}
			case []any:
				if len(entry) > 1 && !alternating {
					if name, ok := entry[0].(string); ok {
						fields.set(name, entry[1])
					}
				}
			}
		}
		return fields
	}
	return newDocMap()
}

func (m *docMap) text(name string) string {
	text, _ := m.values[name].(string)
	return strings.TrimSpace(text)
}

func docNumber(value any) (int, bool) {
	n, err := strconv.Atoi(fmt.Sprint(value))
	return n, err == nil
}

func (m *docMap) number(name string) (int, bool) { return docNumber(m.values[name]) }

func docList(value any) []any {
	items, _ := value.([]any)
	return items
}

func commandName(name string) string {
	return strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(name), "|", " "))
}

func readArguments(value any) (arguments []*commandArgument) {
	for _, item := range docList(value) {
		fields := docMapOf(item)
		a := &commandArgument{name: fields.text("name"), token: strings.ToUpper(fields.text("token")), kind: fields.text("type"), summary: fields.text("summary")}
		if a.name == "" {
			continue
		}
		flags := map[string]bool{}
		for _, flag := range docList(fields.values["flags"]) {
			flags[strings.ReplaceAll(strings.ToLower(fmt.Sprint(flag)), "-", "_")] = true
		}
		a.optional, a.multiple, a.multipleTokens = flags["optional"], flags["multiple"], flags["multiple_token"]
		for _, value := range docList(fields.values["enum"]) {
			if text, ok := value.(string); ok && text != "" {
				a.values = append(a.values, text)
			}
		}
		a.arguments = readArguments(fields.values["arguments"])
		arguments = append(arguments, a)
	}
	return arguments
}

func readKeySpecs(value any) (specs []keySpec) {
	for _, item := range docList(value) {
		fields := docMapOf(item)
		begin, find := docMapOf(fields.values["begin_search"]), docMapOf(fields.values["find_keys"])
		from, keys := docMapOf(begin.values["spec"]), docMapOf(find.values["spec"])
		var spec keySpec
		switch begin.text("type") {
		case "index":
			spec.index, _ = from.number("index")
		case "keyword":
			spec.keyword = strings.ToUpper(from.text("keyword"))
			var ok bool
			if spec.from, ok = from.number("startfrom"); !ok {
				spec.from = 1
			}
		}
		spec.step, _ = keys.number("keystep")
		if spec.index < 1 && spec.keyword == "" || spec.step < 1 {
			continue
		}
		ok := false
		switch find.text("type") {
		case "range":
			spec.last, ok = keys.number("lastkey")
			spec.limit, _ = keys.number("limit")
		case "keynum":
			spec.counted = true
			spec.countAt, ok = keys.number("keynumidx")
			spec.firstAt, _ = keys.number("firstkey")
		}
		if ok {
			specs = append(specs, spec)
		}
	}
	return specs
}

// readDocs reads the reply to COMMAND DOCS, with the subcommands.
func readDocs(value any, docs map[string]*commandDoc) {
	all := docMapOf(value)
	for _, raw := range all.names {
		fields := docMapOf(all.values[raw])
		d := &commandDoc{name: commandName(raw), summary: fields.text("summary"), group: fields.text("group")}
		if d.name == "" {
			continue
		}
		d.arity, _ = fields.number("arity")
		d.keys, d.arguments = readKeySpecs(fields.values["key_specs"]), readArguments(fields.values["arguments"])
		docs[d.name] = d
		if fields.values["subcommands"] != nil {
			readDocs(fields.values["subcommands"], docs)
		}
	}
}

// readCatalog reads the reply to COMMAND, which older servers have too. It tells no more
// than the names, the arity and where the keys are.
func readCatalog(value any, docs map[string]*commandDoc) {
	items := docList(value)
	if len(items) >= 6 {
		name, isText := items[0].(string)
		arity, isNumber := docNumber(items[1])
		first, hasKeys := docNumber(items[3])
		if isText && isNumber && hasKeys {
			d := docs[commandName(name)]
			if d == nil {
				d = &commandDoc{name: commandName(name)}
				docs[d.name] = d
			}
			if d.arity == 0 {
				d.arity = arity
			}
			last, _ := docNumber(items[4])
			step, _ := docNumber(items[5])
			if len(d.keys) == 0 && first > 0 && step > 0 {
				if last >= 0 { // it counts from the start, and that of COMMAND DOCS from the first key
					last = max(last-first, 0)
				}
				d.keys = []keySpec{{index: first, last: last, step: step}}
			}
			if len(items) > 9 {
				readCatalog(items[9], docs)
			}
			return
		}
	}
	for _, item := range items {
		if entry, ok := item.(*docMap); ok { // a node of a cluster and its reply
			item = entry.values["value"]
		}
		readCatalog(item, docs)
	}
}

// commandDocs finds what can come next in a command (redisCompletion.ts). All of it comes
// from the server that is connected.
type commandDocs struct {
	all   map[string]*commandDoc
	first []*commandDoc
	below map[string][]*commandDoc // the subcommands
}

func newCommandDocs(all map[string]*commandDoc) *commandDocs {
	docs := &commandDocs{all: all, below: map[string][]*commandDoc{}}
	names := make([]string, 0, len(all))
	for name := range all {
		names = append(names, name)
	}
	slices.Sort(names)
	seen := map[string]bool{}
	for _, name := range names {
		words := strings.Split(name, " ")
		for i := range words {
			head := strings.Join(words[:i+1], " ")
			if seen[head] {
				continue
			}
			seen[head] = true
			doc := all[head]
			if doc == nil {
				doc = &commandDoc{name: head, group: all[name].group, arity: all[name].arity}
			}
			if i == 0 {
				docs.first = append(docs.first, doc)
			} else {
				parent := strings.Join(words[:i], " ")
				docs.below[parent] = append(docs.below[parent], doc)
			}
		}
	}
	return docs
}

// commandHint is something that can come next.
type commandHint struct {
	label, summary, detail string
	insert                 string
	example                bool // insert has made-up arguments after the command
	spaced                 bool // more has to follow
}

// commandToken is a word of a command as the server gets it, and where it is written.
type commandToken struct {
	value string
	start int
}

// commandTokens splits a command as the core does.
func commandTokens(text string) (tokens []commandToken) {
	var value []byte
	start, quote := -1, byte(0)
	end := func() {
		if start >= 0 {
			tokens = append(tokens, commandToken{string(value), start})
		}
		value, start = nil, -1
	}
	for i := 0; i < len(text); i++ {
		c := text[i]
		space := c == ' ' || c == '\t' || c == '\n' || c == '\r'
		if start < 0 {
			if space {
				continue
			}
			start = i
		}
		switch {
		case c == '\\' && i+1 < len(text):
			i++
			switch text[i] {
			case 'n':
				value = append(value, '\n')
			case 'r':
				value = append(value, '\r')
			case 't':
				value = append(value, '\t')
			case 'a':
				value = append(value, 7)
			case 'b':
				value = append(value, 8)
			case 'x':
				if i+2 < len(text) {
					if n, err := strconv.ParseUint(text[i+1:i+3], 16, 8); err == nil {
						value = append(value, byte(n))
						i += 2
						continue
					}
				}
				value = append(value, 'x')
			default:
				value = append(value, text[i])
			}
		case quote != 0 && c == quote:
			quote = 0
		case quote != 0:
			value = append(value, c)
		case c == '"' || c == '\'':
			quote = c
		case space:
			end()
		default:
			value = append(value, c)
		}
	}
	end()
	return tokens
}

// completionPlace is where in a command the cursor is.
type completionPlace struct {
	from   int    // the start of the word that is completed
	prefix string // what is there of it
	head   string // the command, when its subcommand is next
	doc    *commandDoc
	before []string // the arguments that are there already
}

func (docs *commandDocs) place(text string) completionPlace {
	tokens := commandTokens(text)
	at := completionPlace{from: len(text)}
	if n := len(tokens); n > 0 && !strings.ContainsRune(" \t\n", rune(text[len(text)-1])) {
		at.from, at.prefix = tokens[n-1].start, tokens[n-1].value
		tokens = tokens[:n-1]
	}
	if len(tokens) == 0 {
		return at
	}
	words, upper := make([]string, len(tokens)), make([]string, len(tokens))
	for i, token := range tokens {
		words[i], upper[i] = token.value, strings.ToUpper(token.value)
	}
	if head := strings.Join(upper, " "); docs.below[head] != nil {
		at.head = head
		return at
	}
	for n := len(upper); n > 0; n-- {
		if doc := docs.all[strings.Join(upper[:n], " ")]; doc != nil {
			at.doc, at.before = doc, words[n:]
			return at
		}
	}
	at.before = words[1:]
	return at
}

// wantsKey reports whether the next argument is a key.
func (at completionPlace) wantsKey() bool {
	if at.doc == nil {
		return false
	}
	return slices.ContainsFunc(at.doc.keys, func(spec keySpec) bool { return spec.has(len(at.before), at.before) })
}

// has reports whether argument i is a key, after the arguments before it.
func (s keySpec) has(i int, before []string) bool {
	start := s.index - 1
	if s.keyword != "" {
		start = -1
		if s.from < 0 {
			for at := min(max(len(before)+1+s.from, 0), len(before)-1); at >= 0; at-- {
				if strings.ToUpper(before[at]) == s.keyword {
					start = at + 1
					break
				}
			}
		} else {
			for at := max(s.from-1, 0); at < len(before); at++ {
				if strings.ToUpper(before[at]) == s.keyword {
					start = at + 1
					break
				}
			}
		}
	}
	if start < 0 || i < start {
		return false
	}
	if s.counted {
		if start+s.countAt >= len(before) {
			return false
		}
		count, err := strconv.Atoi(before[start+s.countAt])
		first := start + s.firstAt
		return err == nil && i >= first && i <= first+max(count-1, 0)*s.step && (i-first)%s.step == 0
	}
	last := start + s.last
	if s.last < 0 { // from the end, where a value can follow the keys
		last = len(before) + 1 + s.last
	}
	if i == start {
		last = start
	} else if s.last == -1 && s.limit > 1 { // the same number of other values follows the keys
		last = start + (int(math.Ceil(float64(len(before)-start)/float64(s.limit)))-1)*s.step
	}
	return i <= last && (i-start)%s.step == 0
}

// groupOrder puts the commands of the usual groups first.
var groupOrder = map[string]int{"string": 110, "generic": 108, "connection": 100, "server": 96}

func (docs *commandDocs) commands(all []*commandDoc, head, prefix string) (found []commandHint) {
	var matching []*commandDoc
	for _, doc := range all {
		if strings.HasPrefix(strings.TrimPrefix(doc.name, head), strings.ToUpper(prefix)) {
			matching = append(matching, doc)
		}
	}
	rank := func(doc *commandDoc) int {
		if n := groupOrder[doc.group]; n > 0 {
			return n
		}
		return 90
	}
	slices.SortStableFunc(matching, func(a, b *commandDoc) int { return rank(b) - rank(a) })
	for _, doc := range matching {
		label, example := strings.TrimPrefix(doc.name, head), strings.TrimPrefix(doc.example(), head)
		found = append(found, commandHint{label: label, summary: doc.summary, detail: firstText(doc.group, "unknown"), insert: example, example: example != label, spaced: true})
	}
	return found
}

var placeholderMarks = regexp.MustCompile(`[^a-zA-Z0-9_-]+`)

func (a *commandArgument) example() []string {
	if len(a.values) > 0 {
		return a.values[:1]
	}
	nested := exampleArguments(a.arguments)
	placeholder := firstText(placeholderMarks.ReplaceAllString(a.name, "_"), "value")
	switch {
	case a.kind == "pure-token":
		if a.token == "" {
			return nil
		}
		return []string{a.token}
	case a.token != "" && len(nested) > 0:
		return append([]string{a.token}, nested...)
	case len(nested) > 0:
		return nested
	case a.token != "":
		return []string{a.token, placeholder}
	}
	return []string{placeholder}
}

func exampleArguments(arguments []*commandArgument) (words []string) {
	for _, a := range arguments {
		if a.optional {
			continue
		}
		if a.kind == "oneof" {
			if i := slices.IndexFunc(a.arguments, func(choice *commandArgument) bool { return !choice.optional }); i >= 0 {
				words = append(words, a.arguments[i].example()...)
			}
			continue
		}
		words = append(words, a.example()...)
	}
	return words
}

// example is the command with a word for each argument it needs.
func (d *commandDoc) example() string {
	words := exampleArguments(d.arguments)
	if len(words) == 0 && d.arity != 0 {
		count := d.arity - 1
		if d.arity < 0 {
			count = -d.arity - 1
		}
		for i := range min(count, 8) {
			words = append(words, fmt.Sprint("arg", i+1))
		}
	}
	return strings.Join(append([]string{d.name}, words...), " ")
}

// grammar is a machine that reads the arguments of a command, to know what can follow.
type grammar struct{ steps [][]grammarStep }

// grammarStep goes on to another state: with a certain word, with any, or with none.
type grammarStep struct {
	to       int
	token    string
	argument *commandArgument // nil for one that takes no word
}

func (g *grammar) state() int {
	g.steps = append(g.steps, nil)
	return len(g.steps) - 1
}

func (g *grammar) add(from int, step grammarStep) { g.steps[from] = append(g.steps[from], step) }

func (g *grammar) sequence(arguments []*commandArgument, start, end int) {
	from := start
	for i, a := range arguments {
		to := end
		if i < len(arguments)-1 {
			to = g.state()
		}
		g.argument(a, from, to)
		from = to
	}
	if len(arguments) == 0 {
		g.add(start, grammarStep{to: end})
	}
}

func (g *grammar) content(a *commandArgument, start, end int) {
	switch {
	case a.kind == "pure-token":
		g.add(start, grammarStep{to: end})
	case a.kind == "block":
		g.sequence(a.arguments, start, end)
	case a.kind == "oneof":
		for _, choice := range a.arguments {
			g.argument(choice, start, end)
		}
	case len(a.values) > 0:
		for _, value := range a.values {
			g.add(start, grammarStep{end, strings.ToUpper(value), a})
		}
	default:
		g.add(start, grammarStep{to: end, argument: a})
	}
}

func (g *grammar) core(a *commandArgument, start, end int) {
	if a.token != "" {
		content := g.state()
		g.add(start, grammarStep{content, a.token, a})
		start = content
	}
	g.content(a, start, end)
}

func (g *grammar) argument(a *commandArgument, start, end int) {
	if a.optional {
		g.add(start, grammarStep{to: end})
	}
	if !a.multiple {
		g.core(a, start, end)
		return
	}
	repeated, again := g.state(), start
	if a.token != "" && !a.multipleTokens && a.kind != "pure-token" { // the token comes once
		again = g.state()
		g.add(start, grammarStep{again, a.token, a})
		g.content(a, again, repeated)
	} else {
		g.core(a, start, repeated)
	}
	g.add(repeated, grammarStep{to: end})
	g.add(repeated, grammarStep{to: again})
}

// tokens are the words of the grammar that can follow the arguments before.
func (at completionPlace) tokens() (found []commandHint) {
	if at.doc == nil || len(at.doc.arguments) == 0 {
		return nil
	}
	g := &grammar{}
	start, end := g.state(), g.state()
	g.sequence(at.doc.arguments, start, end)
	reach := func(states map[int]bool) map[int]bool {
		var pending []int
		for state := range states {
			pending = append(pending, state)
		}
		for len(pending) > 0 {
			state := pending[len(pending)-1]
			pending = pending[:len(pending)-1]
			for _, step := range g.steps[state] {
				if step.argument == nil && !states[step.to] {
					states[step.to] = true
					pending = append(pending, step.to)
				}
			}
		}
		return states
	}
	active := reach(map[int]bool{start: true})
	for _, word := range at.before {
		next := map[int]bool{}
		for state := range active {
			for _, step := range g.steps[state] {
				if step.argument != nil && (step.token == "" || step.token == strings.ToUpper(word)) {
					next[step.to] = true
				}
			}
		}
		active = reach(next)
	}
	seen := map[string]bool{}
	for state := range g.steps { // in the order of the grammar
		for _, step := range g.steps[state] {
			if !active[state] || step.token == "" || seen[step.token] || !strings.HasPrefix(step.token, strings.ToUpper(at.prefix)) {
				continue
			}
			seen[step.token] = true
			detail := step.argument.name
			if step.argument.kind != "" {
				detail += " · " + step.argument.kind
			}
			found = append(found, commandHint{label: step.token, summary: step.argument.summary, detail: detail, insert: step.token, spaced: true})
		}
	}
	return found
}

// keyCompletions are the keys that have the text in them, those that start with it first.
func keyCompletions(prefix string, names []string) (found []commandHint) {
	lower := strings.ToLower(prefix)
	var others []commandHint
	for _, name := range names {
		at := strings.Index(strings.ToLower(name), lower)
		if at < 0 {
			continue
		}
		c := commandHint{label: name, detail: "key", insert: keyArgument(name)}
		if at == 0 {
			found = append(found, c)
		} else if len(others) < 100 {
			others = append(others, c)
		}
		if len(found) == 100 {
			break
		}
	}
	return append(found, others...)
}

// keyArgument writes the name of a key as a word of a command.
func keyArgument(name string) string {
	if name != "" && !strings.ContainsAny(name, " \t\r\n\"';") {
		return name
	}
	return quotedArgument(name)
}

// complete lists what can come next. keys are asked for only where one is due.
func (docs *commandDocs) complete(text string, keys func(prefix string) []string) (completionPlace, []commandHint) {
	at := docs.place(text)
	switch {
	case at.head != "":
		return at, docs.commands(docs.below[at.head], at.head+" ", at.prefix)
	case at.doc == nil && len(at.before) == 0 && strings.TrimSpace(text[:at.from]) == "":
		return at, docs.commands(docs.first, "", at.prefix)
	case at.wantsKey():
		return at, keyCompletions(at.prefix, keys(at.prefix))
	}
	return at, at.tokens()
}

// consoleText is a reply as redis-cli would write it (formatRedisConsoleValue).
func consoleText(value any, command string) string {
	if nodes := docList(value); len(nodes) > 0 { // INFO of a cluster has one for each node
		var texts []string
		for _, node := range nodes {
			pair := docList(node)
			if len(pair) != 2 {
				break
			}
			address, ok := pair[0].(string)
			info, isInfo := pair[1].(string)
			if !ok || !isInfo || !strings.HasPrefix(info, "# ") {
				break
			}
			texts = append(texts, address+"\n"+info)
		}
		if len(texts) == len(nodes) {
			return strings.Join(texts, "\n")
		}
	}
	return strings.Join(consoleLines(value, command, false), "\n")
}

func consoleScalar(value any, nested bool) string {
	switch v := value.(type) {
	case nil:
		return "(nil)"
	case bool:
		return fmt.Sprintf("(%v)", v)
	case json.Number:
		if f, err := v.Float64(); err == nil && f != math.Trunc(f) {
			return "(double) " + v.String()
		}
		return "(integer) " + v.String()
	case string:
		text := visibleText(v)
		if detail := parseJSONDetail(v); detail != nil {
			text = detail.formatted
		}
		if nested || text == "" {
			return quoteDoc(text)
		}
		return text
	}
	return fmt.Sprint(value)
}

// visibleText leaves out the marks that would only confuse a terminal.
func visibleText(text string) string {
	return strings.Map(func(r rune) rune {
		if isControl(r) {
			return -1
		}
		return r
	}, text)
}

var scoredCommands = []string{"ZRANGE", "ZREVRANGE", "ZRANGEBYSCORE", "ZREVRANGEBYSCORE", "ZRANDMEMBER", "ZDIFF", "ZINTER", "ZUNION"}

// consolePairs are the replies that go together two by two, such as a field and its value.
func consolePairs(items []any, command string) (pairs [][2]any, ok bool) {
	entries := true
	for _, item := range items {
		entry, isMap := item.(*docMap)
		if entries = isMap && len(entry.names) == 2; !entries {
			break
		}
		key, hasKey := entry.values["key"]
		value, hasValue := entry.values["value"]
		if entries = hasKey && hasValue; !entries {
			break
		}
		pairs = append(pairs, [2]any{key, value})
	}
	if entries {
		return pairs, true
	}
	pairs = nil
	words := strings.Fields(strings.ToUpper(command))
	if len(words) == 0 || words[0] != "HGETALL" && !(slices.Contains(scoredCommands, words[0]) && slices.Contains(words, "WITHSCORES")) {
		return nil, false
	}
	for _, item := range items {
		pair := docList(item)
		if len(pair) != 2 {
			pairs = nil
			break
		}
		pairs = append(pairs, [2]any{pair[0], pair[1]})
	}
	if pairs != nil {
		return pairs, true
	}
	if len(items)%2 != 0 {
		return nil, false
	}
	for i := 0; i < len(items); i += 2 {
		pairs = append(pairs, [2]any{items[i], items[i+1]})
	}
	return pairs, true
}

func consoleLines(value any, command string, nested bool) (lines []string) {
	under := func(prefix string, more []string) {
		for i, line := range more {
			if i > 0 {
				line = strings.Repeat(" ", len([]rune(prefix))) + line
			} else {
				line = prefix + line
			}
			lines = append(lines, line)
		}
	}
	switch v := value.(type) {
	case []any:
		if len(v) == 0 {
			return []string{"(empty array)"}
		}
		if pairs, ok := consolePairs(v, command); ok {
			for i, pair := range pairs {
				key := consoleScalar(pair[0], true)
				if isContainer(pair[0]) {
					key = strings.Join(strings.Fields(docJSON(pair[0])), " ")
				}
				under(fmt.Sprintf("%d) %s => ", i+1, key), consoleLines(pair[1], "", true))
			}
			return lines
		}
		for i, item := range v {
			under(fmt.Sprintf("%d) ", i+1), consoleLines(item, "", true))
		}
		return lines
	case *docMap:
		return strings.Split(docJSON(v), "\n")
	}
	return strings.Split(consoleScalar(value, nested), "\n")
}
