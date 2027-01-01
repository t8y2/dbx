package main

import (
	"strings"

	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
)

// The names two columns of a result share are underlined as they are typed
// (duplicateResultColumns.ts): the check the web client makes without asking the server.

const (
	diagnosticsOff = "disabled" // of prefs.Diagnostics, whose other values are "auto" and "enabled"

	duplicateColumn = "Duplicate result column “%s”. Use AS to give it a unique alias."
)

var (
	projectionEnds   = wordSet("from into where group having window qualify order limit offset fetch union except intersect minus for")
	implicitKeywords = wordSet("all and as asc between case collate desc distinct else end false from in is like limit not null offset or order then true when where xor")
)

// dottedName reports names with dots between them, as in schema.table.column.
func dottedName(tokens []aliasToken) bool {
	if len(tokens)%2 == 0 {
		return false
	}
	for i, t := range tokens {
		if i%2 == 1 && t.text != "." || i%2 == 0 && !identifier(t) {
			return false
		}
	}
	return true
}

// labelOf is the token that names the column an item of a SELECT list gives, where that
// can be told from the text alone.
func labelOf(item []aliasToken) (aliasToken, bool) {
	if len(item) == 0 {
		return aliasToken{}, false
	}
	last, previous := item[len(item)-1], aliasToken{kind: aliasSymbol}
	if len(item) > 1 {
		previous = item[len(item)-2]
	}
	if previous.word == "as" && last.kind == aliasValue && strings.HasPrefix(last.text, "'") {
		last.kind = aliasQuoted
		return last, true
	}
	if !identifier(last) {
		return aliasToken{}, false
	}
	if previous.word == "as" && len(item) > 2 {
		return last, true
	}
	if last.kind == aliasWord && implicitKeywords[last.word] {
		return aliasToken{}, false
	}
	if dottedName(item) {
		return last, true
	}
	if len(item) < 2 || previous.end >= last.start {
		return aliasToken{}, false
	}
	named := previous.text == ")" || previous.word == "end" || dottedName(item[:len(item)-1]) || len(item) == 2 && previous.kind == aliasValue
	return last, named
}

// duplicateLabel is a column name a SELECT list has already used.
type duplicateLabel struct {
	span textedit.Span // in the statement
	name string
}

func duplicateLabels(databaseType, statement string) []duplicateLabel {
	if !strings.Contains(statement, ",") || len(statement) > maxRenameBytes {
		return nil
	}
	d := renameDialectFor(databaseType)
	all, closed := d.tokens(statement)
	if !closed {
		return nil
	}
	var tokens []aliasToken // outside of parentheses
	for _, t := range all {
		if t.depth == 0 && t.kind != aliasComment {
			tokens = append(tokens, t)
		}
	}
	if len(tokens) == 0 || tokens[0].word != "select" && tokens[0].word != "with" {
		return nil
	}
	s := statementTokens{t: tokens, dialect: d}
	start := 0
	for start < len(tokens) && tokens[start].word != "select" {
		start++
	}
	start++
	if word := s.at(start).word; word == "distinct" || word == "all" {
		start++
	}
	if d.id == "sqlserver" && s.at(start).word == "top" {
		after := start
		if s.at(start+1).kind == aliasValue {
			after += 2
		} else if s.at(start+1).text == "(" && s.at(start+2).text == ")" {
			after += 3
		}
		if after > start {
			start = after
			if s.at(start).word == "percent" {
				start++
			}
			if s.at(start).word == "with" && s.at(start+1).word == "ties" {
				start += 2
			}
		}
	}
	var duplicates []duplicateLabel
	seen := map[string]bool{}
	for i := start; i <= len(tokens); i++ {
		t := s.at(i)
		end := i == len(tokens) || t.text == ";" || t.kind == aliasWord && projectionEnds[t.word]
		if !end && t.text != "," {
			continue
		}
		if label, ok := labelOf(tokens[min(start, i):i]); ok {
			// The names are compared as the server gives them, which for a database that
			// ignores case in aliases is still as they are written.
			name := label.text
			if label.kind == aliasQuoted {
				name = d.key(label)
			}
			switch {
			case label.kind != aliasQuoted && d.id == "postgres":
				name = strings.ToLower(name)
			case label.kind != aliasQuoted && (d.id == "oracle" || d.id == "snowflake"):
				name = strings.ToUpper(name)
			case label.kind == aliasQuoted && len(label.text) >= 2:
				name = label.text[1 : len(label.text)-1]
			}
			if seen[name] {
				duplicates = append(duplicates, duplicateLabel{textedit.Span{Start: label.start, End: label.end}, name})
			}
			seen[name] = true
		}
		if end {
			break
		}
		start = i + 1
	}
	return duplicates
}

