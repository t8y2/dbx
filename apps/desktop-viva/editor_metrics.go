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

// metricFunctionData has the functions of MetricsQL, which are those of PromQL and more: name,
// parameters and kind, as the documentation of VictoriaMetrics lists them.
//
//go:embed metricsql.json
var metricFunctionData []byte

// metricLanguage is PromQL as VictoriaMetrics speaks it.
type metricLanguage struct{}

type metricFunction struct{ name, parameters, kind string }

var loadMetricFunctions = sync.OnceValue(func() []metricFunction {
	var rows [][3]string
	if err := json.Unmarshal(metricFunctionData, &rows); err != nil {
		panic("metricsql.json: " + err.Error())
	}
	functions := make([]metricFunction, len(rows))
	for i, row := range rows {
		functions[i] = metricFunction{row[0], row[1], row[2]}
	}
	return functions
})

// The words that are no functions. Those of metricMatching are followed by labels.
var (
	metricGrouping = []string{"by", "without"}
	metricMatching = []string{"by", "without", "on", "ignoring", "group_left", "group_right"}
	metricSets     = []string{"and", "or", "unless", "default", "if", "ifnot"}
	metricWords    = slices.Concat(metricMatching, metricSets, []string{"offset", "bool", "keep_metric_names", "limit", "with"})
	metricWindows  = []string{"1m", "5m", "10m", "15m", "30m", "1h", "3h", "6h", "12h", "1d", "7d", "30d"}
)

func (metricLanguage) dialect() dialect {
	d := dialect{language: metricLanguage{}, HashComments: true, words: make(map[string]wordClass), builtins: make(map[string]bool)}
	for _, function := range loadMetricFunctions() {
		d.words[function.name], d.builtins[function.name] = keywordWord, true
	}
	for _, word := range metricWords {
		d.words[word] = keywordWord
	}
	return d
}

func isMetricWord(r rune) bool { return r == ':' || isWordStart(r) }

func (metricLanguage) tokenize(text string) []token {
	tokens := make([]token, 0, len(text)/4)
	for at := 0; at < len(text); {
		start, kind := at, symbolToken
		r, size := utf8.DecodeRuneInString(text[at:])
		at += size
		switch {
		case unicode.IsSpace(r):
			continue
		case r == '#':
			kind, at = commentToken, lineEnd(text, at)
		case r == '"' || r == '\'' || r == '`':
			kind = stringToken
			at, _ = metricStringEnd(text, start)
		case unicode.IsDigit(r): // also a duration, as 1h30m
			kind = numberToken
			for at < len(text) && (isDigit(text[at]) || isWordStart(rune(text[at])) || text[at] == '.' || (text[at] == '-' || text[at] == '+') && strings.IndexByte("eE", text[at-1]) >= 0) {
				at++
			}
		case isWordStart(r) || r == ':' && at < len(text) && isWordStart(rune(text[at])) && !insideWindow(text, tokens):
			kind = wordToken
			for at < len(text) {
				if r, size = utf8.DecodeRuneInString(text[at:]); !isMetricWord(r) && !unicode.IsDigit(r) {
					break
				}
				at += size
			}
		case strings.ContainsRune("=!<>", r):
			for at < len(text) && strings.IndexByte("=~", text[at]) >= 0 {
				at++
			}
		}
		tokens = append(tokens, token{kind, start, at})
	}
	return tokens
}

// insideWindow reports whether the tokens end in a [, where a colon comes before the step of a
// subquery and begins no name.
func insideWindow(text string, tokens []token) bool {
	for _, t := range slices.Backward(tokens) {
		switch text[t.Start] {
		case '[':
			return true
		case ']', '(', ')', '{', '}':
			return false
		}
	}
	return false
}

func metricStringEnd(text string, at int) (int, bool) {
	quote := text[at]
	for at++; at < len(text); at++ {
		switch {
		case text[at] == '\\' && quote != '`':
			at++
		case text[at] == quote:
			return at + 1, true
		}
	}
	return len(text), false
}

// metricPosition is what a query expects where the caret is.
type metricPosition uint8

