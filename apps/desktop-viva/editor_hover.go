package main

import (
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"
)

func (core *coreSession) ddl(at target, object databaseObject) (string, error) {
	at.Schema = object.Schema
	var ddl string
	err := core.call("table.ddl", objectRequest{target: at, Name: object.Name, Kind: object.treeKind()}, &ddl)
	return ddl, err
}

// treeKind is what the sidebar's tree calls the object.
func (object databaseObject) treeKind() objectKind {
	if object.Kind == "view" || object.Kind == "materialized_view" {
		return objectKind(strings.ToUpper(object.Kind))
	}
	return tableKind
}

// hoverDelay is how long the pointer rests on a name before its card opens.
const hoverDelay = 300 * time.Millisecond

const cardLineHeight = 19.5

// hoverCard tells about the table whose name is under the pointer.
type hoverCard struct {
	word       textedit.Span
	visit      int // counts the words the pointer came to, to drop what is late
	open       bool
	object     databaseObject
	line       gfx.Rect
	ddl        *codeeditor.Editor
	highlight  highlighter
	style      components.CodeEditorStyle
	size       gfx.Size
	handlers   ui.Handlers
	inside     bool
	area, text gfx.Rect // where the card and the editor were last painted
	// away is set while the pointer is on neither the text nor the card, and late once
	// that has lasted a while.
	away, late bool
}

// pointAt follows the pointer over the text, and reports whether the card changed.
func (e *sqlEditor) pointAt(event gfx.PointerEvent) bool {
	card := &e.hover
	if event.Kind != gfx.PointerMove || event.Captured {
		if card.inside && event.Kind == gfx.PointerExit {
			return false
		}
		return card.leave(event.Kind == gfx.PointerExit)
	}
	word, line, ok := e.wordAt(gfx.Point{X: event.X, Y: event.Y})
	if ok && word == card.word {
		return false
	}
	changed := card.leave(false)
	if !ok || len(e.completion.items) > 0 {
		return changed
	}
	card.word, card.line = word, line
	visit := card.visit
	w, sql := e.tab.workspace, e.text()
	var wait func()
	wait = func() {
		w.background.run(func() func() {
			time.Sleep(hoverDelay)
			return func() {
				// The names of the database can still be on their way.
				if card.visit == visit && e.text() == sql && !e.describeWord(visit) {
					wait()
				}
			}
		})
	}
	wait()
	return changed
}

// follow closes the card once the pointer has been away from it and the text for a moment.
// On its way from one to the other it can cross what is between them.
func (card *hoverCard) follow(e *sqlEditor) {
	page := ui.CurrentPage()
	switch {
	case page.PointerOver(card.area) || page.PointerOver(card.text):
		card.away, card.late = false, false
	case card.late:
		card.leave(false)
	case !card.away:
		card.away = true
		visit := card.visit
		e.tab.workspace.background.run(func() func() {
			time.Sleep(hoverDelay)
			return func() { card.late = card.away && card.visit == visit }
		})
	}
}

// leave closes the card. An open one stays when the pointer goes from the text to it.
func (card *hoverCard) leave(toCard bool) bool {
	if toCard && card.open {
		return false
	}
	was := card.open
	card.visit++
	card.open, card.word, card.away, card.late = false, textedit.Span{}, false, false
	return was
}

// wordAt is the word at a point of the window, and where the card about it is placed: at
// the start of the name, which can begin with a schema.
func (e *sqlEditor) wordAt(point gfx.Point) (textedit.Span, gfx.Rect, bool) {
	offset, past, ok := e.view.Code.OffsetWithVirtualAt(point)
	sql := e.text()
	if !ok || past > 0 || offset >= len(sql) {
		return textedit.Span{}, gfx.Rect{}, false
	}
	name := 0 // where the name begins that the word belongs to
	for i, token := range e.highlight.tokens {
		if i == 0 || sql[token.Start] != '.' && sql[token.Start-1] != '.' {
			name = token.Start
		}
		if token.Start <= offset && offset < token.End && (token.kind == wordToken || token.kind == quotedToken) {
			line, _ := e.view.Code.OffsetBounds(name)
			line.Height = prefs.codeTextBottom()
			return textedit.Span{Start: token.Start, End: token.End}, line, true
		}
	}
	return textedit.Span{}, gfx.Rect{}, false
}

// tableAt is the table or view that the word at span names, also by its alias. It reports
// false when the names to look it up in are not read yet.
func (e *sqlEditor) tableAt(span textedit.Span) (*databaseObject, bool) {
	w, sql := e.tab.workspace, e.text()
	name := strings.Trim(sql[span.Start:span.End], "\"`[]")
	s := suggester{workspace: w, at: e.tab.at, dialect: e.dialect, index: w.metadata.database(w, e.tab.at)}
	context, _ := readContext(e.dialect, sql, span.Start)
	schema := ""
	if len(context.qualifier) > 0 {
		schema = context.qualifier[len(context.qualifier)-1]
	}
	for _, table := range context.tables {
		if schema == "" && strings.EqualFold(table.alias, name) {
			schema, name = table.schema, table.name
		}
	}
	object := s.index.table(schema, name, s.preferredSchema())
	return object, object != nil || s.index.reading == 0
}

