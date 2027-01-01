package main

import (
	"cmp"
	"maps"
	"slices"
	"strings"
	"unicode"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/keymap"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/window"
)

// shortcut is a chord as the editor looks it up. Letters are in lower case.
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

// editorActions are the actions of the editor that the user can choose the keys of.
var editorActions = map[shortcutID]func(*sqlEditor){
	"executeAllSql":                 (*sqlEditor).runAll,
	"toggleLineComment":             (*sqlEditor).toggleComment,
	"toggleBlockComment":            (*sqlEditor).toggleBlockComment,
	"indentMore":                    command(components.CodeEditorIndent),
	"indentLess":                    command(components.CodeEditorOutdent),
	"insertLineBelow":               (*sqlEditor).insertLineBelow,
	"joinLines":                     (*sqlEditor).joinLines,
	"duplicateLine":                 command(components.CodeEditorDuplicateLinesDown),
	"deleteLine":                    (*sqlEditor).deleteLines,
	"moveLineUp":                    command(components.CodeEditorMoveLinesUp),
	"moveLineDown":                  command(components.CodeEditorMoveLinesDown),
	"copyLineUp":                    command(components.CodeEditorDuplicateLinesUp),
	"copyLineDown":                  command(components.CodeEditorDuplicateLinesDown),
	"selectCurrentStatement":        (*sqlEditor).selectStatement,
	"statementStart":                (*sqlEditor).statementStart,
	"previousStatement":             func(e *sqlEditor) { e.moveStatement(false) },
	"nextStatement":                 func(e *sqlEditor) { e.moveStatement(true) },
	"uppercaseSelection":            func(e *sqlEditor) { e.changeCase(strings.ToUpper) },
	"lowercaseSelection":            func(e *sqlEditor) { e.changeCase(strings.ToLower) },
	"toggleCaseSelection":           (*sqlEditor).toggleCase,
	"convertNamingStyle":            (*sqlEditor).toggleNamingStyle,
	"scrollLineUp":                  func(e *sqlEditor) { e.view.Code.ScrollBy(0, -codeStyle.LineHeight) },
	"scrollLineDown":                func(e *sqlEditor) { e.view.Code.ScrollBy(0, codeStyle.LineHeight) },
	"explainSql":                    (*sqlEditor).explain,
	"executeSqlInNewResultTab":      (*sqlEditor).runApart,
	"expandSelectStar":              (*sqlEditor).expandStar,
	"renameSqlAlias":                (*sqlEditor).renameAlias,
	"extendSelection":               (*sqlEditor).extendSelection,
	"addNextSelectionOccurrence":    (*sqlEditor).addNextOccurrence,
	"selectAllSelectionOccurrences": (*sqlEditor).selectOccurrences,
	"selectLineEnds":                (*sqlEditor).selectLineEnds,
	"exPasteSqlInCondition":         (*sqlEditor).pasteInCondition,
	"toggleFold":                    (*sqlEditor).toggleFold,
	"foldAll":                       (*sqlEditor).foldAll,
	"unfoldAll":                     (*sqlEditor).unfoldAll,
	"formatSql":                     (*sqlEditor).format,
	"sendSelectionToAi":             (*sqlEditor).sendToChat,
	"saveSql":                       (*sqlEditor).save,
	"find":                          (*sqlEditor).openFind,
	"gotoLine":                      (*sqlEditor).openGoToLine,
	"replace":                       func(e *sqlEditor) { e.find.replacing = true; e.openFind() },
	"toggleBookmark":                (*sqlEditor).toggleBookmark,
	"nextBookmark":                  func(e *sqlEditor) { e.goToBookmark(1) },
	"previousBookmark":              func(e *sqlEditor) { e.goToBookmark(-1) },
	"refreshData":                   func(e *sqlEditor) { e.tab.refreshResults() },
	"triggerCompletion":             (*sqlEditor).startCompletion,
}

// fixedKeys are those of the web client's editor itself. What the user chose is before them.
var fixedKeys = map[shortcut]func(*sqlEditor){
	{0, gfx.KeyTab, ""}:         (*sqlEditor).tabKey,
	{primary, 0, "]"}:           command(components.CodeEditorIndent),
	{primary, 0, "["}:           command(components.CodeEditorOutdent),
	{shift | alt, 0, "{"}:       (*sqlEditor).foldAll, // what Shift types with the brackets on most keyboards
	{shift | alt, 0, "}"}:       (*sqlEditor).unfoldAll,
	{0, gfx.KeyF3, ""}:          func(e *sqlEditor) { e.lookFor(true) },
	{shift, gfx.KeyF3, ""}:      func(e *sqlEditor) { e.lookFor(false) },
	{control, gfx.KeySpace, ""}: (*sqlEditor).startCompletion,
	{0, gfx.KeyEscape, ""}:      (*sqlEditor).escape,
}

