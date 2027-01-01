package main

import (
	"slices"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"
	"github.com/vivaui/viva/window"
)

// codeText is an editor for text that is no SQL, such as a configuration in YAML: with
// colors, the numbers of its lines, a bar to find in it and marks for what is wrong.
type codeText struct {
	format   string
	readOnly bool
	wraps    *bool // whether long lines are folded; nil follows the editor for SQL
	document *textedit.Editor
	view     codeeditor.Editor
	input    window.TextInput
	style    components.CodeEditorStyle
	colors   textColors
	find     textFind
	stored   string // what the text of a read-only one has to stay
	marks    components.CodeEditorDecorations
	revealed int // the place to scroll to in the next paint, or -1
	save     func()
	focused  bool // the text has the keyboard
}

// show takes another text. What was typed and can be undone is gone.
func (t *codeText) show(text, format string) {
	text = normalLines(text)
	t.stored = text
	t.document = textedit.NewEditor(text)
	t.document.SetSelection(textedit.Range{})
	t.view.Document, t.view.Key = t.document, t.key
	t.input.OnEvent = t.textEvent
	t.view.Text = func(window.TextInputContext) *window.TextInput {
		t.input.State = app.TextStateOf(t.document)
		return &t.input
	}
	t.marks = components.CodeEditorDecorations{}
	t.view.Snapshot = components.CodeEditorSnapshot{}
	t.view.Code.ScrollBy(-1e9, -1e9)
	t.revealed = -1
	t.speak(format)
}

// speak changes the language of the text.
func (t *codeText) speak(format string) {
	t.format = format
	if t.document != nil {
		t.document.SetCode(textedit.CodeOptions{TabWidth: 2, AutoIndent: true, AutoClose: format != "text" && prefs.AutoClose, IndentAfter: blockOpeners(format), LineComment: lineComment(format)})
	}
}

func (t *codeText) text() string {
	if t.document == nil {
		return ""
	}
	return t.document.String()
}

// selected is the text that is selected, or "".
func (t *codeText) selected() string {
	text, selection := t.document.String(), t.document.Selection()
	return text[t.document.ByteOffset(selection.Start):t.document.ByteOffset(selection.End)]
}

// choose selects a part of the text and shows it.
func (t *codeText) choose(from, to int) {
	t.document.SetSelection(textedit.Range{Start: t.document.RuneIndex(from), End: t.document.RuneIndex(to)})
	t.revealed, t.find.refocus = to, true
}

// underline marks parts of the text as wrong or as doubtful.
func (t *codeText) underline(wrong, doubtful []textedit.Span) {
	t.marks = components.CodeEditorDecorations{}
	for _, layer := range []components.CodeEditorIndicatorLayer{{Spans: wrong, Color: failedFill}, {Spans: doubtful, Color: amberStrong}} {
		if len(layer.Spans) > 0 {
			layer.Style = components.CodeEditorSquiggle
			t.marks.IndicatorLayers = append(t.marks.IndicatorLayers, layer)
		}
	}
}

// declare is the text, below the bar that finds in it when that is open.
func (t *codeText) declare(label string) {
	t.style = codeStyle
	snapshot := &t.view.Snapshot
	*snapshot = components.CodeEditorSnapshot{
		Style: &t.style, Gutter: &jsonGutter, TabWidth: 2, FontSize: float32(prefs.FontSize), Wrap: prefs.WordWrap, CaretColor: caretInk,
		LineNumbers: true, FoldGutter: true, CurrentLine: !t.readOnly, MatchBrackets: true, ShowCaret: !t.readOnly,
		ScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown, HighlightLine: t.colors.line,
	}
	if t.wraps != nil {
		snapshot.Wrap = *t.wraps
	}
	if len(t.marks.IndicatorLayers) > 0 {
		snapshot.Decorations = &t.marks
	}
	t.colors.update(t.format, t.document.String())
	t.find.declareFind(&t.view, t.document, !t.readOnly)
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Background(codePaper).Children(func() {
		box := codeeditor.View(label, &t.view).Fill()
		t.focused = box.State().Focused
		if box.Shortcut(ui.Primary, "f") {
			t.find.openFind()
		}
		if box.Shortcut(ui.Primary, "s") && t.save != nil {
			ui.After(t.save)
		}
		if t.find.refocus {
			t.find.refocus = false
			box.RequestFocus()
		}
	})
	if t.revealed >= 0 {
		t.view.Code.Reveal(t.revealed)
		t.revealed = -1
		ui.Canvas().RequestFrame()
	}
}

// textEvent types, and in a read-only text takes back what would change it.
func (t *codeText) textEvent(event window.TextEvent) (window.TextState, error) {
	event.Apply(t.document)
	if t.readOnly && t.document.String() != t.stored {
		selection := t.document.Selection()
		t.document = textedit.NewEditor(t.stored)
		t.document.SetSelection(textedit.Range{Start: min(selection.Start, len([]rune(t.stored))), End: min(selection.Start, len([]rune(t.stored)))})
		t.view.Document = t.document
	}
	return app.TextStateOf(t.document), nil
}

func (t *codeText) key(event gfx.KeyEvent) gfx.EventResult {
	if event.Release || event.Key.IsModifier() {
		return gfx.EventResult{}
	}
	if command, ok := components.CodeEditorCommandForKey(event); ok {
		if t.readOnly {
			return gfx.EventResult{}
		}
		if command == components.CodeEditorToggleComment && lineComment(t.format) == "" {
			t.toggleBlockComment()
		} else {
			command.Apply(t.document)
		}
		return gfx.EventResult{Handled: true, Repaint: true}
	}
	movement, extend := components.TextareaMovementForKey(event.Key, event.Modifiers)
	if movement == components.TextareaMoveNone {
		return gfx.EventResult{}
	}
	to := t.view.Code.Move(t.document.String(), t.document.ByteOffset(t.document.Caret()), movement)
	t.document.MoveTo(t.document.RuneIndex(to), extend)
	return gfx.EventResult{Handled: true, Repaint: true}
}

// toggleBlockComment puts the lines of the selection into a comment of XML or HTML, or
// takes them out of one.
func (t *codeText) toggleBlockComment() {
	if t.format != "xml" && t.format != "html" {
		return
	}
	text, selection := t.document.String(), t.document.Selection()
	from, to := lineAround(text, t.document.ByteOffset(selection.Start), t.document.ByteOffset(selection.End))
	t.document.ReplaceRange(textedit.Range{Start: t.document.RuneIndex(from), End: t.document.RuneIndex(to)}, blockCommented(text[from:to]))
}

// textProblem is what is wrong with a text, or what may not be meant.
type textProblem struct {
	span         textedit.Span
	line, column int // from 1
	message      string
	doubtful     bool
}

// problemSpans are the places of problems, apart for errors and for what is doubtful.
func problemSpans(problems []textProblem) (wrong, doubtful []textedit.Span) {
	for _, p := range problems {
		if p.doubtful {
			doubtful = append(doubtful, p.span)
		} else {
			wrong = append(wrong, p.span)
		}
	}
	order := func(a, b textedit.Span) int { return a.Start - b.Start }
	slices.SortFunc(wrong, order)
	slices.SortFunc(doubtful, order)
	return wrong, doubtful
}
