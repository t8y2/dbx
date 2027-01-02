package main

import (
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"
	"github.com/vivaui/viva/window"
)

// objectSource is what the core returns of the source of an object.
type objectSource struct {
	Source   string `json:"source"`
	Editable bool   `json:"editable"`
}

// sourceEditor shows the statement that creates an object, and lets the user change the
// source of a view or a routine. It must stay where it is once it is declared.
type sourceEditor struct {
	workspace *workspace
	object    objectRequest
	label     string // the name to show
	loading   bool
	failure   string // why it could not be read
	refused   string // why it could not be saved
	editable  bool
	stored    string // the source as it is in the database
	loads     int    // tells the reply of the last load from one it replaced

	view      codeeditor.Editor
	input     window.TextInput
	highlight highlighter
	confirm   sourceQuestion
	unwrapped bool      // long lines scroll
	find      *textFind // the bar that finds in it, where it has one
	reading   bool      // the source is only read, and laid out
	mayEdit   bool      // it can be edited once it is not only read
}

// show reads the source of an object, in place of the one before.
func (e *sourceEditor) show(object objectRequest, label string) {
	e.object, e.label = object, label
	e.stored, e.editable = "", false
	e.setText("")
	e.load()
}

func (e *sourceEditor) setText(text string) {
	document := textedit.NewEditor(text)
	document.SetSelection(textedit.Range{})
	document.SetCode(textedit.CodeOptions{TabWidth: 2, AutoIndent: true, AutoClose: prefs.AutoClose, LineComment: "--"})
	e.view.Document = document
}

func (e *sourceEditor) text() string { return e.view.Document.String() }

func (e *sourceEditor) changed() bool { return e.editable && e.text() != e.stored }

// load reads the source again. What the user has changed goes.
func (e *sourceEditor) load() {
	e.loads++
	e.loading, e.failure, e.refused = true, "", ""
	w, object, load := e.workspace, e.object, e.loads
	// The web client lays a source out to be read. The definition of a view of MySQL is one
	// line as the server has it, so that one is edited laid out too.
	reading, settings := e.reading, w.editorSettings()
	laidOut := reading || object.Kind == viewKind && w.databaseType(object.target) == "mysql"
	w.background.run(func() func() {
		var source objectSource
		var err error
		if object.Kind == tableKind {
			err = w.core.call("tree.ddl", object, &source.Source)
			source.Source = withoutOwnSchema(source.Source, object.Schema, object.Name)
		} else {
			err = w.core.call("source.read", object, &source)
		}
		if err == nil && laidOut {
			var laid generatedSQL
			request := map[string]any{"connectionId": object.ConnectionID, "action": "layout", "settings": settings, "sql": source.Source}
			if w.core.call("tables.write", request, &laid) == nil {
				source.Source = laid.SQL
			}
		}
		return func() {
			if e.loads != load {
				return
			}
			e.loading = false
			if err != nil {
				e.failure = err.Error()
				return
			}
			e.mayEdit = source.Editable
			e.stored, e.editable = source.Source, source.Editable && !reading
			e.setText(source.Source)
			e.stored = e.text() // as the editor keeps line ends
		}
	})
}

// withoutOwnSchema takes the schema off the name of the table a statement creates, as the
// web client shows it by default. Names of other tables keep theirs.
func withoutOwnSchema(sql, schema, table string) string {
	quote := func(name string) string { return `"` + strings.ReplaceAll(name, `"`, `""`) + `"` }
	return strings.ReplaceAll(sql, quote(schema)+"."+quote(table), quote(table))
}

// save asks for confirmation of what was changed and writes it to the database. done tells
// whether it is there.
func (e *sourceEditor) save(done func(saved bool)) {
	if done == nil {
		done = func(bool) {}
	}
	if !e.changed() || strings.TrimSpace(e.text()) == "" {
		done(!e.changed())
		return
	}
	e.confirm.ask(e.object, e.stored, e.text(), func() { e.write(done) })
	e.confirm.refuse = func() { done(false) }
}

func (e *sourceEditor) write(done func(saved bool)) {
	object := e.object
	e.refused = ""
	e.workspace.writeSource(object, e.text(), func(err error) {
		switch {
		case e.object != object: // the user has gone on to another
		case err != nil:
			e.refused = err.Error()
		default:
			e.load()
		}
		done(err == nil)
	})
}

func (e *sourceEditor) textEvent(event window.TextEvent) (window.TextState, error) {
	event.Apply(e.view.Document)
	return app.TextStateOf(e.view.Document), nil
}

func (e *sourceEditor) key(event gfx.KeyEvent) gfx.EventResult {
	if event.Release || event.Key.IsModifier() {
		return gfx.EventResult{}
	}
	document := e.view.Document
	if command, ok := components.CodeEditorCommandForKey(event); ok && e.editable {
		command.Apply(document)
		return gfx.EventResult{Handled: true, Repaint: true}
	}
	movement, extend := components.TextareaMovementForKey(event.Key, event.Modifiers)
	if movement == components.TextareaMoveNone {
		return gfx.EventResult{}
	}
	to := e.view.Code.Move(e.text(), document.ByteOffset(document.Caret()), movement)
	document.MoveTo(document.RuneIndex(to), extend)
	return gfx.EventResult{Handled: true, Repaint: true}
}

var sourceGutter = components.CodeEditorGutter{LineNumberPadding: 8, Fold: 16, FoldLast: true}

// declare shows the source, or why it is not there.
func (e *sourceEditor) declare() {
	switch {
	case e.loading && e.text() == "":
		declareNotice(tr("Loading..."), mutedInk, true)
		return
	case e.failure != "":
		declareNotice(e.failure, danger, false)
		return
	}
	if e.refused != "" {
		ui.Column().FillWidth().Shrink(0).PadX(12).PadY(8).Background(danger.WithAlpha(0.05)).DrawOver(drawLowerEdge).Children(func() {
			ui.Wrap(e.refused).FontSize(12).LineHeight(16).Color(danger).FillWidth()
		})
	}
	if e.find != nil {
		e.find.declareFind(&e.view, e.view.Document, false)
	}
	e.highlight.update(dialectFor(e.workspace.databaseType(e.object.target)), e.text())
	if e.view.Snapshot.Style == nil {
		e.view.Key, e.input.OnEvent = e.key, e.textEvent
		e.view.Text = func(window.TextInputContext) *window.TextInput {
			e.input.State = app.TextStateOf(e.view.Document)
			return &e.input
		}
		e.view.Snapshot = components.CodeEditorSnapshot{
			Style: &codeStyle, Gutter: &sourceGutter, TabWidth: 4, LineNumbers: true, FoldGutter: true, MatchBrackets: true, Wrap: !e.unwrapped,
			HighlightLine: e.highlight.line, ScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown,
		}
	}
	snapshot := &e.view.Snapshot
	snapshot.FontSize, snapshot.CaretColor = prefs.FontSize, caretInk
	snapshot.ReadOnly, snapshot.ShowCaret, snapshot.CurrentLine = !e.editable, e.editable, e.editable
	ui.Column().FillWidth().Basis(0).Grow(1).Children(func() {
		box := codeeditor.View("Source", &e.view).Fill()
		if e.find != nil {
			e.find.keyboard(box)
		}
		if e.editable && box.Shortcut(ui.Primary, "s") {
			ui.After(func() { e.save(nil) })
		}
	})
}
