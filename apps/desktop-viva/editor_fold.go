package main

import (
	"regexp"
	"slices"
	"sort"
	"strings"

	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
)

// foldPart, foldedPart and foldEndPart are the first of the parts of the editor that fold a
// line, unfold it and fold from its end.
const (
	foldPart    = 1 << 20
	foldedPart  = 2 << 20
	foldEndPart = 3 << 20
)

var (
	regionMark = regexp.MustCompile(`(?i)^--[ \t]*(end)?region(?:[ \t]|$)`)
	dollarTag  = regexp.MustCompile(`^\$(?:[\pL_][\pL\pN_]*)?\$`)
)

// folding finds what of a script can be folded away (codemirrorSqlBlockFolding.ts): queries,
// the branches of a UNION, what is in parentheses or between BEGIN and END, transactions and
// regions.
type folding struct {
	h      *highlighter
	ranges map[int]components.CodeEditorFoldRange
}

func (h *highlighter) lineOf(at int) int {
	return sort.Search(len(h.lines), func(i int) bool { return h.lines[i] > at }) - 1
}

// add takes the lines after that of from away up to that of to, which stays when it closes
// what is folded. The first range of a line counts, unless another replaces it.
func (f *folding) add(from, to int, closes, replaces bool) {
	header, last := f.h.lineOf(from), f.h.lineOf(to)
	folded := components.CodeEditorFoldRange{Header: header, LastLine: last, EndLine: last}
	if closes {
		folded.LastLine--
	}
	if _, taken := f.ranges[header]; folded.LastLine > header && (replaces || !taken) {
		f.ranges[header] = folded
	}
}

// foldScope is a statement or what is in parentheses, with where its queries begin.
type foldScope struct {
	open    int // where the parenthesis is
	queries []int
	marks   []int // where the SELECTs are, and the UNIONs as negative numbers
	union   bool
}

// folds are the ranges of the text that the highlighter has read, in order.
func (h *highlighter) folds() []components.CodeEditorFoldRange {
	f := folding{h, map[int]components.CodeEditorFoldRange{}}
	f.blocks()
	f.queries()
	f.regions()
	ranges := make([]components.CodeEditorFoldRange, 0, len(f.ranges))
	for _, folded := range f.ranges {
		ranges = append(ranges, folded)
	}
	slices.SortFunc(ranges, func(a, b components.CodeEditorFoldRange) int { return a.Header - b.Header })
	return ranges
}

// word is a token as one of keywords, or "" when it is none.
func (f *folding) word(i int) string {
	if i < 0 || i >= len(f.h.tokens) || f.h.tokens[i].kind != wordToken || f.h.inks[i] == identifierInk {
		return ""
	}
	return keyword(f.h.text[f.h.tokens[i].Start:f.h.tokens[i].End])
}

func (f *folding) symbol(i int) byte {
	if i < len(f.h.tokens) && f.h.tokens[i].kind == symbolToken {
		return f.h.text[f.h.tokens[i].Start]
	}
	return 0
}

// blocks folds from BEGIN and CASE to their END, and from the BEGIN of a transaction to what
// ends it.
func (f *folding) blocks() {
	var open []int
	transaction := -1
	tokens := f.h.tokens
	for i := range tokens {
		switch word := f.word(i); word {
		case "BEGIN", "START":
			next := f.word(i + 1)
			if next == "TRANSACTION" || next == "TRAN" || next == "WORK" || next == "ISOLATION" || next == "DISTRIBUTED" || word == "BEGIN" && f.symbol(i+1) == ';' {
				transaction = tokens[i].Start
			} else if word == "BEGIN" {
				open = append(open, tokens[i].Start)
			}
		case "CASE":
			if f.word(i-1) != "END" {
				open = append(open, tokens[i].Start)
			}
		case "END":
			next := f.word(i + 1)
			if (next == "IF" || next == "WHILE" || next == "LOOP") && f.h.lineOf(tokens[i].Start) == f.h.lineOf(tokens[i+1].Start) {
				continue // it ends what is not folded
			}
			if last := len(open) - 1; last >= 0 {
				f.add(open[last], tokens[i].Start, true, true)
				open = open[:last]
			} else if transaction >= 0 {
				f.add(transaction, tokens[i].Start, true, true)
				transaction = -1
			}
		case "COMMIT", "ROLLBACK":
			if next := f.word(i + 1); transaction >= 0 && next != "TO" && next != "PREPARED" {
				f.add(transaction, tokens[i].Start, true, true)
				transaction = -1
			}
		}
	}
}

