package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"slices"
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

// documentReader is the view of one document beside the list of the page, where it can be
// edited as a whole.
type documentReader struct {
	page    *documentsPage
	indexes []treeIndex // of the collection
	list    ui.ListState
	split   ui.SplitterState

	row     int // the document that is open, counted from one; 0 is none
	id      string
	text    documentText
	asks    int
	view    jsonView
	find    textFind
	hovered int

	editing, adding bool
	saving          bool
	failure         string
	editor          jsonEditor
	fields          fieldEditor
}

// documentText is a document to read, and to edit.
type documentText struct {
	Shown  string `json:"shown"`
	Edited string `json:"edited"`
}

func (r *documentReader) changed() bool {
	return r.editing && (r.fields.on || r.editor.text() != r.editor.given)
}

func (r *documentReader) stop() {
	r.editing, r.adding, r.failure = false, false, ""
	r.fields = fieldEditor{}
}

func (r *documentReader) close() {
	r.stop()
	r.row, r.id, r.text = 0, "", documentText{}
	r.asks++
}

// follow finds the document that is open among those that were read, by its ID.
func (r *documentReader) follow() {
	documents := r.page.shown
	if r.adding || r.row == 0 {
		return
	}
	row := -1
	if documents != nil {
		row = slices.Index(documents.IDs, r.id)
	}
	switch {
	case row >= 0:
		r.row = row + 1
		if !r.editing {
			r.fill()
		}
	case !r.editing: // what is being edited stays, and cannot be saved over nothing
		r.close()
	default:
		r.row = 0
	}
}

func (r *documentReader) open(row int) {
	if r.page.shown == nil || row >= len(r.page.shown.IDs) {
		return
	}
	r.stop()
	r.row, r.id, r.text = row+1, r.page.shown.IDs[row], documentText{}
	r.list.Select(row)
	r.fill()
}

// fill asks the script for the text of the document.
func (r *documentReader) fill() {
	r.asks++
	asks, w, source, method := r.asks, r.page.workspace, r.page.shown.Source.of(r.row-1), r.page.method("document")
	w.background.run(func() func() {
		var text documentText
		err := w.core.call(method, source, &text)
		return func() {
			if r.asks != asks {
				return
			}
			if err != nil {
				r.failure = err.Error()
				return
			}
			r.text = text
		}
	})
}

func (r *documentReader) add() {
	r.close()
	r.editing, r.adding = true, true
	r.editor.set("{}")
}

func (r *documentReader) edit() {
	r.editing, r.failure = true, ""
	r.editor.set(r.text.Edited)
}

// kind is the server the document is for, as the script names it.
func (r *documentReader) kind() string {
	return r.page.store()
}

// byFields goes over to the fields of the document or back to its JSON, which both can have
// been edited.
func (r *documentReader) byFields(on bool) {
	if r.fields.on == on || r.saving {
		return
	}
	r.failure = ""
	if !on {
		r.written(func(text string) {
			given := r.editor.given
			r.fields = fieldEditor{}
			r.editor.set(text)
			r.editor.given = given // it was changed since
		})
		return
	}
	w, request := r.page.workspace, map[string]string{"text": r.editor.text(), "kind": r.kind()}
	w.background.run(func() func() {
		var fields []*documentValue
		err := w.core.call("documents.fields", request, &fields)
		return func() {
			if !r.editing {
				return
			}
			if err != nil {
				r.failure = err.Error()
				return
			}
			r.fields = fieldEditor{on: true, fields: fields}
			r.fields.take(fields)
		}
	})
}

// written hands the document as JSON to then, also when its fields are edited.
func (r *documentReader) written(then func(text string)) {
	if !r.fields.on {
		then(r.editor.text())
		return
	}
	w := r.page.workspace
	data, err := json.Marshal(map[string]any{"fields": r.fields.fields, "kind": r.kind()})
	if err != nil {
		r.failure = err.Error()
		return
	}
	w.background.run(func() func() {
		var text string
		err := w.core.call("documents.text", json.RawMessage(data), &text)
		return func() {
			if !r.editing {
				return
			}
			if err != nil {
				r.failure = err.Error()
				return
			}
			then(text)
		}
	})
}

// save writes what was typed, in place of the document or as a new one.
func (r *documentReader) save(done func(saved bool)) {
	if r.saving {
		return
	}
	if !r.adding && r.row == 0 {
		r.failure = tr("This document is not on the page any more. Copy your changes and open it again.")
		done(false)
		return
	}
	r.written(func(text string) { r.saveText(text, done) })
}

