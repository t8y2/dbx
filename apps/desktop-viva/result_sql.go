package main

import (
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

// declareLocate offers to go to the place of the error in the editor, of the result at
// index or of a run that failed as a whole, which is -1.
func (p *resultPane) declareLocate(index int, button func(label string, icon gfx.Icon, ink gfx.Color) ui.Box) {
	at, line, column, ok := p.errorPlace(index)
	if ok && button(trf("Locate error (line %d, col %d)", line, column), lucide.LocateFixed, ink).Clicked() {
		p.tab.editor.goToError(at)
	}
}