// queries folds statements that begin with a query, the branches of a UNION and parentheses.
func (f *folding) queries() {
	scopes := []foldScope{{}}
	last := 0 // where the token before is
	end := func(scope *foldScope, at int) {
		if !scope.union {
			if len(scopes) == 1 && len(scope.queries) > 0 {
				f.add(scope.queries[0], at, false, false)
			}
			return
		}
		for i, mark := range scope.marks {
			if mark < 0 {
				continue
			}
			to := at
			if i+1 < len(scope.marks) {
				if to = scope.marks[i+1]; to < 0 {
					to = -to
				}
				f.add(mark, to, true, false)
				continue
			}
			f.add(mark, to, false, false)
		}
	}
	for i, token := range f.h.tokens {
		if token.kind == commentToken {
			continue
		}
		scope := &scopes[len(scopes)-1]
		switch f.symbol(i) {
		case '(':
			scopes = append(scopes, foldScope{open: token.Start})
		case ')':
			if len(scopes) > 1 {
				f.add(scope.open, token.Start, true, false)
				end(scope, last)
				scopes = scopes[:len(scopes)-1]
			}
		case ';':
			scopes = scopes[:1]
			end(&scopes[0], last)
			scopes[0] = foldScope{}
		}
		switch word := f.word(i); word {
		case "SELECT", "INSERT", "UPDATE", "DELETE", "MERGE":
			scope.queries = append(scope.queries, token.Start)
			if word == "SELECT" {
				scope.marks = append(scope.marks, token.Start)
			}
		case "UNION":
			scope.union = true
			scope.marks = append(scope.marks, -token.Start)
		case "DO":
			f.body(i)
		}
		last = token.Start
	}
	scopes = scopes[:1]
	end(&scopes[0], last)
}

// body folds the code between dollar signs that a DO runs.
func (f *folding) body(i int) {
	rest := f.h.text[f.h.tokens[i].End:]
	trimmed := strings.TrimLeft(rest, " \t\r\n")
	tag := dollarTag.FindString(trimmed)
	if tag == "" {
		return
	}
	start := len(f.h.text) - len(trimmed) + len(tag)
	if closing := strings.Index(f.h.text[start:], tag); closing >= 0 {
		f.add(f.h.tokens[i].Start, start+closing, true, true)
	}
}

// regions folds what is between -- region and -- endregion.
func (f *folding) regions() {
	var open []int
	for _, token := range f.h.tokens {
		if token.kind != commentToken {
			continue
		}
		mark := regionMark.FindStringSubmatch(f.h.text[token.Start:token.End])
		switch {
		case mark == nil || strings.TrimSpace(f.h.text[f.h.lines[f.h.lineOf(token.Start)]:token.Start]) != "":
		case mark[1] == "":
			open = append(open, token.Start)
		case len(open) > 0:
			f.add(open[len(open)-1], token.Start, false, true)
			open = open[:len(open)-1]
		}
	}
}

// presentFolds shows what is folded, and unfolds what the caret went into.
func (e *sqlEditor) presentFolds(snapshot *components.CodeEditorSnapshot, sql string) {
	changed := e.folds.Sync(sql, func(string) []components.CodeEditorFoldRange {
		if e.dialect.requests {
			return nil
		}
		return e.highlight.foldsAfter()
	})
	if caret := e.caret(); changed || caret != e.foldCaret {
		e.foldCaret = caret
		e.folds.UnfoldContaining(e.highlight.lineOf(caret))
	}
	parts := e.view.Parts()
	part := func(first int) func(line int) gfx.ID { return func(line int) gfx.ID { return parts.At(first + line) } }
	e.folds.EndID = part(foldEndPart)
	snapshot.FoldedLines, snapshot.FoldMarkers = e.folds.Snapshot(tr("Toggle fold"), tr("Toggle fold"), part(foldPart), part(foldedPart))
}

// pressFold folds or unfolds what a button that was pressed is for.
func (e *sqlEditor) pressFold(event gfx.PointerEvent) bool {
	parts := e.view.Parts()
	for _, folded := range e.folds.Ranges() {
		line := folded.Header
		if event.Target == parts.At(foldPart+line) || event.Target == parts.At(foldedPart+line) || event.Target == parts.At(foldEndPart+line) {
			e.fold(line, !e.folds.IsCollapsed(line))
			return true
		}
	}
	return false
}

// fold folds the lines below one or shows them again. The caret does not stay in what is hidden.
func (e *sqlEditor) fold(line int, folded bool) {
	e.folds.SetCollapsed(line, folded)
	e.leaveFolded()
}

// leaveFolded moves the caret out of what is hidden, to the end of the line that shows.
func (e *sqlEditor) leaveFolded() {
	at := e.highlight.lineOf(e.caret())
	for _, folded := range e.folds.Ranges() {
		if e.folds.IsCollapsed(folded.Header) && at > folded.Header && at <= folded.LastLine {
			end := lineEnd(e.text(), e.highlight.lines[folded.Header])
			e.selectBytes(end, end)
			break
		}
	}
	e.foldCaret = e.caret()
}

// toggleFold folds the innermost lines around the caret, or unfolds those of its line.
func (e *sqlEditor) toggleFold() {
	line := e.highlight.lineOf(e.caret())
	if !e.folds.IsCollapsed(line) {
		header, ok := e.folds.FoldContainingAt(line)
		if !ok {
			return
		}
		line = header
	}
	e.fold(line, !e.folds.IsCollapsed(line))
}

func (e *sqlEditor) foldAll() {
	e.folds.FoldAll()
	e.leaveFolded()
}

func (e *sqlEditor) unfoldAll() { e.folds.UnfoldAll() }

// foldAllHint is the shortcut that folds or unfolds everything, as the web client writes it.
func foldAllHint(bracket string) string {
	if primary == control {
		return "Shift+Alt+" + bracket
	}
	return "Ctrl+Alt+" + bracket
}