const (
	metricValue    metricPosition = iota // a metric or a function
	metricOperator                       // what follows a value
	metricGroup                          // what follows an aggregate that has no parenthesis yet
	metricOperand                        // what follows an operator
	metricLabel
	metricWindow
)

func (m metricLanguage) place(text string, caret int) *languagePlace {
	place := &languagePlace{}
	place.typed.Start, place.typed.End = caret, caret
	tokens := m.tokenize(text[:caret])
	part := func(i int) string { // from the end
		if i = len(tokens) - i; i < 0 {
			return ""
		}
		return text[tokens[i].Start:tokens[i].End]
	}
	if count := len(tokens); count > 0 {
		last := tokens[count-1]
		_, closed := metricStringEnd(text, last.Start)
		switch {
		case last.kind == commentToken && last.End == caret,
			last.kind == stringToken && (!closed || !metricStringClosed(text[:caret], last.Start)):
			return nil
		case last.End == caret && (last.kind == wordToken || last.kind == numberToken):
			place.typed.Start, place.word = last.Start, text[last.Start:caret]
			for place.typed.End < len(text) && (isMetricWord(rune(text[place.typed.End])) || isDigit(text[place.typed.End])) {
				place.typed.End++
			}
			tokens = tokens[:count-1]
			if last.kind == numberToken && part(1) != "[" && part(1) != ":" && !strings.EqualFold(part(1), "offset") {
				return nil
			}
		}
	}
	metrics, position := m.locate(text, tokens)
	if position < 0 {
		return nil
	}
	place.opens = place.word != "" || position == int(metricLabel) || position == int(metricWindow)
	called := strings.HasPrefix(strings.TrimLeftFunc(text[place.typed.End:], unicode.IsSpace), "(")
	place.items = func(s *languageSuggester) { m.complete(s, metricPosition(position), metrics, called) }
	return place
}

func metricStringClosed(text string, at int) bool {
	_, closed := metricStringEnd(text, at)
	return closed
}

// locate tells what the tokens before the word ask for, or -1 for nothing that is known, and
// the metrics whose labels can be meant.
func (m metricLanguage) locate(text string, tokens []token) (metrics []string, position int) {
	word := func(i int) string {
		if i < 0 || i >= len(tokens) {
			return ""
		}
		return text[tokens[i].Start:tokens[i].End]
	}
	functions := loadMetricFunctions()
	function := func(name string) (string, bool) {
		i, found := slices.BinarySearchFunc(functions, strings.ToLower(name), func(f metricFunction, name string) int { return strings.Compare(f.name, name) })
		if !found {
			return "", false
		}
		return functions[i].kind, true
	}
	keyword := func(name string) bool { return slices.Contains(metricWords, strings.ToLower(name)) }
	var open []int
	for i, t := range tokens {
		switch word(i) {
		case "(", "[", "{":
			open = append(open, i)
			continue
		case ")", "]", "}":
			open = open[:max(len(open)-1, 0)]
			continue
		}
		if _, known := function(word(i)); t.kind == wordToken && !keyword(word(i)) && !(known && word(i+1) == "(") &&
			(len(open) == 0 || word(open[len(open)-1]) != "{" && !slices.Contains(metricMatching, strings.ToLower(word(open[len(open)-1]-1)))) {
			metrics = append(metrics, word(i))
		}
	}
	last := len(tokens) - 1
	tail := strings.ToLower(word(last))
	if len(open) > 0 {
		at := open[len(open)-1]
		switch before := word(at - 1); {
		case word(at) == "{":
			if tail != "{" && tail != "," && tail != "or" {
				return nil, -1
			}
			if at > 0 && tokens[at-1].kind == wordToken && !keyword(before) {
				return []string{before}, int(metricLabel)
			}
			for i := at + 1; i+2 <= last; i++ {
				if name := word(i + 2); word(i) == "__name__" && word(i+1) == "=" && tokens[i+2].kind == stringToken {
					return []string{strings.Trim(name, "\"'`")}, int(metricLabel)
				}
			}
			return nil, int(metricLabel)
		case word(at) == "[":
			if tail != "[" && tail != ":" {
				return nil, -1
			}
			return nil, int(metricWindow)
		case slices.Contains(metricMatching, strings.ToLower(before)):
			if tail != "(" && tail != "," {
				return nil, -1
			}
			return metrics, int(metricLabel)
		}
	}
	if last < 0 {
		return metrics, int(metricValue)
	}
	kind, known := function(tail)
	switch {
	case tail == "offset":
		return nil, int(metricWindow)
	case tokens[last].kind == wordToken && known && kind == "aggregate":
		return metrics, int(metricGroup)
	case tokens[last].kind == wordToken && !keyword(tail), tokens[last].kind == numberToken, tokens[last].kind == stringToken,
		tail == ")", tail == "}", tail == "]", tail == "keep_metric_names":
		return metrics, int(metricOperator)
	case tail == "(", tail == ",":
		return metrics, int(metricValue)
	}
	return metrics, int(metricOperand)
}

