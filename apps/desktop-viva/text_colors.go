package main

import (
	"regexp"
	"sort"
	"strings"

	"github.com/vivaui/viva/components"
)

// colored is a part of a text with a color.
type colored struct {
	start, end int
	ink        codeInk
}

// textColors colors the formats configurations are written in. It reads the whole text
// after each change, because a comment can start many lines above the one that is painted.
type textColors struct {
	format, text string
	parts        []colored
	lines        []int // where each line starts
}

func (c *textColors) update(format, text string) {
	if c.format == format && c.text == text {
		return
	}
	*c = textColors{format: format, text: text, parts: c.parts[:0], lines: append(c.lines[:0], 0)}
	for at := range len(text) {
		if text[at] == '\n' {
			c.lines = append(c.lines, at+1)
		}
	}
	if grammar := textGrammars[format]; grammar.find != nil {
		c.parts = grammar.parts(c.parts, text)
	}
}

// line is the colors of one line for the code editor.
func (c *textColors) line(_ string, index int, line string, runs []components.CodeEditorRun) []components.CodeEditorRun {
	if index >= len(c.lines) {
		return runs
	}
	start := c.lines[index]
	end := start + len(line)
	first := sort.Search(len(c.parts), func(i int) bool { return c.parts[i].end > start })
	for _, part := range c.parts[first:] {
		if part.start >= end {
			break
		}
		runs = append(runs, components.CodeEditorRun{Start: max(part.start, start) - start, End: min(part.end, end) - start, Color: codeColors[part.ink]})
	}
	return runs
}

// textGrammar finds the parts of a text that have a color: each group of the expression is one
// of them.
type textGrammar struct {
	find *regexp.Regexp
	inks []codeInk // of the groups
}

func (g textGrammar) parts(parts []colored, text string) []colored {
	for _, at := range g.find.FindAllStringSubmatchIndex(text, -1) {
		for group, ink := range g.inks {
			if start, end := at[2*group+2], at[2*group+3]; start >= 0 && end > start {
				parts = append(parts, colored{start, end, ink})
			}
		}
	}
	return parts
}

