package main

import (
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/window"
)

// maxCursors are as many places as can be selected at once.
const maxCursors = 1000

// cursorGesture is a press that adds a cursor to those there are, or with a drag selects a
// block of columns.
type cursorGesture struct {
	active, ended bool // it ended, but the text service can still tell about it
	block         bool
	kept          []textedit.Range // those there were before, when the press adds one
	from          int              // in bytes, and how far beyond the end of its line
	beyond        int
}

func (e *sqlEditor) severalCursors() bool { return e.doc().SelectionCount() > 1 }

// pressCursor follows a press with Alt, which selects a block, or Alt and Control, which adds
// a cursor. The text service selects as for any press; what it does is put right here and in
// textEvent.
func (e *sqlEditor) pressCursor(event gfx.PointerEvent) bool {
	gesture := &e.gesture
	point := gfx.Point{X: event.X, Y: event.Y}
	switch {
	case event.Kind == gfx.PointerDown:
		*gesture = cursorGesture{}
		adds := event.Modifiers&alt != 0 && event.Modifiers&(control|gfx.ModifierMeta) != 0
		block := event.Button == gfx.PointerButtonPrimary && event.Modifiers == alt
		if !adds && !block || event.Target != e.area {
			return false
		}
		at, beyond, ok := e.view.Code.OffsetWithVirtualAt(point)
		if !ok {
			return false
		}
		*gesture = cursorGesture{active: true, block: block, from: at, beyond: beyond}
		if adds {
			gesture.kept = e.cursors // as they were before the press
		}
	case !gesture.active || gesture.ended:
		return false
	case event.Kind == gfx.PointerUp, event.Kind == gfx.PointerExit && !event.Captured:
		gesture.ended = true
	}
	to, beyond, ok := e.view.Code.OffsetWithVirtualAt(point)
	if !ok {
		return true
	}
	if gesture.block {
		e.selectBlock(to, beyond)
		return true
	}
	doc := e.doc()
	doc.SetSelections(append(slices.Clone(gesture.kept), textedit.Range{Start: doc.RuneIndex(gesture.from), End: doc.RuneIndex(to)}), len(gesture.kept))
	return true
}

// selectBlock selects the columns between where the press began and another place, in each of
// the lines between them that reaches there.
func (e *sqlEditor) selectBlock(to, beyond int) {
	lines, sql := e.highlight.lines, e.text()
	column := func(at, beyond int) int {
		return utf8.RuneCountInString(sql[lines[e.highlight.lineOf(at)]:at]) + beyond
	}
	first, last := e.highlight.lineOf(e.gesture.from), e.highlight.lineOf(to)
	left, right := column(e.gesture.from, e.gesture.beyond), column(to, beyond)
	doc := e.doc()
	var found []textedit.Range
	step := 1
	if last < first {
		step = -1
	}
	for line := first; len(found) < maxCursors; line += step {
		start := doc.RuneIndex(lines[line])
		length := doc.RuneIndex(lineEnd(sql, lines[line])) - start
		if min(left, right) <= length {
			found = append(found, textedit.Range{Start: start + min(left, length), End: start + min(right, length)})
		}
		if line == last {
			break
		}
	}
	if len(found) > 0 {
		doc.SetSelections(found, len(found)-1)
	}
}

// moveCursors moves every cursor as the text service or a key asks. It reports whether there
// are several and the command moves them.
func (e *sqlEditor) moveCursors(command window.TextCommand) bool {
	if !e.severalCursors() {
		return false
	}
	doc := e.doc()
	line := func(movement components.TextareaMovement) func(int) int {
		return func(at int) int { return doc.RuneIndex(e.view.Code.Move(e.text(), doc.ByteOffset(at), movement)) }
	}
	switch command {
	case window.TextMoveLeft, window.TextMoveLeftAndModifySelection:
		doc.MoveSelections(-1, command == window.TextMoveLeftAndModifySelection, func(at int) int { return e.nextTo(at, false) })
	case window.TextMoveRight, window.TextMoveRightAndModifySelection:
		doc.MoveSelections(1, command == window.TextMoveRightAndModifySelection, func(at int) int { return e.nextTo(at, true) })
	case window.TextMoveWordLeft, window.TextMoveWordLeftAndModifySelection:
		doc.MoveSelections(0, command == window.TextMoveWordLeftAndModifySelection, func(at int) int { return wordStartBefore(e.text(), doc.ByteOffset(at), at) })
	case window.TextMoveWordRight, window.TextMoveWordRightAndModifySelection:
		doc.MoveSelections(0, command == window.TextMoveWordRightAndModifySelection, func(at int) int { return wordEndAfter(e.text()[doc.ByteOffset(at):], at) })
	case window.TextMoveLineStart, window.TextMoveLineStartAndModifySelection:
		doc.MoveSelections(0, command == window.TextMoveLineStartAndModifySelection, line(components.TextareaMoveLineStart))
	case window.TextMoveLineEnd, window.TextMoveLineEndAndModifySelection:
		doc.MoveSelections(0, command == window.TextMoveLineEndAndModifySelection, line(components.TextareaMoveLineEnd))
	default:
		return false
	}
	return true
}

// nextTo is the place beside one, a whole character on.
func (e *sqlEditor) nextTo(at int, right bool) int {
	sql, offset := e.text(), e.doc().ByteOffset(at)
	if right {
		if offset < len(sql) {
			_, size := utf8.DecodeRuneInString(sql[offset:])
			return e.doc().RuneIndex(offset + size)
		}
		return at
	}
	return max(at-1, 0)
}

