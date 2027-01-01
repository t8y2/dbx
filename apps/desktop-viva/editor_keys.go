package main

import (
	"cmp"
	"slices"
	"strings"
	"unicode"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/window"
)

// shortcut is a chord of the web client's default key map. Letters are in lower case.
type shortcut struct {
	modifiers gfx.Modifiers
	key       gfx.Key
	letter    string
}

const (
	control = gfx.ModifierControl
	shift   = gfx.ModifierShift
	alt     = gfx.ModifierAlt
)

// primary is Command on macOS and Control elsewhere: the Mod of shortcutRegistry.ts. What
// has Ctrl there is control on every system.
var primary = ui.Primary

var editorShortcuts = map[shortcut]func(*sqlEditor){
	{alt, 0, "x"}:                      (*sqlEditor).runAll,
	{primary, 0, "/"}:                  (*sqlEditor).toggleComment,
	{shift | alt, 0, "a"}:              (*sqlEditor).toggleBlockComment,
	{0, gfx.KeyTab, ""}:                (*sqlEditor).tabKey,
	{shift, gfx.KeyTab, ""}:            command(components.CodeEditorOutdent),
	{primary, 0, "]"}:                  command(components.CodeEditorIndent),
	{primary, 0, "["}:                  command(components.CodeEditorOutdent),
	{shift, gfx.KeyEnter, ""}:          (*sqlEditor).insertLineBelow,
	{primary, 0, "j"}:                  (*sqlEditor).joinLines,
	{primary, 0, "d"}:                  command(components.CodeEditorDuplicateLinesDown),
	{primary | shift, 0, "k"}:          (*sqlEditor).deleteLines,
	{alt, gfx.KeyUp, ""}:               command(components.CodeEditorMoveLinesUp),
	{alt, gfx.KeyDown, ""}:             command(components.CodeEditorMoveLinesDown),
	{shift | alt, gfx.KeyUp, ""}:       command(components.CodeEditorDuplicateLinesUp),
	{shift | alt, gfx.KeyDown, ""}:     command(components.CodeEditorDuplicateLinesDown),
	{primary | shift, 0, "e"}:          (*sqlEditor).selectStatement,
	{alt, gfx.KeyHome, ""}:             (*sqlEditor).statementStart,
	{control | shift, gfx.KeyUp, ""}:   func(e *sqlEditor) { e.moveStatement(false) },
	{control | shift, gfx.KeyDown, ""}: func(e *sqlEditor) { e.moveStatement(true) },
	{shift | alt, 0, "u"}:              func(e *sqlEditor) { e.changeCase(strings.ToUpper) },
	{shift | alt, 0, "l"}:              func(e *sqlEditor) { e.changeCase(strings.ToLower) },
	{primary | shift, 0, "u"}:          (*sqlEditor).toggleCase,
	{control, gfx.KeyUp, ""}:           func(e *sqlEditor) { e.view.Code.ScrollBy(0, -codeStyle.LineHeight) },
	{control, gfx.KeyDown, ""}:         func(e *sqlEditor) { e.view.Code.ScrollBy(0, codeStyle.LineHeight) },
	{primary, 0, "e"}:                  (*sqlEditor).explain,
	{primary | shift, 0, "f"}:          (*sqlEditor).format,
	{primary | shift, 0, "a"}:          (*sqlEditor).sendToChat,
	{primary, 0, "s"}:                  (*sqlEditor).save,
	{primary, 0, "f"}:                  (*sqlEditor).openFind,
	{goToLineKeys(), 0, "g"}:           (*sqlEditor).openGoToLine,
	{primary, 0, "r"}:                  func(e *sqlEditor) { e.find.replacing = true; e.openFind() },
	{0, gfx.KeyF3, ""}:                 func(e *sqlEditor) { e.lookFor(true) },
	{shift, gfx.KeyF3, ""}:             func(e *sqlEditor) { e.lookFor(false) },
	{0, gfx.KeyF5, ""}:                 func(e *sqlEditor) { e.tab.refreshResults() },
	{alt, 0, "/"}:                      (*sqlEditor).startCompletion,
	{control, gfx.KeySpace, ""}:        (*sqlEditor).startCompletion,
	{0, gfx.KeyEscape, ""}:             (*sqlEditor).escape,
}