// describeWord opens the card when the word names a table. It reports false when that
// is not known yet.
func (e *sqlEditor) describeWord(visit int) bool {
	card, w := &e.hover, e.tab.workspace
	object, known := e.tableAt(card.word)
	if object == nil {
		return known
	}
	at, found := e.tab.at, *object
	w.background.run(func() func() {
		ddl, err := w.core.ddl(at, found)
		return func() {
			if card.visit == visit && err == nil {
				card.show(e, found, ddl)
			}
		}
	})
	return true
}

func (card *hoverCard) show(e *sqlEditor, object databaseObject, ddl string) {
	card.object, card.open = object, true
	ddl = strings.TrimSpace(ddl)
	card.highlight.update(e.dialect, ddl)
	card.ddl = codeeditor.New(textedit.NewEditor(ddl))
	card.ddl.Snapshot = components.CodeEditorSnapshot{
		Style: &card.style, Gutter: &components.CodeEditorGutter{}, FontSize: 13, ReadOnly: true,
		HighlightLine: card.highlight.line, ScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown,
	}
	card.ddl.Document.SetSelection(textedit.Range{})
	longest, lines := 0, 0
	for line := range strings.SplitSeq(ddl, "\n") {
		longest, lines = max(longest, textCells(line)), lines+1
	}
	head := float32(76)
	if object.Comment != "" {
		head += 16
	}
	card.size = gfx.Size{
		Width:  max(320, min(float32(longest+1)*e.cell+36, 902)),
		Height: min(head+float32(lines)*cardLineHeight+10, 380),
	}
}

func (e *sqlEditor) declareHover(text ui.Box) {
	card := &e.hover
	text.DrawOver(func(d *ui.DrawContext) { card.text = d.Rect })
	if card.open {
		_ = text.State().Hovered // has the page painted when that changes
		card.follow(e)
	}
	if !card.open {
		return
	}
	card.style = codeStyle
	card.style.ScrollPastEnd, card.style.GutterBorder, card.style.TextInset = false, ui.Color{}, 0
	card.style.LineHeight, card.style.Background = cardLineHeight, raised
	if card.handlers.Pointer == nil {
		card.handlers.Pointer = func(event gfx.PointerEvent) gfx.EventResult {
			card.inside = event.Kind != gfx.PointerExit
			if !card.inside {
				card.leave(false)
			}
			return gfx.EventResult{Repaint: !card.inside}
		}
	}
	overlay := ui.Overlay(ui.OverlaySpec{Band: ui.LayerPaneChrome, Bounds: gfx.Rect{Width: card.size.Width, Height: card.size.Height}})
	overlay.Below(card.line, 0, ui.Start).Children(func() {
		ui.Stack().Fill().Children(func() {
			ui.Control("Table", &card.handlers).Fill()
			ui.Column().Fill().PadX(13).PadY(9).Background(raised).Radius(6).Border(1, popupBorder).Shadow(gfx.ShadowMD).Draw(func(d *ui.DrawContext) { card.area = d.Rect }).Children(func() {
				ui.Row().FillWidth().Height(18).Items(ui.Center).Children(func() {
					ui.Text(card.object.Name).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
					ui.Spacer()
					pin := ui.ButtonBase(tr("Pin table preview")).PadX(6).Height(18).Radius(4).Border(1, hairline).Center().MarginRight(6).Hover(ui.Look{}.Background(muted))
					pin.Children(func() { ui.Text(tr("Pin table preview")).FontSize(11).Color(mutedInk) })
					if pin.Clicked() {
						object, ddl := card.object, card.ddl.Document.String()
						ui.After(func() {
							card.leave(false)
							e.openPeek(object, ddl)
						})
					}
					copyButton := ui.ButtonBase(tr("Copy DDL")).PadX(6).Height(18).Radius(4).Border(1, hairline).Center().Hover(ui.Look{}.Background(muted))
					copyButton.Children(func() { ui.Text(tr("Copy DDL")).FontSize(11).Color(mutedInk) })
					if copyButton.Clicked() {
						_ = app.SetClipboardText(card.ddl.Document.String())
					}
				})
				where := card.object.Kind
				if card.object.Schema != "" {
					where += trf(" in %s", card.object.Schema)
				}
				ui.Text(where).FontSize(12).Color(mutedInk)
				if card.object.Comment != "" {
					ui.Text(card.object.Comment).FontSize(12).Color(mutedInk).Ellipsis()
				}
				ui.Row().FillWidth().Height(1).Shrink(0).MarginSides(8, 0, 6, 0).Background(hairline)
				codeeditor.View("DDL", card.ddl).FillWidth().Basis(0).Grow(1)
			})
		})
	})
}