// wordEndAfter is the end of the word that begins rest or comes next in it, counted from at.
func wordEndAfter(rest string, at int) int {
	runes := []rune(rest[:min(len(rest), 4096)])
	i := 0
	for i < len(runes) && unicode.IsSpace(runes[i]) {
		i++
	}
	if i < len(runes) {
		first := inWord(runes[i])
		for i < len(runes) && !unicode.IsSpace(runes[i]) && inWord(runes[i]) == first {
			i++
		}
	}
	return at + i
}

// wordStartBefore is where the word before a place begins, which is offset in bytes and at in
// characters.
func wordStartBefore(sql string, offset, at int) int {
	previous := func() rune {
		r, _ := utf8.DecodeLastRuneInString(sql[:offset])
		return r
	}
	back := func(more func(rune) bool) {
		for offset > 0 && more(previous()) {
			offset -= utf8.RuneLen(previous())
			at--
		}
	}
	back(unicode.IsSpace)
	if offset > 0 {
		first := inWord(previous())
		back(func(r rune) bool { return !unicode.IsSpace(r) && inWord(r) == first })
	}
	return at
}

func inWord(r rune) bool { return isWordStart(r) || unicode.IsDigit(r) }

// wordAround is the word that the caret is in or beside.
func (e *sqlEditor) wordAround(at int) textedit.Span {
	sql := e.text()
	start, end := at, at
	for start > 0 {
		r, size := utf8.DecodeLastRuneInString(sql[:start])
		if !inWord(r) {
			break
		}
		start -= size
	}
	for end < len(sql) {
		r, size := utf8.DecodeRuneInString(sql[end:])
		if !inWord(r) {
			break
		}
		end += size
	}
	return textedit.Span{Start: start, End: end}
}

// addNextOccurrence selects the word at the caret, and then the next place that has the same
// text, from the last one on and around the end.
func (e *sqlEditor) addNextOccurrence() {
	sql, selection := e.text(), e.selection()
	if selection.Start == selection.End {
		if word := e.wordAround(e.caret()); word.Start != word.End && !e.severalCursors() {
			e.selectBytes(word.Start, word.End)
		}
		return
	}
	spans := e.doc().SelectionSpans()
	query := sql[spans[0].Start:spans[0].End]
	for _, span := range spans {
		if sql[span.Start:span.End] != query {
			return
		}
	}
	whole := e.wordAround(selection.Start) == selection
	taken := func(at int) bool {
		return slices.ContainsFunc(spans, func(span textedit.Span) bool { return span.Start == at })
	}
	last := spans[len(spans)-1].End
	for _, from := range []int{last, 0} {
		for at := from; ; {
			next := strings.Index(sql[at:], query)
			if next < 0 {
				break
			}
			at += next
			found := textedit.Span{Start: at, End: at + len(query)}
			if !taken(at) && (!whole || e.wordAround(at) == found) {
				e.doc().AddSelection(textedit.Range{Start: e.doc().RuneIndex(found.Start), End: e.doc().RuneIndex(found.End)})
				e.view.Code.Reveal(found.End)
				return
			}
			at += len(query)
		}
	}
}

// selectOccurrences selects every place that has the text that is selected, or the word at
// the caret.
func (e *sqlEditor) selectOccurrences() {
	sql, selection := e.text(), e.selection()
	if selection.Start == selection.End {
		selection = e.wordAround(e.caret())
	}
	query := sql[selection.Start:selection.End]
	if strings.TrimSpace(query) == "" {
		return
	}
	var found []textedit.Range
	main := 0
	for at := 0; ; {
		next := strings.Index(sql[at:], query)
		if next < 0 {
			break
		}
		if len(found) == maxCursors {
			return
		}
		if at += next; at == selection.Start {
			main = len(found)
		}
		found = append(found, textedit.Range{Start: e.doc().RuneIndex(at), End: e.doc().RuneIndex(at + len(query))})
		at += len(query)
	}
	e.doc().SetSelections(found, main)
}

// selectLineEnds puts a cursor at the end of each line that is selected.
func (e *sqlEditor) selectLineEnds() {
	var found []textedit.Range
	for _, span := range e.doc().SelectionSpans() {
		for line := e.highlight.lineOf(span.Start); line <= e.highlight.lineOf(span.End) && len(found) < maxCursors; line++ {
			end := e.doc().RuneIndex(lineEnd(e.text(), e.highlight.lines[line]))
			found = append(found, textedit.Range{Start: end, End: end})
		}
	}
	e.doc().SetSelections(found, len(found)-1)
}

// selectedText is what is selected, a line for each cursor.
func (e *sqlEditor) selectedText() string {
	sql := e.text()
	var parts []string
	for _, span := range e.doc().SelectionSpans() {
		parts = append(parts, sql[span.Start:span.End])
	}
	return strings.Join(parts, "\n")
}

// pasteLines gives each cursor a line of the text, when there are as many. It reports whether
// it did.
func (e *sqlEditor) pasteLines(pasted string) bool {
	lines := strings.Split(strings.TrimSuffix(strings.ReplaceAll(pasted, "\r\n", "\n"), "\n"), "\n")
	doc := e.doc()
	selections := doc.Selections()
	if len(selections) < 2 || len(lines) != len(selections) {
		return false
	}
	edits := make([]textedit.Replacement, len(lines))
	carets := make([]textedit.Range, len(lines))
	moved := 0
	for i, line := range lines {
		edits[i] = textedit.Replacement{Range: selections[i], Text: line}
		moved += utf8.RuneCountInString(line) - (selections[i].End - selections[i].Start)
		carets[i] = textedit.Range{Start: selections[i].End + moved, End: selections[i].End + moved}
	}
	if doc.ReplaceRanges(edits) != nil {
		return false
	}
	doc.SetSelections(carets, len(carets)-1)
	return true
}
