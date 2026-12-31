package main

import (
	"fmt"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"
	"github.com/vivaui/viva/window"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// sqlView shows SQL in the colors of the editor, to read and to select from.
type sqlView struct {
	sql       string
	document  *textedit.Editor
	view      codeeditor.Editor
	input     window.TextInput
	highlight highlighter
}

func (v *sqlView) declare(label, sql string, dialect *dialect) ui.Box {
	v.highlight.update(dialect, sql)
	return v.show(label, sql, components.CodeEditorSnapshot{
		FontSize: 12, TabWidth: 4, Wrap: true, Style: &codeStyle, HighlightLine: v.highlight.line,
		ScrollbarID: codeeditor.Shown,
	})
}

// show shows text of any language with the settings that are given.
func (v *sqlView) show(label, text string, snapshot components.CodeEditorSnapshot) ui.Box {
	if v.document == nil || v.sql != text {
		v.fill(text)
	}
	if v.view.Snapshot.Style == nil {
		v.input.OnEvent = v.textEvent
		v.view.Text = func(window.TextInputContext) *window.TextInput {
			v.input.State = app.TextStateOf(v.document)
			return &v.input
		}
		// A ReadOnly editor gets no text service, and with it no selection.
		v.view.Snapshot = snapshot
	}
	return codeeditor.View(label, &v.view)
}

func (v *sqlView) fill(sql string) {
	v.sql, v.document = sql, textedit.NewEditor(sql)
	v.document.SetSelection(textedit.Range{})
	v.view.Document = v.document
}

// textEvent selects and copies, and takes back what would change the text.
func (v *sqlView) textEvent(event window.TextEvent) (window.TextState, error) {
	event.Apply(v.document)
	if v.document.String() != v.sql {
		v.fill(v.sql)
	}
	return app.TextStateOf(v.document), nil
}

// errorPlace is the line and the column of the error of the last run, counted from one,
// and false when the server gave none or the script was changed since.
func (e *sqlEditor) errorPlace() (line, column int, ok bool) {
	at := e.outcome.at
	if e.outcome.result != failed || at < 0 || e.document == nil || e.text() != e.outcome.script {
		return 0, 0, false
	}
	before := e.outcome.script[:at]
	start := strings.LastIndexByte(before, '\n') + 1
	return strings.Count(before, "\n") + 1, len([]rune(before[start:])) + 1, true
}

// goToError puts the caret where the server found the error.
func (e *sqlEditor) goToError() {
	e.selectBytes(e.outcome.at, e.outcome.at)
	e.view.Code.Reveal(e.outcome.at)
	e.focus = true
}

// declareLocate offers to go to the place of the error in the editor.
func (p *resultPane) declareLocate(button func(label string, icon gfx.Icon, ink gfx.Color) ui.Box) {
	line, column, ok := p.tab.editor.errorPlace()
	if ok && button(fmt.Sprintf("Locate error (line %d, col %d)", line, column), lucide.LocateFixed, ink).Clicked() {
		p.tab.editor.goToError()
	}
}