func (r *documentReader) saveText(text string, done func(saved bool)) {
	p := r.page
	change := mongoSave{target: p.at, Name: p.object.Name, Kind: "insert", Changes: map[string]string{"text": text}, Confirmed: true}
	shell := fmt.Sprintf("db.getCollection(%s).insertOne(…)", quoted(p.object.Name))
	if !r.adding {
		change.Kind = "replace"
		change.Changes = struct {
			mongoSource
			Text string `json:"text"`
		}{p.shown.Source.of(r.row - 1), text}
		shell = fmt.Sprintf("db.getCollection(%s).replaceOne({_id: %s}, …)", quoted(p.object.Name), r.id)
	}
	if p.elastic() {
		if shell = p.requestFor("POST", ""); !r.adding {
			shell = p.requestFor("PUT", r.id)
		}
		shell += "\n" + text
	} else if !p.mongo() {
		if shell = p.storeRequest("INSERT", "", text); !r.adding {
			shell = p.storeRequest("PUT", r.id, text)
		}
	}
	r.write(change, shell, func(err error) {
		if err != nil {
			r.failure = err.Error()
			done(false)
			return
		}
		r.stop()
		p.refresh()
		done(true)
	})
}

// write sends a change once the user agreed to it where that is needed.
func (r *documentReader) write(change mongoSave, shell string, done func(error)) {
	w, method := r.page.workspace, r.page.method("save")
	r.failure = ""
	w.guardMongo(change.target, "Document browser", shell, func() {
		r.saving = true
		w.background.run(func() func() {
			err := w.core.call(method, change, new(saveReply))
			return func() {
				r.saving = false
				done(err)
			}
		})
	})
}

func (r *documentReader) remove(row int) {
	p := r.page
	id := p.shown.IDs[row]
	source := p.shown.Source.of(row)
	about, shell := p.about(id)
	p.workspace.mongo.question.ask(mongoQuestion{
		title: "Dangerous Operation", action: "Delete",
		message: "This action permanently deletes data and cannot be undone.",
		detail:  about,
		agreed: func() {
			change := mongoSave{target: p.at, Name: p.object.Name, Kind: "grid", Confirmed: true,
				Changes: mongoChanges{mongoSource: source, Collection: p.object.Name, Columns: p.shown.Columns, Cells: []mongoCellDraft{}, Deleted: []int{0}, Added: []mongoAddition{}}}
			r.write(change, shell, func(err error) {
				if err != nil {
					p.workspace.reportOperation(err)
					return
				}
				if r.id == id {
					r.close()
				}
				p.refresh()
			})
		},
	})
}

func (r *documentReader) declare() {
	p := r.page
	pane := &p.rows.results
	ui.Row().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().Width(r.split.Pos).Shrink(0).FillHeight().Children(func() {
			switch {
			case p.shown == nil && pane.loading:
				declareNotice(tr("Loading..."), mutedInk, true)
			case p.shown == nil || len(p.shown.IDs) == 0:
				emptyNote("Empty collection", 32)
			default:
				ui.List(&r.list, len(p.shown.IDs), r.declareRow).Label(tr("Documents")).FillWidth().Basis(0).Grow(1)
				if row := r.list.Selected(); r.list.Changed() && row >= 0 && row+1 != r.row && !r.editing {
					ui.After(func() { r.open(row) })
				}
			}
		})
		ui.SplitterBase(&r.split).Mins(120, 240).Label(tr("Resize the list of documents")).SplitterThickness(7).Draw(func(d *ui.DrawContext) {
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 1, Height: d.Rect.Height}, hairline)
		})
		ui.Column().Basis(0).Grow(1).FillHeight().Children(func() {
			if r.row == 0 && !r.editing {
				declareNotice(tr("Select a document"), mutedInk, false)
			} else {
				r.declareHeading()
				if r.editing {
					r.declareEditor()
				} else {
					ui.Column().FillWidth().Basis(0).Grow(1).PadY(8).Background(barFill).Children(func() {
						r.find.over(&r.view.sqlView, func() ui.Box { return r.view.declare("Document", r.text.Shown).FillWidth().Basis(0).Grow(1) })
						r.view.view.Snapshot.LineNumbers = false
					})
				}
			}
			if failure := cmp.Or(r.failure, p.problem, pane.err); failure != "" {
				ui.Column().FillWidth().Shrink(0).PadX(12).PadY(8).Background(danger.WithAlpha(0.05)).Children(func() {
					ui.Wrap(failure).FontSize(12).LineHeight(16).Color(danger).FillWidth()
				})
			}
		})
	})
}