func (m metricLanguage) complete(s *languageSuggester, position metricPosition, metrics []string, called bool) {
	words := func(boost float64, lists ...[]string) {
		for _, word := range slices.Concat(lists...) {
			apply := word + " "
			if slices.Contains(metricMatching, word) && !called {
				apply = word + " (${label}) "
			}
			s.add(completion{kind: keywordCompletion, label: word, detail: "PromQL", apply: apply}, boost)
		}
	}
	switch position {
	case metricWindow:
		for i, window := range metricWindows {
			s.add(completion{kind: keywordCompletion, label: window, detail: "PromQL", apply: window}, float64(-i))
		}
		return
	case metricLabel:
		m.labels(s, metrics)
		return
	case metricGroup:
		words(40, metricGrouping)
		return
	case metricOperator:
		words(40, metricSets, []string{"offset", "keep_metric_names"}, metricGrouping)
		return
	case metricOperand:
		words(40, []string{"bool"}, metricMatching[2:])
	}
	for _, object := range s.index.objects {
		s.add(completion{kind: tableCompletion, label: object.Name, detail: object.Comment, apply: metricSelector(object.Name)}, 100)
	}
	s.snippets()
	for _, function := range loadMetricFunctions() {
		apply := function.name
		if !called {
			apply += "(" + metricTemplate(function.parameters) + ")"
		}
		s.add(completion{kind: functionCompletion, label: function.name, detail: function.kind + " - " + function.name + "(" + function.parameters + ")", apply: apply}, 60)
	}
}

// labels are those of the metrics, or only the name where no metric is known.
func (metricLanguage) labels(s *languageSuggester, metrics []string) {
	for _, name := range metrics {
		object := s.index.table("", name, "")
		if object == nil {
			continue
		}
		for _, column := range s.workspace.metadata.tableColumns(s.workspace, s.at, object).Columns {
			if !column.Nullable { // what every sample has, which is no label
				continue
			}
			s.add(completion{kind: columnCompletion, label: column.Name, detail: name, apply: column.Name}, 100)
		}
	}
	s.add(completion{kind: columnCompletion, label: "__name__", detail: "PromQL", apply: "__name__"}, 0)
}

// metricSelector names a metric in a query. Names that are no word are a filter.
func metricSelector(name string) string {
	for i, r := range name {
		if !isMetricWord(r) && (i == 0 || !unicode.IsDigit(r)) || r > unicode.MaxASCII {
			quoted, _ := json.Marshal(name)
			return "{__name__=" + string(quoted) + "}"
		}
	}
	return name
}

// metricTemplate is the parameters with the places to fill in, as far as all calls have them.
func metricTemplate(parameters string) string {
	parameters, _, _ = strings.Cut(parameters, ", ...")
	if parameters == "" {
		return ""
	}
	var parts []string
	for parameter := range strings.SplitSeq(parameters, ", ") {
		switch text := strings.Trim(parameter, `"`); {
		case text != parameter:
			parts = append(parts, `"${`+text+`}"`)
		case strings.HasSuffix(parameter, "[d]"):
			parts = append(parts, "${metric}[${5m}]")
		default:
			parts = append(parts, "${"+parameter+"}")
		}
	}
	return strings.Join(parts, ", ")
}
