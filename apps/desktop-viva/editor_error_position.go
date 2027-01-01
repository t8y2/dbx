package main

import (
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	textedit "github.com/vivaui/viva/text"
)

// Where servers say in their messages that an error is, for those whose errors come
// without a place: sqlDiagnostics.ts of the web client.
var (
	lineAndColumn = regexp.MustCompile(`(?i)\bline\s+(\d+)\s*[,:\s]\s*column\s+(\d+)\b`)
	lineThenCol   = regexp.MustCompile(`(?is)\bline\s+(\d+)\b.{0,80}?\bcol(?:umn)?\s+(\d+)\b`)
	// PostgreSQL shows the line with a caret under the place.
	quotedLine = regexp.MustCompile(`(?i)^LINE\s+(\d+):`)
	// MySQL often names the line alone.
	lineAlone = regexp.MustCompile(`(?i)\bline\s+(\d+)\b`)
	// The agent of Oracle counts bytes from zero, and PostgreSQL's Position field
	// characters from one.
	oracleAt      = regexp.MustCompile(`(?i)\berror\s+occur(?:red)?\s+at\s+position\s*:\s*(\d+)\b`)
	positionField = regexp.MustCompile(`(?im)(?:^|[\r\n])\s*(?:position|位置)\s*:\s*(\d+)\b`)
)

// positionInMessage is the byte of a statement that the message of its error points at.
func positionInMessage(statement, message string) (int, bool) {
	line, column, found := lineInMessage(message)
	if found {
		start := 0
		for range line {
			next := strings.IndexByte(statement[start:], '\n')
			if next < 0 {
				return 0, false
			}
			start += next + 1
		}
		rest := strings.TrimSuffix(statement[start:lineEnd(statement, start)], "\r")
		at := start + byteOfRune(rest, column)
		return at, at < len(statement)
	}
	if number := oracleAt.FindStringSubmatch(message); number != nil {
		at, err := strconv.Atoi(number[1])
		return at, err == nil && at < len(statement) && utf8.RuneStart(statement[at])
	}
	if number := positionField.FindStringSubmatch(message); number != nil {
		character, err := strconv.Atoi(number[1])
		at := byteOfRune(statement, character-1)
		return at, err == nil && character > 0 && at < len(statement)
	}
	return 0, false
}

// lineInMessage is the line and the column a message names, both counted from zero.
func lineInMessage(message string) (line, column int, found bool) {
	number := func(text string) int {
		value, err := strconv.Atoi(text)
		if err != nil {
			return -1
		}
		return value - 1
	}
	for _, pattern := range []*regexp.Regexp{lineAndColumn, lineThenCol} {
		if at := pattern.FindStringSubmatch(message); at != nil && number(at[1]) >= 0 && number(at[2]) >= 0 {
			return number(at[1]), number(at[2]), true
		}
	}
	lines := strings.Split(message, "\n")
	for i, text := range lines {
		at := quotedLine.FindStringSubmatch(text)
		if at == nil {
			continue
		}
		for _, below := range lines[i+1:] {
			if caret := strings.IndexByte(below, '^'); caret >= 0 && number(at[1]) >= 0 {
				return number(at[1]), caret, true
			}
		}
	}
	if at := lineAlone.FindStringSubmatch(message); at != nil && number(at[1]) >= 0 {
		return number(at[1]), 0, true
	}
	return 0, 0, false
}

// byteOfRune is the byte the rune at a place of text begins with, or its length.
func byteOfRune(text string, place int) int {
	for at := range text {
		if place <= 0 {
			return at
		}
		place--
	}
	return len(text)
}

// placeFailures finds in their messages where the errors are that came without a place,
// and counts it from the start of sql, as the places of the server are.
func placeFailures(sql string, runs []statementRun) {
	results := make([]*statementResult, len(runs))
	for i := range runs {
		results[i] = &statementResult{statementRun: runs[i]}
	}
	for i, start := range statementStarts(sql, 0, results) {
		run := &runs[i]
		if _, placed := run.failure.(*locatedError); run.failure == nil || placed || start < 0 {
			continue
		}
		if at, ok := positionInMessage(run.SQL, run.Error); ok {
			run.failure = &locatedError{message: run.Error, character: utf8.RuneCountInString(sql[:start+at])}
		}
	}
}

// errorPlace is the byte of the script where the error of a result is, and its line and
// column counted from one and from the start of the statement, as the web client shows
// them. The index is -1 for a run that failed as a whole. There is no place when the
// server gave none or the script was changed since.
func (p *resultPane) errorPlace(index int) (at, line, column int, ok bool) {
	e := &p.tab.editor
	o := &e.outcome
	if e.document == nil || o.result != failed || e.text() != o.script {
		return 0, 0, 0, false
	}
	at = o.at
	if index >= 0 {
		located, placed := p.results[index].failure.(*locatedError)
		if !placed || o.sql != p.script || o.filled > 0 || o.sql == "" {
			return 0, 0, 0, false
		}
		at = o.start + min(textedit.ByteOffsetOf(o.sql, located.character), len(o.sql)-1)
	}
	if at < 0 {
		return 0, 0, 0, false
	}
	start := o.start
	for _, s := range e.script.statements {
		if e.script.text == o.script && s.Start >= start && s.Start <= at {
			start = s.Start
		}
	}
	before := o.script[start:at]
	return at, strings.Count(before, "\n") + 1, utf8.RuneCountInString(before[strings.LastIndexByte(before, '\n')+1:]) + 1, true
}

// goToError puts the caret at the place of an error.
func (e *sqlEditor) goToError(at int) {
	e.selectBytes(at, at)
	e.view.Code.Reveal(at)
	e.focus = true
}

// statementSpan is where the statement of a result is in the editor, when it is there:
// the one of its place in the script that ran, or the only one with its text.
func (p *resultPane) statementSpan(index int) (textedit.Span, bool) {
	e := &p.tab.editor
	text, sql := e.text(), p.results[index].SQL
	start := -1
	if o := &e.outcome; o.sql == p.script && o.script == text {
		start = statementStarts(text, o.start, p.results)[index]
	}
	if start < 0 && strings.Count(text, sql) == 1 {
		start = strings.Index(text, sql)
	}
	return textedit.Span{Start: start, End: start + len(sql)}, start >= 0 && sql != ""
}

// previewStatement shows the statement of a result in the editor, and with focus selects
// it there to be worked on.
func (p *resultPane) previewStatement(index int, focus bool) {
	span, ok := p.statementSpan(index)
	if !ok {
		return
	}
	e := &p.tab.editor
	e.selectBytes(span.Start, span.Start)
	if focus {
		e.selectBytes(span.Start, span.End)
		e.focus = true
	}
	e.view.Code.Reveal(span.Start)
}