// The names of settings have the color the web client's editor gives them, which is that
// of a name.
var textGrammars = map[string]textGrammar{
	"json":       {regexp.MustCompile(`("(?:[^"\\\n]|\\.)*")\s*:|("(?:[^"\\\n]|\\.)*")|(-?\b\d[\d.eE+-]*)|\b(true|false|null)\b`), []codeInk{identifierInk, stringInk, numberInk, builtinInk}},
	"yaml":       {regexp.MustCompile(`(?m)(\B#[^\n]*)|^(?:[ \t]*(?:- +)*)("(?:[^"\\\n]|\\.)*"|'(?:[^'\n]|'')*'|[^\s#'"\[\]{},&*!|>%@-][^\n:#]*?|-[^\s][^\n:#]*?)\s*:(?:\s|$)|("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')|(?:^|\s)([&*!][^\s,\]}]+)|^(---|\.\.\.)\s*$`), []codeInk{noteInk, identifierInk, stringInk, typeInk, operatorInk}},
	"properties": {regexp.MustCompile(`(?m)^[ \t\f]*([#!][^\n]*)|^[ \t\f]*((?:[^\\\s=:\n]|\\.)+)[ \t\f]*(?:[=:]|[ \t\f]|$)[ \t\f]*((?:[^\\\n]|\\(?:.|\n))*)`), []codeInk{noteInk, identifierInk, stringInk}},
	"toml":       {regexp.MustCompile(`(?m)(#[^\n]*)|^[ \t]*(\[\[?[^\]\n]*\]\]?)|^[ \t]*((?:[\w-]+|"[^"\n]*"|'[^'\n]*')(?:\s*\.\s*(?:[\w-]+|"[^"\n]*"|'[^'\n]*'))*)\s*=|("""(?s:.*?)"""|'''(?s:.*?)'''|"(?:[^"\\\n]|\\.)*"|'[^'\n]*')|\b(true|false)\b|([+-]?\b\d[\w:.+-]*)`), []codeInk{noteInk, typeInk, identifierInk, stringInk, builtinInk, numberInk}},
	"sql":        {regexp.MustCompile(`(?i)(--[^\n]*|/\*(?s:.*?)(?:\*/|$))|('(?:[^']|'')*'|"(?:[^"]|"")*")|\b(select|from|where|insert|into|values|update|set|delete|create|alter|drop|table|view|index|join|left|right|inner|outer|on|and|or|not|in|is|as|order|group|by|having|limit|offset|union|all|distinct|with|grant|revoke|case|when|then|else|end|between|like|exists|primary|key|default|references)\b|\b(null|true|false)\b|\b(\d[\d.]*)\b`), []codeInk{noteInk, stringInk, keywordInk, builtinInk, numberInk}},
	"shell":      {regexp.MustCompile(`(?m)((?:^|[ \t;])#[^\n]*)|("(?:[^"\\]|\\(?s:.))*"|'[^']*')|(\$(?:\{[^}\n]*\}|\w+|[#?@*!$-]))|^[ \t]*(?:export[ \t]+)?(\w+)=|\b(if|then|else|elif|fi|for|while|until|do|done|case|esac|in|function|return|exit|export|local|source|set|unset)\b`), []codeInk{noteInk, stringInk, builtinInk, identifierInk, keywordInk}},
	"dockerfile": {regexp.MustCompile(`(?im)^[ \t]*(#[^\n]*)|^[ \t]*(add|arg|cmd|copy|entrypoint|env|expose|from|healthcheck|label|maintainer|onbuild|run|shell|stopsignal|user|volume|workdir)\b|("(?:[^"\\\n]|\\.)*"|'[^'\n]*')|(\$(?:\{[^}\n]*\}|\w+))`), []codeInk{noteInk, keywordInk, stringInk, builtinInk}},
	"nginx":      {regexp.MustCompile(`(?m)(#[^\n]*)|(?:^|[;{}])[ \t]*([A-Za-z_]\w*)|("(?:[^"\\]|\\.)*"|'[^']*')|(\$\w+)|\b(\d+[kmgsdhKMG]?)\b`), []codeInk{noteInk, keywordInk, stringInk, builtinInk, numberInk}},
	"xml":        markup,
	"html":       markup,
}

var markup = textGrammar{regexp.MustCompile(`(<!--(?s:.*?)(?:-->|$))|(<[!?][^>]*>?)|(</?[A-Za-z][\w:.-]*|/?>)|([A-Za-z_:][\w:.-]*)\s*=\s*("[^"]*"|'[^']*')|(&[#\w]+;)`), []codeInk{noteInk, typeInk, keywordInk, identifierInk, stringInk, builtinInk}}

// lineComment is what starts a comment in a format, or "".
func lineComment(format string) string {
	switch format {
	case "yaml", "properties", "toml", "shell", "dockerfile", "nginx":
		return "#"
	case "sql":
		return "--"
	}
	return ""
}

// blockOpeners are the characters after which the next line is further in.
func blockOpeners(format string) string {
	switch format {
	case "yaml":
		return ":{["
	case "json", "toml":
		return "{["
	case "nginx", "shell":
		return "{"
	}
	return ""
}

// lineAround is the place of the whole lines from one place to another.
func lineAround(text string, from, to int) (start, end int) {
	if to > from && text[to-1] == '\n' {
		to-- // the line after the last one is not meant
	}
	start = strings.LastIndexByte(text[:from], '\n') + 1
	if end = strings.IndexByte(text[to:], '\n'); end < 0 {
		return start, len(text)
	}
	return start, to + end
}

// blockCommented puts lines of markup into a comment, or takes them out of the one they are.
func blockCommented(lines string) string {
	text := strings.TrimSpace(lines)
	at := strings.Index(lines, text)
	before, after := lines[:at], lines[at+len(text):]
	if inner, ok := strings.CutPrefix(text, "<!--"); ok {
		if inner, ok := strings.CutSuffix(inner, "-->"); ok {
			return before + strings.TrimSuffix(strings.TrimPrefix(inner, " "), " ") + after
		}
	}
	return before + "<!-- " + text + " -->" + after
}