var (
	editorShortcuts map[shortcut]func(*sqlEditor)
	letterKeys      []shortcut // the shortcuts of a character, in an order that stays the same
)

// bindEditor gives the editor the keys in use.
func bindEditor() {
	editorShortcuts, letterKeys = maps.Clone(fixedKeys), nil
	for id, act := range editorActions {
		c, bound := boundChords[id]
		if !bound {
			continue
		}
		parsed, _ := keymap.Parse(c.modifiers, c.key)
		keys := shortcut{modifiers: c.modifiers, key: parsed.Key}
		if c.key == " " {
			keys.key = gfx.KeySpace
		} else if parsed.Char != 0 {
			keys.letter = c.key
		}
		editorShortcuts[keys] = act
	}
	for keys := range editorShortcuts {
		if keys.character() != "" {
			letterKeys = append(letterKeys, keys)
		}
	}
	slices.SortFunc(letterKeys, func(a, b shortcut) int {
		return cmp.Or(strings.Compare(a.character(), b.character()), int(a.modifiers)-int(b.modifiers))
	})
}

func command(command components.CodeEditorCommand) func(*sqlEditor) {
	return func(e *sqlEditor) { command.Apply(e.doc()) }
}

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
	vims := e.vimLetterKeys(box)
	for _, keys := range letterKeys {
		if keys.modifiers == control && keys.letter != "" && strings.Contains(vims, keys.letter) {
			continue
		}
		if box.Shortcut(keys.modifiers, keys.character()) {
			editorShortcuts[keys](e)
		}
	}
	if len(e.completion.items) == 0 {
		return
	}
	if pressedIn(box, "previousCompletion") {
		e.completion.move(-1, true)
	}
	if pressedIn(box, "nextCompletion") {
		e.completion.move(1, true)
	}
}

func (e *sqlEditor) key(event gfx.KeyEvent) gfx.EventResult {
	if event.Release || event.Key.IsModifier() {
		return gfx.EventResult{}
	}
	e.gesture = cursorGesture{}
	if e.vimPressed(event) || e.intentionKey(event) || e.completionKey(event) {
		return gfx.EventResult{Handled: true, Repaint: true}
	}
	keys := shortcut{modifiers: event.Modifiers, key: event.Key}
	if c, ok := keymap.FromEvent(event); !ok || c.Key == 0 && event.Key != gfx.KeySpace {
		keys.key, keys.letter = 0, strings.ToLower(event.Text)
	}
	if act := editorShortcuts[keys]; act != nil {
		act(e)
		return gfx.EventResult{Handled: true, Repaint: true}
	}
	movement, extend := components.TextareaMovementForKey(event.Key, event.Modifiers)
	if movement == components.TextareaMoveNone {
		return gfx.EventResult{}
	}
	if e.severalCursors() {
		e.doc().MoveSelections(0, extend, func(at int) int {
			return e.doc().RuneIndex(e.view.Code.Move(e.text(), e.doc().ByteOffset(at), movement))
		})
		return gfx.EventResult{Handled: true, Repaint: true}
	}
	to := e.view.Code.Move(e.text(), e.caret(), movement)
	e.doc().MoveTo(e.doc().RuneIndex(to), extend)
	return gfx.EventResult{Handled: true, Repaint: true}
}

// textEvent takes what the platform's text service typed, selected or asks for.
func (e *sqlEditor) textEvent(event window.TextEvent) (window.TextState, error) {
	if e.vimTyped(event) {
		return app.TextStateOf(e.doc()), nil
	}
	if event.Kind == window.TextInsert && event.Text == " " && e.expandsSnippet() {
		return app.TextStateOf(e.doc()), nil
	}
	before := e.beforeEdit()
	defer func() { e.afterEdit(before, event) }()
	switch {
	case event.Kind == window.TextSetSelection && e.gesture.active: // pressCursor does it
	case event.Kind == window.TextCommandEvent && e.moveCursors(event.Command):
	case event.Kind == window.TextPaste && e.pasteLines(event.Text):
	case event.Kind == window.TextCommandEvent && event.Command == window.TextInsertNewline && e.severalCursors():
		e.doc().Insert("\n")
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

// expandsSnippet puts the snippet of the list in place of its word, when Space is to do that.
func (e *sqlEditor) expandsSnippet() bool {
	list := &e.completion
	if prefs.SnippetKey == "tab" || len(list.items) == 0 || list.items[list.selected].kind != snippetCompletion {
		return false
	}
	e.accept(list.items[list.selected])
	return true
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
	if e.severalCursors() {
		e.doc().Insert("  ")
		return
	}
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