func (r *documentReader) declareRow(listed ui.ListRow) {
	p, row := r.page, listed.Index
	element := listed.Element.FillWidth().Height(33).PadX(12).Gap(8).Items(ui.Center)
	if r.row == row+1 {
		element.Background(accent)
	} else {
		element.Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.5)))
	}
	hovered := element.State().Hovered
	element.DrawOver(drawLowerEdge).Children(func() {
		ui.Text(p.shown.Previews[row]).FontSize(12).Mono().Color(ink).Ellipsis().Basis(0).Grow(1)
		if p.writable() && !r.editing {
			// Always there, as a press on it ends the hover of the row, and only seen on the row pointed at.
			bin := ui.ButtonBase(tr("Delete document")).Size(20, 20).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook())
			color := ui.Color{}
			if state := bin.State(); hovered || state.Hovered || state.Pressed || state.FocusVisible {
				color = danger
			}
			if bin.Children(func() { ui.Icon(lucide.Trash2).Size(12, 12).Color(color) }).Clicked() {
				ui.After(func() { r.remove(row) })
			}
		}
	})
	if element.Clicked() && !r.editing {
		ui.After(func() { r.open(row) })
	}
}

// declareHeading names the document and has its commands.
func (r *documentReader) declareHeading() {
	id := r.id
	if r.adding {
		id = tr("New")
	}
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(16).Gap(8).Items(ui.Center).Background(barFill).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().Height(20).MaxWidthPercent(50).PadX(8).Radius(4).Items(ui.Center).Background(muted).Children(func() {
			ui.Text(id).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
		})
		ui.Spacer()
		if !r.editing {
			if glyphButton("Copy", 24, lucide.Copy, 14).Clicked() {
				r.page.workspace.copyText(r.text.Edited)
			}
			if r.page.writable() && plainAction("Edit", true) {
				r.edit()
			}
			return
		}
		ui.Row().Height(22).Shrink(0).MarginRight(4).Radius(6).Border(1, hairline).Clip().Children(func() {
			for i, label := range []string{"JSON", "Fields"} {
				button := ui.ButtonBase(tr(label)).FillHeight().PadX(8).Center().Disabled(r.saving).Hover(ui.Look{}.Background(accent))
				if r.fields.on == (i == 1) {
					button.Background(accent)
				}
				if button.Children(func() { ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium) }).Clicked() {
					ui.After(func() { r.byFields(i == 1) })
				}
			}
		})
		if r.fields.on && resultButton("Add Field", lucide.Plus, ink).Disabled(r.saving).Clicked() {
			r.fields.add(nil)
		}
		if plainAction("Discard", !r.saving) {
			if r.adding {
				r.close()
			} else {
				r.stop()
			}
		}
		if primaryAction("Save", lucide.Save, !r.saving) {
			ui.After(func() { r.save(func(bool) {}) })
		}
	})
	if r.editing && !r.adding && !r.fields.on {
		ui.Row().FillWidth().Height(26).Shrink(0).PadX(16).Items(ui.Center).Background(barFill).DrawOver(drawLowerEdge).Children(func() {
			ui.Text(tr("JSON save replaces the whole document. Changing _id creates a new document and deletes the old one.")).FontSize(11).Color(mutedInk).Ellipsis()
		})
	}
}

// askToRemove asks before a field goes, as the web client does.
func (r *documentReader) askToRemove() {
	field, from := r.fields.doomed, r.fields.from
	if field == nil {
		return
	}
	r.fields.doomed = nil
	detail := trf("Field: %s", firstText(strings.TrimSpace(field.Name), tr("Field")))
	if from != nil && from.Kind == listPart {
		detail = trf("Array item index: %d", slices.Index(from.Fields, field))
	}
	r.page.workspace.mongo.question.ask(mongoQuestion{
		title: "Dangerous Operation", action: "Delete Field", message: "This delete operation may be irreversible. Continue?", detail: detail,
		agreed: func() { r.fields.remove(field, from) },
	})
}

// primaryAction is the filled button of a bar.
func primaryAction(label string, icon gfx.Icon, on bool) bool {
	fill := primaryInk
	if !on {
		fill.Alpha = 0.5
	}
	return ui.ButtonBase(tr(label)).Height(22).Shrink(0).PadX(8).Gap(4).Radius(6).Items(ui.Center).Background(fill).Disabled(!on).Children(func() {
		ui.Icon(icon).Size(12, 12).Color(onPrimary)
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(onPrimary)
	}).Clicked()
}

// plainAction is a command of a document that has no icon.
func plainAction(label string, on bool) bool {
	return ui.ButtonBase(tr(label)).Height(24).Shrink(0).PadX(10).Radius(6).Center().Disabled(!on).Hover(ui.Look{}.Background(accent)).
		Children(func() { ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(faint(ink, on)) }).Clicked()
}

