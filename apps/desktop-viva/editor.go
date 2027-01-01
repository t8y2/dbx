package main

import (
	"strings"
	"unicode/utf8"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"
	"github.com/vivaui/viva/window"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// sqlEditor is the editor of a query tab with the bar above it. The zero value is an
// empty document; a declared one must stay where it is.
type sqlEditor struct {
	barWidth    float32 // as it was last painted
	more        bool    // the menu of what has no room in it is open
	document    *textedit.Editor
	view        codeeditor.Editor
	hints       columnHints
	rename      renamePanel
	aliases     aliasMarks
	intentions  intentionPopup
	peeks       []*peekPanel // the structure panels over the editor
	window      gfx.Rect     // as it was last painted, which places them
	marks       bookmarks
	vi          vimView
	input       window.TextInput
	tab         *queryTab // the tab it was last declared for, which its keys act on
	dialect     *dialect
	highlight   highlighter
	script      script
	matches     selectionMatches
	folds       components.CodeEditorFoldState
	gesture     cursorGesture
	area        gfx.ID           // of the text
	cursors     []textedit.Range // as they were when it was last painted
	foldCaret   int              // where the caret was when what it is in was last unfolded
	markers     []components.CodeEditorGutterMarker
	frames      [1]components.CodeEditorFrame
	layers      [7]components.CodeEditorMarkLayer
	pairs       insertPairs
	completion  completionList
	find        findBar
	goTo        goToLine
	hover       hoverCard
	problems    shellProblems
	outcome     outcome
	target      targetBar
	parameters  parameterDialog
	analyze     bool // a plan runs the statement and measures it
	safety      safetyGate
	expanding   func() // waits for the columns that * stands for
	apart       bool   // what runs now gets a result tab of its own
	path        string // the file the script is saved to
	formatting  scriptCall
	formatted   string        // what is being formatted
	formattedAt textedit.Span // and what was selected in it
	focus       bool          // the next paint gives the text the keyboard
	cell        float32       // the width of a character
}

// codeGutter is the web client's: the run button, a lane for bookmarks, the number
// with its padding and a lane for folding.
var codeGutter = components.CodeEditorGutter{Marker: 28, Bookmark: 11, LineNumberPadding: 8, Fold: 16, FoldLast: true}

func (e *sqlEditor) doc() *textedit.Editor {
	if e.document == nil {
		e.setText("")
	}
	return e.document
}

// setText replaces the document, and with it the history.
func (e *sqlEditor) setText(sql string) {
	e.document = textedit.NewEditor(sql)
	e.document.SetSelection(textedit.Range{})
	e.followPreferences()
	e.view.Document = e.document
}

// followPreferences gives the document the settings that it keeps itself.
func (e *sqlEditor) followPreferences() {
	comment := "--"
	if e.shell() {
		comment = "//"
	} else if e.tab != nil && e.tab.requests() {
		comment = "#"
	}
	e.doc().SetCode(textedit.CodeOptions{TabWidth: 2, AutoIndent: true, AutoClose: prefs.AutoClose, LineComment: comment})
}

func (e *sqlEditor) text() string { return e.doc().String() }

// caret is the byte offset of the caret.
func (e *sqlEditor) caret() int { return e.doc().ByteOffset(e.doc().Caret()) }

// selection is the selected bytes.
func (e *sqlEditor) selection() textedit.Span {
	selected := e.doc().Selection()
	return textedit.Span{Start: e.doc().ByteOffset(selected.Start), End: e.doc().ByteOffset(selected.End)}
}

func (e *sqlEditor) selectBytes(start, end int) {
	e.doc().SetSelection(textedit.Range{Start: e.doc().RuneIndex(start), End: e.doc().RuneIndex(end)})
}

// replace changes a range of bytes and leaves the caret after it.
func (e *sqlEditor) replace(span textedit.Span, value string) {
	e.doc().ReplaceRange(textedit.Range{Start: e.doc().RuneIndex(span.Start), End: e.doc().RuneIndex(span.End)}, value)
}

// declare shows the editor of tab, which runs the SQL it is asked to.
func (e *sqlEditor) declare(tab *queryTab) {
	e.tab = tab
	if language := tab.language(); e.dialect != language {
		e.dialect = language
		e.followPreferences()
	}
	if e.formatting.running() && e.wentOn() {
		e.formatting.cancel(tab.workspace)
	}
	e.declareBar()
	e.declareFind()
	ui.Stack().FillWidth().Basis(0).Grow(1).Children(func() {
		e.present()
		box := codeeditor.View("SQL", &e.view).Fill()
		e.area = box.N().ID
		e.declareMenu(box)
		// The text service would take this one for a line break.
		if ui.Canvas().Focused() == box.N().ID && pressed("executeSql") {
			e.runCurrent()
		}
		if ui.Canvas().Focused() == box.N().ID && pressed("sqlIntentionActions") {
			e.showIntentions()
		}
		e.declareLetterKeys(box)
		e.declareCompletion()
		e.declareHover(box)
		e.problems.declare(e)
		e.declareGoToLine()
		e.declareRename()
		e.declareIntentions()
		e.declarePeeks()
		e.declareSelectionCount()
		e.parameters.declare()
		e.safety.declare()
		if e.focus {
			e.focus = false
			ui.Canvas().RequestFocus(box.N().ID)
		}
	})
	e.declareVimStatus()
}

// present prepares what the view paints.
func (e *sqlEditor) present() {
	e.doc()
	sql := e.text()
	e.highlight.update(e.dialect, sql)
	e.script.update(e.tab, sql)
	snapshot := &e.view.Snapshot
	if snapshot.Style == nil {
		e.view.Key, e.view.Pointer = e.key, e.pointer
		e.input.OnEvent = e.textEvent
		e.view.Text = func(window.TextInputContext) *window.TextInput {
			e.input.State = app.TextStateOf(e.doc())
			e.input.CopyOverride, e.input.CopyText = e.severalCursors(), e.selectedText
			return &e.input
		}
		*snapshot = components.CodeEditorSnapshot{
			Style: &codeStyle, Gutter: &codeGutter, TabWidth: 4,
			FoldGutter: true, MatchBrackets: true, ShowCaret: true,
			HighlightLine: e.highlight.line,
			ScrollbarID:   codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown,
		}
	}
	snapshot.FontSize, snapshot.LineNumbers, snapshot.MarkerGutter = prefs.FontSize, prefs.LineNumbers, prefs.RunButtons
	e.cell = ui.Canvas().MonoAdvance(snapshot.FontSize, snapshot.MonoFace)
	e.input.EnterRouting = len(e.completion.items) > 0 || e.intentions.open
	snapshot.Wrap, snapshot.CaretColor = prefs.WordWrap, caretInk
	snapshot.CurrentLine = true
	snapshot.GutterMarkers = e.gutterMarkers(sql)
	e.presentFolds(snapshot, sql)
	e.cursors = e.doc().SelectionsInto(e.cursors)
	snapshot.Frames = nil
	if selection := e.selection(); prefs.StatementFrame && selection.Start == selection.End {
		if statement, ok := e.script.at(e.caret()); ok {
			e.frames[0] = components.CodeEditorFrame{
				Span: textedit.Span{Start: statement.Start, End: statement.Delimited}, Color: frameLine,
			}
			snapshot.Frames = e.frames[:]
		}
	}
	e.layers[0] = components.CodeEditorMarkLayer{
		Spans: e.matches.find(sql, e.selection()), Color: matchFill, Outline: matchLine,
	}
	e.layers[1] = components.CodeEditorMarkLayer{Spans: e.pairs.find(e), Color: pairFill}
	e.layers[2] = components.CodeEditorMarkLayer{Spans: e.rename.marks, Color: renameFill, Outline: renameLine}
	e.layers[3] = components.CodeEditorMarkLayer{}
	if len(e.rename.marks) > 0 {
		e.layers[3] = components.CodeEditorMarkLayer{Spans: e.rename.active[:], Color: renameActiveFill, Outline: renameActiveLine}
	}
	e.layers[4] = components.CodeEditorMarkLayer{Spans: e.aliases.find(e, sql), Color: aliasFill, Outline: aliasLine}
	snapshot.MarkLayers = e.layers[:]
	snapshot.Marks, snapshot.CurrentMark = nil, textedit.Span{}
	if e.find.open {
		snapshot.Marks = e.find.matches
		if at := e.currentMatch(); at >= 0 {
			snapshot.CurrentMark = e.find.matches[at]
		}
	}
	snapshot.Inlays = e.hints.find(e, sql)
	e.marks.follow(sql)
	e.marks.keep(e.tab, sql)
	snapshot.Bookmarks, snapshot.BookmarkIcon = e.marks.lines, &bookmarkIcon
	e.presentVim(snapshot, sql)
	snapshot.Decorations = e.outcome.decorations(sql)
	if e.problems.follow(e, sql); snapshot.Decorations == nil {
		snapshot.Decorations = e.problems.decorations()
	}
}

// gutterMarkers puts a run button on each line that a statement starts.
func (e *sqlEditor) gutterMarkers(sql string) []components.CodeEditorGutterMarker {
	e.markers = e.markers[:0]
	if !prefs.RunButtons {
		return nil
	}
	parts := e.view.Parts()
	line, at := 0, 0
	for i, statement := range e.script.statements {
		line += strings.Count(sql[at:statement.Start], "\n")
		at = statement.Start
		lineStart := strings.LastIndexByte(sql[:at], '\n') + 1
		if strings.TrimSpace(sql[lineStart:at]) != "" {
			continue
		}
		marker := components.CodeEditorGutterMarker{
			Line: line, ID: parts.At(runMarkerPart + i), Label: "Execute statement", Icon: &EditorPlay,
			Color: runInk, Background: runTint, HoverBackground: runHover,
		}
		switch e.outcome.of(sql, statement) {
		case succeeded:
			marker.Badge, marker.BadgeIcon = succeededFill, &lucide.Check
		case failed:
			marker.Badge, marker.BadgeIcon = failedFill, &lucide.X
		}
		e.markers = append(e.markers, marker)
	}
	return e.markers
}

// runMarkerPart is the first of the parts that are run buttons; the scrollbars are 0
// and 1.
const runMarkerPart = 16

func (e *sqlEditor) pointer(event gfx.PointerEvent) gfx.EventResult {
	if e.pressCursor(event) {
		return gfx.EventResult{Repaint: true}
	}
	if event.Kind == gfx.PointerDown {
		e.intentions.open = false
	}
	told := e.problems.pointAt(e, event)
	if e.pointAt(event) || told {
		return gfx.EventResult{Repaint: true}
	}
	if event.Kind != gfx.PointerDown || event.Button != gfx.PointerButtonPrimary {
		return gfx.EventResult{}
	}
	if e.pressBookmark(event) || e.pressFold(event) {
		return gfx.EventResult{Handled: true, Repaint: true}
	}
	for i := range e.script.statements {
		if event.Target == e.view.Parts().At(runMarkerPart+i) {
			statement := e.script.statements[i]
			e.selectBytes(statement.Start, statement.Start)
			e.run(e.text()[statement.Start:statement.End], statement.Start)
			return gfx.EventResult{Handled: true, Repaint: true}
		}
	}
	return gfx.EventResult{}
}

// selectionMatches finds the other places the selected text occurs.
type selectionMatches struct {
	text      string
	selection textedit.Span
	spans     []textedit.Span
}

const maxSelectionMatches = 500

func (m *selectionMatches) find(sql string, selection textedit.Span) []textedit.Span {
	if m.text == sql && m.selection == selection {
		return m.spans
	}
	m.text, m.selection, m.spans = sql, selection, m.spans[:0]
	selected := sql[selection.Start:selection.End]
	if len(selected) < 2 || len(selected) > 200 || strings.TrimSpace(selected) == "" || strings.Contains(selected, "\n") {
		return nil
	}
	for at := 0; len(m.spans) < maxSelectionMatches; {
		next := strings.Index(sql[at:], selected)
		if next < 0 {
			break
		}
		at += next
		if at != selection.Start {
			m.spans = append(m.spans, textedit.Span{Start: at, End: at + len(selected)})
		}
		at += len(selected)
	}
	return m.spans
}

// declareSelectionCount tells how many characters are selected, in the corner of the text.
func (e *sqlEditor) declareSelectionCount() {
	selection := e.selection()
	if selection.Start == selection.End {
		return
	}
	count := utf8.RuneCountInString(e.text()[selection.Start:selection.End])
	ui.Row().Absolute().Right(20).Bottom(16).PadX(9).PadY(3).Radius(6).Border(1, hairline).Background(paper.WithAlpha(0.9)).Shadow(gfx.ShadowSM).Children(func() {
		ui.Text(trf("Selected characters (%d)", count)).FontSize(12).LineHeight(16).Color(mutedInk)
	})
}