func command(command components.CodeEditorCommand) func(*sqlEditor) {
	return func(e *sqlEditor) { command.Apply(e.doc()) }
}

// letterKeys are the shortcuts of a character, in an order that stays the same.
var letterKeys = slices.SortedFunc(func(yield func(shortcut) bool) {
	for keys := range editorShortcuts {
		if keys.character() != "" && !yield(keys) {
			return
		}
	}
}, func(a, b shortcut) int {
	return cmp.Or(strings.Compare(a.character(), b.character()), int(a.modifiers)-int(b.modifiers))
})

func (s shortcut) character() string {
	if s.key == gfx.KeySpace {
		return " "
	}
	return s.letter
}

// declareLetterKeys takes the shortcuts of a character before the text service does. That of
// macOS gives the editor none of them: Option and a letter would be typed, and Command and
// a letter be dropped.
func (e *sqlEditor) declareLetterKeys(box ui.Box) {
	for _, keys := range letterKeys {
		if box.Shortcut(keys.modifiers, keys.character()) {
			editorShortcuts[keys](e)
		}
	}
	if len(e.completion.items) == 0 {
		return
	}
	if box.Shortcut(control, "p") {
		e.completion.move(-1, true)
	}
	if box.Shortcut(control, "n") {
		e.completion.move(1, true)
	}
}

func (e *sqlEditor) key(event gfx.KeyEvent) gfx.EventResult {
	if event.Release || event.Key.IsModifier() {
		return gfx.EventResult{}
	}
	if e.completionKey(event) {
		return gfx.EventResult{Handled: true, Repaint: true}
	}
	pressed := shortcut{modifiers: event.Modifiers, key: event.Key}
	switch event.Key {
	case gfx.KeyTab, gfx.KeyEnter, gfx.KeySpace, gfx.KeyEscape, gfx.KeyUp, gfx.KeyDown, gfx.KeyHome, gfx.KeyF3, gfx.KeyF5:
	default:
		pressed.key, pressed.letter = 0, strings.ToLower(event.Text)
	}
	if act := editorShortcuts[pressed]; act != nil {
		act(e)
		return gfx.EventResult{Handled: true, Repaint: true}
	}
	movement, extend := components.TextareaMovementForKey(event.Key, event.Modifiers)
	if movement == components.TextareaMoveNone {
		return gfx.EventResult{}
	}
	to := e.view.Code.Move(e.text(), e.caret(), movement)
	e.doc().MoveTo(e.doc().RuneIndex(to), extend)
	return gfx.EventResult{Handled: true, Repaint: true}
}

// textEvent takes what the platform's text service typed, selected or asks for.
func (e *sqlEditor) textEvent(event window.TextEvent) (window.TextState, error) {
	before := e.beforeEdit()
	defer func() { e.afterEdit(before, event) }()
	switch {
	case event.Kind == window.TextCommandEvent && event.Command == window.TextInsertLineBreak:
		e.insertLineBelow()
	case event.Kind == window.TextCommandEvent && (event.Command == window.TextMoveWordRight || event.Command == window.TextMoveWordRightAndModifySelection):
		e.doc().MoveTo(e.wordRight(), event.Command == window.TextMoveWordRightAndModifySelection)
	case event.Kind == window.TextCommandEvent && event.Command == window.TextDeleteWordForward && e.doc().Selection().Start == e.doc().Selection().End:
		e.doc().ReplaceRange(textedit.Range{Start: e.doc().Caret(), End: e.wordRight()}, "")
	default:
		event.Apply(e.doc())
	}
	return app.TextStateOf(e.doc()), nil
}

// wordRight is the end of the word after the caret, where the caret of the web
// client stops. text.Editor goes on to the start of the next one.
func (e *sqlEditor) wordRight() int {
	runes := []rune(e.text()[e.caret():])
	at := 0
	for at < len(runes) && unicode.IsSpace(runes[at]) {
		at++
	}
	word := func(r rune) bool { return isWordStart(r) || unicode.IsDigit(r) }
	if at < len(runes) {
		first := word(runes[at])
		for at < len(runes) && !unicode.IsSpace(runes[at]) && word(runes[at]) == first {
			at++
		}
	}
	return e.doc().Caret() + at
}