func (r *documentReader) declareEditor() {
	if r.fields.on {
		ui.Column().FillWidth().Basis(0).Grow(1).Background(barFill).Children(func() { r.fields.declare(r.saving) })
		r.askToRemove()
		return
	}
	ui.Column().FillWidth().Basis(0).Grow(1).Pad(8).Background(barFill).Children(func() {
		r.find.declareFind(&r.editor.view, r.editor.view.Document, !r.saving)
		box := r.find.keyboard(r.editor.declare("Document", r.saving))
		if box.Shortcut(ui.Primary, "s") {
			ui.After(func() { r.save(func(bool) {}) })
		}
	})
}

// jsonEditor edits a document as JSON. It must stay where it is once it is declared.
type jsonEditor struct {
	given string // the text it started with
	view  codeeditor.Editor
	input window.TextInput
	style components.CodeEditorStyle
	folds jsonFolding
}

func (e *jsonEditor) set(text string) {
	document := textedit.NewEditor(text)
	document.SetSelection(textedit.Range{})
	document.SetCode(textedit.CodeOptions{TabWidth: 2, AutoIndent: true, AutoClose: prefs.AutoClose})
	e.view.Document = document
	e.given = document.String()
}

func (e *jsonEditor) text() string {
	if e.view.Document == nil {
		return ""
	}
	return e.view.Document.String()
}

func (e *jsonEditor) key(event gfx.KeyEvent) gfx.EventResult {
	if event.Release || event.Key.IsModifier() {
		return gfx.EventResult{}
	}
	document := e.view.Document
	if command, ok := components.CodeEditorCommandForKey(event); ok && !e.view.Snapshot.ReadOnly {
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

func (e *jsonEditor) declare(label string, busy bool) ui.Box {
	if e.view.Snapshot.Style == nil {
		e.view.Key = e.key
		e.view.Pointer = func(event gfx.PointerEvent) gfx.EventResult { return e.folds.press(&e.view, event) }
		e.input.OnEvent = func(event window.TextEvent) (window.TextState, error) {
			event.Apply(e.view.Document)
			return app.TextStateOf(e.view.Document), nil
		}
		e.view.Text = func(window.TextInputContext) *window.TextInput {
			e.input.State = app.TextStateOf(e.view.Document)
			return &e.input
		}
		e.view.Snapshot = components.CodeEditorSnapshot{
			Style: &e.style, Gutter: &jsonGutter, TabWidth: 2, LineNumbers: true, FoldGutter: true, MatchBrackets: true, ShowCaret: true, CurrentLine: true,
			HighlightLine: highlightJSON, ScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown,
		}
	}
	e.style = codeStyle
	e.view.Snapshot.FontSize, e.view.Snapshot.CaretColor, e.view.Snapshot.ReadOnly = prefs.FontSize, caretInk, busy
	box := codeeditor.View(label, &e.view).FillWidth().Basis(0).Grow(1)
	e.folds.present(&e.view, e.view.Document)
	return box
}

// pageText is the page of documents as JSON.
type pageText struct {
	of   *mongoDocuments
	text string
	view jsonView
	find textFind
}

// mostPageText is how much of it is shown; it can be copied as a whole.
const mostPageText = 256 << 10

func (t *pageText) declare(p *documentsPage) {
	if t.of != p.shown {
		t.of, t.text = p.shown, ""
		if p.shown != nil {
			t.read(p, p.shown)
		}
	}
	switch {
	case p.rows.results.err != "":
		p.rows.results.declareError(p.rows.results.err)
	case p.shown == nil || t.text == "":
		declareNotice(tr("Loading..."), mutedInk, true)
	case t.text == "[]":
		declareNotice(tr("Empty collection"), mutedInk, false)
	default:
		shown := t.text
		if len(shown) > mostPageText {
			shown = shown[:mostPageText]
		}
		t.find.over(&t.view.sqlView, func() ui.Box { return t.view.declare("Page of documents", shown).FillWidth().Basis(0).Grow(1) })
		if len(shown) < len(t.text) {
			rule()
			ui.Row().FillWidth().Height(24).Shrink(0).PadX(12).Items(ui.Center).Children(func() {
				ui.Text(trf("Only the first %d characters are shown. Copy JSON has all of it.", mostPageText)).FontSize(12).Color(mutedInk)
			})
		}
	}
}

func (t *pageText) read(p *documentsPage, documents *mongoDocuments) {
	w, method := p.workspace, p.method("json")
	w.background.run(func() func() {
		var text string
		err := w.core.call(method, documents.Source, &text)
		return func() {
			if t.of != documents {
				return
			}
			if err != nil {
				w.report(err)
				return
			}
			t.text = text
		}
	})
}

func (t *pageText) copy(p *documentsPage) { p.workspace.copyText(t.text) }
