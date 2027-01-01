package main

import (
	"regexp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/window"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// completionList is the list of completions under the word that is being typed.
type completionList struct {
	active   bool // also while there is nothing to show yet
	asks     int  // tells the last question to the MongoDB script from ones before it
	items    []completion
	prefix   string
	start    int // where the word starts that a completion replaces
	selected int
	top      int // the first row in view
	version  int // of the metadata the items were made from
	origin   gfx.Point
	handlers ui.Handlers
	draw     func(*ui.DrawContext)
	painted  gfx.Rect
	// placeholders are the ones after the selected one in what was accepted last.
	placeholders []string
}

func (e *sqlEditor) closeCompletion() {
	e.completion.active, e.completion.items = false, nil
	e.completion.asks++
}

// editMark is the text before an edit and where the edit starts in it.
type editMark struct {
	text string
	from int
}

func (e *sqlEditor) beforeEdit() editMark {
	return editMark{e.text(), e.selection().Start}
}

// afterEdit opens, narrows or closes the list for what was typed.
func (e *sqlEditor) afterEdit(before editMark, event window.TextEvent) {
	if e.shell() || e.completesRequest() {
		e.afterShellEdit(before, event)
		return
	}
	if e.tab != nil && e.tab.speaksRedis() {
		e.afterRedisEdit(before, event)
		return
	}
	list := &e.completion
	deleted := event.Kind == window.TextCommandEvent && event.Command == window.TextDeleteBackward
	if event.Kind != window.TextInsert && !deleted || e.text() == before.text {
		if event.Kind != window.TextSetMarked {
			e.closeCompletion()
		}
		return
	}
	if deleted && (!list.active || e.caret() <= list.start) {
		e.closeCompletion()
		return
	}
	if !deleted && !e.opensCompletion(event.Text) {
		e.closeCompletion()
		return
	}
	e.suggest(before)
}

// opensCompletion reports whether completions come up by themselves after typed.
func (e *sqlEditor) opensCompletion(typed string) bool {
	runes := []rune(typed)
	if len(runes) == 0 {
		return false
	}
	if place, ok := e.languagePlace(); ok {
		return place != nil && place.opens
	}
	last := runes[len(runes)-1]
	if isWordStart(last) || last == '.' {
		return true
	}
	sql, caret := e.text(), e.caret()
	if last != ' ' && last != '(' && last != ',' || caret < len(sql) && isWordStart(rune(sql[caret])) {
		return e.completion.active && last >= '0' && last <= '9'
	}
	context, ok := readContext(e.dialect, sql, caret)
	if !ok {
		return false
	}
	switch last {
	case '(':
		return context.position == insertPosition
	case ',':
		return context.position == tablePosition
	}
	if context.previous == "," {
		return context.position == tablePosition || context.position == updatePosition
	}
	return slices.Contains([]string{"FROM", "JOIN", "WHERE", "ON", "SET"}, context.previous)
}

func (e *sqlEditor) startCompletion() {
	if e.shell() || e.completesRequest() {
		e.suggestShell(true, false)
		return
	}
	if e.tab != nil && e.tab.speaksRedis() {
		e.suggestRedis(true)
		return
	}
	e.suggest(e.beforeEdit())
}

// suggest makes the list for the place of the caret. The text up to where the edit
// started is as it was painted last, so the list is placed from there.
func (e *sqlEditor) suggest(before editMark) {
	list := &e.completion
	place, other := e.languagePlace()
	var context sqlContext
	if ok := place != nil; ok {
		context.start, context.prefix = place.typed.Start, place.word
	} else if !other {
		context, ok = readContext(e.dialect, e.text(), e.caret())
		other = !ok
	}
	if place == nil && other {
		e.closeCompletion()
		return
	}
	if !list.active || list.start != context.start {
		anchor := min(before.from, context.start)
		bounds, _ := e.view.Code.OffsetBounds(anchor)
		list.origin = gfx.Point{X: bounds.X + float32(textCells(e.text()[anchor:context.start]))*e.cell, Y: bounds.Y + prefs.codeTextBottom()}
	}
	list.active, list.start, list.prefix = true, context.start, context.prefix
	list.selected, list.top = 0, 0
	if place != nil {
		e.fillLanguage(place)
		return
	}
	e.fillCompletion(context)
}

func (e *sqlEditor) fillCompletion(context sqlContext) {
	w := e.tab.workspace
	s := suggester{workspace: w, at: e.tab.at, dialect: e.dialect, lowerCase: prefs.lowerCase(), context: context, index: w.metadata.database(w, e.tab.at)}
	e.completion.items, e.completion.version = s.suggest(), w.metadata.version
}

// completionKey takes the keys of an open list.
func (e *sqlEditor) completionKey(event gfx.KeyEvent) bool {
	list := &e.completion
	if len(list.items) == 0 {
		return false
	}
	keys, _ := parseChord(chordOf(event))
	is := func(id shortcutID) bool { c, bound := boundChords[id]; return bound && c == keys }
	switch {
	case is("previousCompletion") || event.Modifiers == 0 && event.Key == gfx.KeyUp:
		list.move(-1, true)
	case is("nextCompletion") || event.Modifiers == 0 && event.Key == gfx.KeyDown:
		list.move(1, true)
	case is("acceptCompletion") && !(prefs.SnippetKey == "space" && list.items[list.selected].kind == snippetCompletion):
		e.accept(list.items[list.selected])
	case event.Modifiers != 0:
		return false
	case event.Key == gfx.KeyPageUp:
		list.move(-completionRows, false)
	case event.Key == gfx.KeyPageDown:
		list.move(completionRows, false)
	case event.Key == gfx.KeyEnter:
		e.accept(list.items[list.selected])
	case event.Key == gfx.KeyEscape:
		e.closeCompletion()
	default:
		e.closeCompletion()
		return false
	}
	return true
}

// move changes the selected row. A single step goes round at the ends.
func (list *completionList) move(by int, round bool) {
	count := len(list.items)
	if to := list.selected + by; round {
		list.selected = (to + count) % count
	} else {
		list.selected = max(0, min(to, count-1))
	}
	list.top = max(min(list.top, list.selected), list.selected-completionRows+1)
}

var placeholder = regexp.MustCompile(`\$\{(?:\d+:)?([^}]*)\}`)

// accept puts a completion in place of what was typed. The first of the places to fill
// in is selected, and Tab goes to the next.
func (e *sqlEditor) accept(item completion) {
	start, end := e.completion.start, e.caret()+item.over
	insert := item.apply
	if !prefs.SpaceAfterCompletion && !e.shell() && !e.completesRequest() {
		insert = strings.TrimSuffix(insert, " ")
	}
	if strings.HasSuffix(insert, " ") && end < len(e.text()) && e.text()[end] == ' ' {
		insert = insert[:len(insert)-1]
	}
	if strings.HasSuffix(insert, ")") && end < len(e.text()) && e.text()[end] == '(' {
		insert = insert[:strings.IndexByte(insert, '(')]
	}
	first := placeholder.FindStringSubmatchIndex(insert)
	e.completion.placeholders = nil
	for _, match := range placeholder.FindAllStringSubmatch(insert, -1) {
		e.completion.placeholders = append(e.completion.placeholders, match[1])
	}
	plain := placeholder.ReplaceAllString(insert, "$1")
	before := editMark{e.text(), start}
	e.replace(textedit.Span{Start: start, End: end}, plain)
	if first != nil {
		e.completion.placeholders = e.completion.placeholders[1:]
		e.selectBytes(start+first[0], start+first[0]+first[3]-first[2])
	} else {
		e.selectBytes(start+len(plain), start+len(plain))
	}
	e.closeCompletion()
	if e.shell() {
		e.suggestShell(false, true)
	} else if item.more {
		e.suggest(before)
	}
}

// nextPlaceholder selects the next place to fill in of the completion that was accepted.
func (e *sqlEditor) nextPlaceholder() bool {
	if len(e.completion.placeholders) == 0 {
		return false
	}
	next := e.completion.placeholders[0]
	e.completion.placeholders = e.completion.placeholders[1:]
	at := strings.Index(e.text()[e.caret():], next)
	if at < 0 {
		e.completion.placeholders = nil
		return false
	}
	at += e.caret()
	e.selectBytes(at, at+len(next))
	return true
}

const (
	completionRows      = 10
	completionRowHeight = 28
	completionLabelMin  = 62.6
)

// popupCell is the width of a character of SQL at another size than the editor's.
func (e *sqlEditor) popupCell(size float32) float32 { return e.cell * size / prefs.FontSize }

// declareCompletion shows the list over the page.
func (e *sqlEditor) declareCompletion() {
	list := &e.completion
	if !list.active {
		return
	}
	if metadata := &e.tab.workspace.metadata; metadata.version != list.version && !e.shell() && !e.completesRequest() && !e.tab.speaksRedis() {
		// What was being read has arrived.
		place, other := e.languagePlace()
		context, ok := sqlContext{}, place != nil
		if place != nil {
			e.fillLanguage(place)
		} else if !other {
			if context, ok = readContext(e.dialect, e.text(), e.caret()); ok {
				e.fillCompletion(context)
			}
		}
		if ok {
			list.selected, list.top = min(list.selected, max(len(list.items)-1, 0)), min(list.top, max(len(list.items)-completionRows, 0))
		}
	}
	if len(list.items) == 0 {
		return
	}
	if list.draw == nil {
		list.draw = e.drawCompletion
		list.handlers = ui.Handlers{Pointer: e.completionPointer, Scroll: e.completionScroll}
	}
	width, cell, detailCell := float32(0), e.popupCell(prefs.popupFont()), e.popupCell(prefs.popupFont()-1)
	for _, item := range list.items {
		width = max(width, max(float32(textCells(item.label))*cell, completionLabelMin)+10+detailWidth(ui.Canvas(), item.detail, detailCell))
	}
	width += 15 + 7.6 + 2*10 + 2*4 + 2
	if len(list.items) > completionRows {
		width += 10 // the scrollbar
	}
	width = max(280, min(width, 760))
	height := float32(min(len(list.items), completionRows)*completionRowHeight + 10)
	text := prefs.codeTextBottom()
	line := gfx.Rect{X: list.origin.X, Y: list.origin.Y - text, Height: text}
	bounds := gfx.Rect{Width: width, Height: height}
	ui.Overlay(ui.OverlaySpec{Band: ui.LayerPaneChrome, Bounds: bounds}).Below(line, 0, ui.Start).Children(func() {
		ui.Control("Completions", &list.handlers).Fill().Draw(list.draw)
	})
}

func (e *sqlEditor) completionPointer(event gfx.PointerEvent) gfx.EventResult {
	list := &e.completion
	if event.Kind == gfx.PointerDown {
		if row := list.top + int((event.Y-list.painted.Y-5)/completionRowHeight); row >= 0 && row < len(list.items) {
			e.accept(list.items[row])
		}
		e.focus = true
	}
	return gfx.EventResult{Handled: true, Repaint: event.Kind == gfx.PointerDown}
}

func (e *sqlEditor) completionScroll(event gfx.ScrollEvent) gfx.EventResult {
	list := &e.completion
	rows := int(event.StepYIn(completionRowHeight, completionRows*completionRowHeight) / completionRowHeight)
	list.top = max(0, min(list.top+rows, len(list.items)-completionRows))
	return gfx.EventResult{Handled: true, Repaint: true}
}

var completionIcons = [...]struct {
	icon  *gfx.Icon
	color ui.Color
}{
	keywordCompletion:  {&EditorCode, ui.RGB(224, 104, 34)},
	snippetCompletion:  {&EditorSnippet, ui.RGB(128, 85, 226)},
	functionCompletion: {&EditorCornerDownRight, ui.RGB(20, 160, 110)},
	schemaCompletion:   {&EditorFolderClosed, ui.RGB(222, 145, 20)},
	tableCompletion:    {&lucide.Table, ui.Color{}},
	columnCompletion:   {&EditorColumn, ui.RGB(65, 110, 220)},
}