func (e *sqlEditor) escape() {
	if e.cancelScripts() || e.closeFind() || e.closeGoToLine() {
		return
	}
	caret := e.doc().Caret()
	e.doc().SetSelection(textedit.Range{Start: caret, End: caret})
}

// deleteLines keeps the caret in its column, on the line that moves up.
func (e *sqlEditor) deleteLines() {
	sql, caret := e.text(), e.caret()
	column := caret - (strings.LastIndexByte(sql[:caret], '\n') + 1)
	e.doc().DeleteLines()
	start := e.caret()
	to := min(start+column, lineEnd(e.text(), start))
	e.selectBytes(to, to)
}

func (e *sqlEditor) toggleComment() { components.CodeEditorToggleComment.Apply(e.doc()) }

// tabKey inserts an indent, or indents the lines of a selection.
func (e *sqlEditor) tabKey() {
	if selection := e.doc().Selection(); selection.Start != selection.End {
		components.CodeEditorIndent.Apply(e.doc())
		return
	}
	if !e.nextPlaceholder() {
		e.doc().Insert("  ")
	}
}

// toggleBlockComment wraps the selection in /* */ or takes that off.
func (e *sqlEditor) toggleBlockComment() {
	selection := e.selection()
	selected := e.text()[selection.Start:selection.End]
	if selected == "" {
		e.replace(selection, "/*  */")
		e.selectBytes(selection.Start, selection.Start)
		return
	}
	inner, open := strings.CutPrefix(selected, "/*")
	inner, closed := strings.CutSuffix(inner, "*/")
	start := selection.Start
	if open && closed {
		inner = strings.TrimSuffix(strings.TrimPrefix(inner, " "), " ")
		e.replace(selection, inner)
	} else {
		inner = selected
		e.replace(selection, "/* "+inner+" */")
		start += len("/* ")
	}
	e.selectBytes(start, start+len(inner))
}

// insertLineBelow opens a line under the caret's, wherever in it the caret is.
func (e *sqlEditor) insertLineBelow() {
	e.selectBytes(lineEnd(e.text(), e.caret()), lineEnd(e.text(), e.caret()))
	e.doc().NewLine()
}

// joinLines puts the selected lines, or the caret's and the next one, on one line.
func (e *sqlEditor) joinLines() {
	sql, selection := e.text(), e.selection()
	last := lineEnd(sql, selection.Start)
	if last < selection.End {
		last = lineEnd(sql, selection.End)
	} else if last < len(sql) {
		last = lineEnd(sql, last+1)
	}
	first := lineEnd(sql, selection.Start)
	if first == last {
		return
	}
	var joined strings.Builder
	for line := range strings.SplitSeq(sql[first+1:last], "\n") {
		joined.WriteString(" " + strings.TrimSpace(line))
	}
	e.replace(textedit.Span{Start: first, End: last}, joined.String())
	end := selection.End
	if end > first {
		end = first + joined.Len() - (last - selection.End)
	}
	e.selectBytes(selection.Start, end)
}

// changeCase converts the selection, but not what is in a string.
func (e *sqlEditor) changeCase(convert func(string) string) {
	sql, selection := e.text(), e.selection()
	if selection.Start == selection.End {
		return
	}
	var changed strings.Builder
	at := selection.Start
	for _, token := range e.dialect.tokenize(sql) {
		if token.kind != stringToken || token.End <= selection.Start || token.Start >= selection.End {
			continue
		}
		start, end := max(token.Start, at), min(token.End, selection.End)
		changed.WriteString(convert(sql[at:start]) + sql[start:end])
		at = end
	}
	changed.WriteString(convert(sql[at:selection.End]))
	// The letters outside of the strings decide whether there was anything to change.
	if !strings.ContainsFunc(changed.String(), unicode.IsLetter) {
		return
	}
	e.replace(selection, changed.String())
	e.selectBytes(selection.Start, selection.Start+changed.Len())
}

func (e *sqlEditor) toggleCase() {
	before := e.text()
	e.changeCase(strings.ToUpper)
	if e.text() == before {
		e.changeCase(strings.ToLower)
	}
}