// labelCheck keeps what was found in each statement, so that a key typed in a long script
// reads no more than the statement it is in.
type labelCheck struct {
	database string
	found    map[string][]duplicateLabel
}

// problems are the duplicate names of the statements of a script.
func (c *labelCheck) problems(databaseType, sql string, statements []statement) []shellProblem {
	if c.database != databaseType {
		c.database, c.found = databaseType, nil
	}
	found := make(map[string][]duplicateLabel, len(c.found))
	var problems []shellProblem
	for _, at := range statements {
		text := sql[at.Start:at.End]
		duplicates, known := c.found[text]
		if !known {
			duplicates = duplicateLabels(databaseType, text)
		}
		found[text] = duplicates
		for _, d := range duplicates {
			problems = append(problems, shellProblem{
				span: textedit.Span{Start: at.Start + d.span.Start, End: at.Start + d.span.End}, message: trf(duplicateColumn, d.name),
			})
		}
	}
	c.found = found
	return problems
}

// diagnosticsIcon is Lucide's spell-check-2.
var diagnosticsIcon = gfx.Icon{
	ViewBox: 24,
	Stroke:  2,
	Cap:     gfx.CapRound,
	Join:    gfx.JoinRound,
	Commands: []gfx.PathCommand{
		gfx.MoveTo(6, 16),
		gfx.LineTo(12, 4),
		gfx.LineTo(18, 16),
		gfx.MoveTo(8, 12),
		gfx.LineTo(16, 12),
		gfx.MoveTo(4, 21),
		gfx.CubicTo(5.1, 21, 5.2, 20, 6.3, 20),
		gfx.CubicTo(7.4, 20, 7.5, 21, 8.6, 21),
		gfx.CubicTo(9.7, 21, 9.8, 20, 10.9, 20),
		gfx.CubicTo(12.0, 20, 12.1, 21, 13.2, 21),
		gfx.CubicTo(14.3, 21, 14.4, 20, 15.5, 20),
		gfx.CubicTo(16.6, 20, 16.7, 21, 17.8, 21),
		gfx.CubicTo(18.9, 21, 19.0, 20, 20.1, 20),
	},
}

// insertHintsIcon is Lucide's between-vertical-start.
var insertHintsIcon = gfx.Icon{
	ViewBox: 24,
	Stroke:  2,
	Cap:     gfx.CapRound,
	Join:    gfx.JoinRound,
	Commands: []gfx.PathCommand{
		gfx.MoveTo(4, 8),
		gfx.LineTo(9, 8),
		gfx.CubicTo(9.5523, 8, 10, 8.4477, 10, 9),
		gfx.LineTo(10, 20),
		gfx.CubicTo(10, 20.5523, 9.5523, 21, 9, 21),
		gfx.LineTo(4, 21),
		gfx.CubicTo(3.4477, 21, 3, 20.5523, 3, 20),
		gfx.LineTo(3, 9),
		gfx.CubicTo(3, 8.4477, 3.4477, 8, 4, 8),
		gfx.ClosePath(),
		gfx.MoveTo(15, 2),
		gfx.LineTo(12, 5),
		gfx.LineTo(9, 2),
		gfx.MoveTo(15, 8),
		gfx.LineTo(20, 8),
		gfx.CubicTo(20.5523, 8, 21, 8.4477, 21, 9),
		gfx.LineTo(21, 20),
		gfx.CubicTo(21, 20.5523, 20.5523, 21, 20, 21),
		gfx.LineTo(15, 21),
		gfx.CubicTo(14.4477, 21, 14, 20.5523, 14, 20),
		gfx.LineTo(14, 9),
		gfx.CubicTo(14, 8.4477, 14.4477, 8, 15, 8),
		gfx.ClosePath(),
	},
}

// intentionIcon is Lucide's lightbulb.
var intentionIcon = gfx.Icon{
	ViewBox: 24,
	Stroke:  2,
	Cap:     gfx.CapRound,
	Join:    gfx.JoinRound,
	Commands: []gfx.PathCommand{
		gfx.MoveTo(15, 14),
		gfx.CubicTo(15.2, 13, 15.7, 12.3, 16.5, 11.5),
		gfx.CubicTo(17.5, 10.6, 18, 9.3, 18, 8),
		gfx.CubicTo(18, 4.6863, 15.3137, 2, 12, 2),
		gfx.CubicTo(8.6863, 2, 6, 4.6863, 6, 8),
		gfx.CubicTo(6, 9, 6.2, 10.2, 7.5, 11.5),
		gfx.CubicTo(8.2, 12.2, 8.8, 13, 9, 14),
		gfx.MoveTo(9, 18),
		gfx.LineTo(15, 18),
		gfx.MoveTo(10, 22),
		gfx.LineTo(14, 22),
	},
}
