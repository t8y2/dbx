package main

import (
	"slices"
	"strings"
	"unicode/utf16"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// documentField is the field for the filter or the sort of a collection, a document as the
// shell writes it, with the list of what can be typed.
type documentField struct {
	page  *documentsPage
	name  string
	input ui.Field
	seen  string // the text the list was made for
	caret int

	items    []documentChoice
	selected int
	first    int // the first of the items that shows
	asks     int // tells the reply of the last question from one it replaced

	history bool // the list of earlier filters is open
	bounds  gfx.Rect
	focused bool
	focus   bool
	keys    func(gfx.KeyEvent) gfx.EventResult
	list    ui.Handlers
	listed  gfx.Rect
}

// documentChoice is one of the list, with the whole text it leaves and what is selected then.
type documentChoice struct {
	Label  string `json:"label"`
	Detail string `json:"detail"`
	Type   string `json:"type"`
	Text   string `json:"text"`
	From   int    `json:"from"`
	To     int    `json:"to"`
	Same   bool   `json:"same"` // it changes nothing
}

func (f *documentField) init(page *documentsPage, name string) {
	f.page, f.name = page, name
	f.keys, f.list = f.key, ui.Handlers{Pointer: f.listPointer, Scroll: f.listScroll}
	f.set("{}")
}

func (f *documentField) text() string { return strings.TrimSpace(f.input.Text()) }

func (f *documentField) blank() bool { return f.text() == "" || f.text() == "{}" }

func (f *documentField) set(text string) {
	f.input.SetText(text)
	f.dismiss()
	f.seen, f.caret = text, f.position()
}

func (f *documentField) scope() string {
	object := f.page.object
	return strings.Join([]string{"mongo " + f.name, object.ConnectionID, object.Database, object.Name}, "\x01")
}

// position is where the caret is, in characters.
func (f *documentField) position() int {
	if editor := f.input.GetEditor(); editor != nil {
		return editor.Caret()
	}
	return 0
}

func (f *documentField) dismiss() { f.items, f.asks = nil, f.asks+1 }

// follow suggests after something was typed. The first letter in an empty field gets braces
// around it: a name is only one in a document.
func (f *documentField) follow() {
	text, caret := f.input.Text(), f.position()
	if text == f.seen {
		if caret != f.caret { // the list was for another place
			f.dismiss()
			f.caret = caret
		}
		return
	}
	before := f.seen
	f.seen, f.caret = text, caret
	if !f.focused {
		return
	}
	if letters := []rune(text); before == "" && len(letters) == 1 && startsName(letters[0]) {
		f.write("{"+text+"}", 2, 2)
	} else if prefs.AutoClose {
		if closed, from, to, ok := closeTyped([]rune(before), letters, caret); ok {
			f.write(closed, from, to)
		}
	}
	f.suggest(false)
}

func startsName(r rune) bool {
	return strings.ContainsRune(`$_"'`, r) || r >= '0' && r <= '9' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r > 0x7f
}

// closeTyped follows the editor of the web client for a bracket or a quote that was just
// typed or taken away, and gives the text that is to be there with what is selected in it.
// What is typed over a selection goes around it, a bracket that opens gets the one that
// closes it, one that is there already is typed over, and an empty pair goes together.
func closeTyped(was, now []rune, caret int) (string, int, int, bool) {
	join := func(parts ...[]rune) string { return string(slices.Concat(parts...)) }
	if len(was) == len(now)+1 && caret < len(now) && slices.Equal(slices.Insert(slices.Clone(now), caret, was[caret]), was) {
		if closing(was[caret]) == now[caret] && !inQuotes(now[:caret]) {
			return join(now[:caret], now[caret+1:]), caret, caret, true
		}
		return "", 0, 0, false
	}
	if caret < 1 || caret > len(now) || len(was) < len(now)-1 || !slices.Equal(was[:caret-1], now[:caret-1]) || !slices.Equal(was[len(was)-len(now)+caret:], now[caret:]) {
		return "", 0, 0, false
	}
	typed, rest := now[caret-1], now[caret:]
	over := was[caret-1 : len(was)-len(rest)]
	closer := closing(typed)
	quoted := inQuotes(now[:caret-1])
	switch quote := typed == '"' || typed == '\''; {
	case len(over) > 0 && closer != 0:
		return join(now[:caret], over, []rune{closer}, rest), caret, caret + len(over), true
	case len(over) > 0:
		return "", 0, 0, false
	case len(rest) > 0 && rest[0] == typed && (quote && quoted || strings.ContainsRune(")]}", typed) && !quoted && balanced(was, typed)):
		return join(now[:caret], rest[1:]), caret, caret, true
	case closer == 0 || quoted || len(rest) > 0 && !strings.ContainsRune(" )]},:\"'\t\n", rest[0]):
		return "", 0, 0, false
	case quote && caret > 1 && startsName(now[caret-2]):
		return "", 0, 0, false
	}
	return join(now[:caret], []rune{closer}, rest), caret, caret, true
}

// closing is what ends what a letter begins, or 0.
func closing(r rune) rune {
	switch r {
	case '{':
		return '}'
	case '[':
		return ']'
	case '(':
		return ')'
	case '"', '\'':
		return r
	}
	return 0
}

// inQuotes reports whether what follows a text is part of a string that begins in it.
func inQuotes(text []rune) bool {
	quote := rune(0)
	for i := 0; i < len(text); i++ {
		switch r := text[i]; {
		case quote != 0 && r == '\\':
			i++
		case r == quote:
			quote = 0
		case quote == 0 && (r == '"' || r == '\''):
			quote = r
		}
	}
	return quote != 0
}

// balanced reports whether as many brackets of a kind open as close.
func balanced(text []rune, closer rune) bool {
	open := map[rune]rune{'}': '{', ']': '[', ')': '('}[closer]
	depth := 0
	for _, r := range text {
		if r == open {
			depth++
		} else if r == closer {
			depth--
		}
	}
	return depth == 0
}

func (f *documentField) write(text string, from, to int) {
	f.input.SetText(text)
	f.input.Select(from, to)
	f.seen, f.caret = text, to
}

// suggest asks what can be typed at the caret. asked is set when the user wants to know, and
// not because of something typed.
func (f *documentField) suggest(asked bool) {
	editor := f.input.GetEditor()
	if editor == nil || !f.page.mongo() { // the web client only suggests for MongoDB
		return
	}
	text, selection := f.input.Text(), editor.Selection()
	units := func(characters int) int { return len(utf16.Encode([]rune(text)[:characters])) }
	kind := map[string]string{"find": "filter", "sort": "sort"}[f.name]
	request := map[string]any{
		"text": text, "cursor": units(selection.Start), "end": units(selection.End), "kind": kind, "fields": f.page.known(), "asked": asked,
	}
	f.asks++
	asks, core := f.asks, f.page.workspace.core
	f.page.workspace.background.run(func() func() {
		var reply struct{ Items []documentChoice }
		err := core.call("mongo.complete", request, &reply)
		return func() {
			if err == nil && f.asks == asks && f.focused {
				f.items, f.selected, f.first, f.history = reply.Items, 0, 0, false
			}
		}
	})
}

const documentChoices = 10 // that show at once

func (f *documentField) move(by int) {
	f.selected = min(max(f.selected+by, 0), len(f.items)-1)
	f.first = min(max(f.first, f.selected-documentChoices+1), f.selected)
}

func (f *documentField) accept(index int) {
	choice := f.items[index]
	letters := utf16.Encode([]rune(choice.Text))
	characters := func(units int) int { return len(utf16.Decode(letters[:min(units, len(letters))])) }
	f.write(choice.Text, characters(choice.From), characters(choice.To))
	f.dismiss()
	f.focus = true
	f.suggest(true)
}

func (f *documentField) key(event gfx.KeyEvent) gfx.EventResult {
	if event.Release {
		return gfx.EventResult{}
	}
	handled, open := gfx.EventResult{Handled: true, Repaint: true}, len(f.items) > 0
	switch {
	case event.Key == gfx.KeySpace && event.Modifiers == ui.Primary:
		f.suggest(true)
	case event.Key == gfx.KeyEscape && (open || f.history):
		f.dismiss()
		f.history = false
	case event.Key == gfx.KeyDown && open:
		f.move(1)
	case event.Key == gfx.KeyUp && open:
		f.move(-1)
	case event.Key == gfx.KeyTab && event.Modifiers == 0 && open:
		f.accept(f.selected)
	case event.Key == gfx.KeyEnter && (event.Modifiers == 0 || event.Modifiers == ui.Primary): // and with Shift for a new line
		f.enter()
	default:
		return gfx.EventResult{}
	}
	return handled
}

// enter takes the choice from the list, and otherwise applies the conditions.
func (f *documentField) enter() {
	if len(f.items) > 0 && !f.items[f.selected].Same {
		f.accept(f.selected)
		return
	}
	f.dismiss()
	f.page.apply()
}

// format lays the document out as the core reads it.
func (f *documentField) format() {
	w, text := f.page.workspace, f.input.Text()
	w.background.run(func() func() {
		var formatted string
		err := w.core.call(f.page.method("format"), map[string]string{"text": text, "kind": f.page.store()}, &formatted)
		return func() {
			if err != nil {
				w.report(err)
			} else if f.input.Text() == text {
				f.set(formatted)
			}
		}
	})
}

const (
	conditionLine  = 20
	conditionLines = 11 // that show at once
)

// height is that of the lines the text takes, up to where it scrolls.
func (f *documentField) height() float32 {
	cell, _ := ui.Canvas().CellSize(12)
	return float32(min(wrappedLines(f.input.Text(), int(f.bounds.Width/cell)), conditionLines)) * conditionLine
}

// wrappedLines counts the lines of a text that is wrapped between words, and in a word that
// is longer than a line.
func wrappedLines(text string, columns int) int {
	lines := 0
	for line := range strings.SplitSeq(text, "\n") {
		lines++
		used := 0
		for word := range strings.SplitAfterSeq(line, " ") {
			width := textUnits(strings.TrimSuffix(word, " "))
			if columns > 0 && used > 0 && used+width > columns {
				lines, used = lines+1, 0
			}
			for columns > 0 && width > columns {
				lines, width = lines+1, width-columns
			}
			used += width + 1
		}
	}
	return lines
}

func (f *documentField) declare(before func()) {
	f.follow()
	label := whereInk
	if f.name == "sort" {
		label = orderInk
	} else if !f.page.filters {
		label = mutedInk
	}
	ui.Key(f.name)
	name, sort := f.page.conditionNames()
	if f.name == "sort" {
		name = sort
	}
	beside := func() ui.Box { return ui.Row().Height(conditionLine).Shrink(0).Gap(4).Items(ui.Center) }
	ui.Row().Fill().PadX(8).PadTop(5).Gap(4).Items(ui.Start).Children(func() {
		beside().Children(func() {
			if before != nil {
				before()
			}
			ui.Text(name).FontSize(12).Weight(gfx.WeightMedium).Color(label)
		})
		field := ui.TextArea(&f.input, name, "{}").Basis(0).Grow(1).Height(f.height()).Pad(0).Border(0, ui.Color{}).Radius(0).Background(ui.Color{}).
			FontSize(12).LineHeight(conditionLine).Mono().EnterRouting(true).OnKey(f.keys).DrawOver(func(d *ui.DrawContext) {
			if f.bounds.Width != d.Rect.Width {
				d.Canvas.RequestFrame() // its lines wrap elsewhere now
			}
			f.bounds = d.Rect
		})
		if f.focus {
			f.focus = false
			ui.Canvas().RequestFocus(field.N().ID)
		}
		if focused := f.input.HasEditFocus(); focused != f.focused {
			f.focused = focused
			switch {
			case focused && f.input.Text() == "{}": // a letter typed now is the first
				f.write("", 0, 0)
			case !focused:
				f.dismiss()
				if f.text() == "" {
					f.set("{}")
				}
			}
			ui.Canvas().RequestFrame()
		}
		beside().Children(func() {
			if f.name == "find" {
				f.declareHistory()
			}
			if f.blank() {
				return
			}
			if smallIcon(trf("Format JSON of %s", name), lucide.Braces) {
				f.format()
			}
			if smallIcon(trf("Clear %s", name), lucide.X) {
				f.set("{}")
				f.page.apply()
			}
		})
	})
	f.declareList()
}

func (f *documentField) declareHistory() {
	button := ui.ButtonBase(tr("Filter history")).Size(20, 20).Shrink(0).Center().Tooltip(tr("Filter history"))
	button.Children(func() { ui.Icon(ChevronDown).Size(12, 12).Color(mutedInk) })
	if button.Clicked() {
		f.history = !f.history
		f.dismiss()
	}
	ui.Menu(button, &f.history, func(menu *ui.MenuItems) {
		menu.RowHeight(28)
		menu.FontSize(12)
		entries := f.page.workspace.conditions.matching(f.scope(), "")
		if len(entries) == 0 {
			menu.Label(tr("No history yet"))
		}
		for _, entry := range entries {
			if menu.Item(fitMono(entry, 48)).Clicked() {
				f.set(entry)
				f.page.filters = true
				ui.After(f.page.apply)
			}
		}
	})
}

const documentChoiceHeight = 24

var choiceGlyphs = map[string]string{"column": "#", "function": "ƒ", "keyword": "$", "snippet": "{}", "table": "▤"}

func (f *documentField) declareList() {
	if len(f.items) == 0 || !f.focused && !f.focus {
		return
	}
	longest := 0
	for _, item := range f.items {
		longest = max(longest, textUnits(item.Label))
	}
	width := min(max(f.bounds.Width, 160+float32(longest)*7.5), 600)
	rows := min(len(f.items), documentChoices)
	spec := ui.OverlaySpec{Band: ui.LayerPaneChrome, Bounds: gfx.Rect{Width: width, Height: float32(rows)*documentChoiceHeight + 10}}
	ui.Overlay(spec).Below(f.bounds, 2, ui.Start).Children(func() {
		ui.Control("Suggestions for "+f.name, &f.list).Fill().Draw(f.drawList)
	})
}

// drawList paints the list itself, so that a press on it leaves the keyboard in the field.
func (f *documentField) drawList(d *ui.DrawContext) {
	canvas, area := d.Canvas, d.Rect
	f.listed = area
	canvas.Elevate(area, 6, gfx.ShadowMD)
	canvas.RoundedBorder(area, 6, 1, hairline, raised)
	canvas.Clip(area)
	defer canvas.Unclip()
	cell, _ := canvas.CellSize(12)
	for i := f.first; i < min(f.first+documentChoices, len(f.items)); i++ {
		item := f.items[i]
		row := gfx.Rect{X: area.X + 1, Y: area.Y + 5 + float32(i-f.first)*documentChoiceHeight, Width: area.Width - 2, Height: documentChoiceHeight}
		if i == f.selected {
			canvas.Fill(row, accent)
		}
		glyph := choiceGlyphs[item.Type]
		canvas.Label(glyph, gfx.Rect{X: row.X + 8, Y: row.Y, Width: 16, Height: row.Height}, gfx.TextStyle{Size: 10, Mono: true, Color: mutedInk})
		x, end := row.X+28, row.X+row.Width-8
		if i == f.selected {
			end -= drawKeyCap(canvas, "Tab", end, row) + 8
		}
		text := fitMono(item.Label, int((end-x)/cell))
		canvas.Label(text, gfx.Rect{X: x, Y: row.Y, Width: end - x, Height: row.Height}, gfx.TextStyle{Size: 12, Mono: true, Color: ink})
		x += float32(textUnits(text))*cell + 8
		style := gfx.TextStyle{Size: 11, Color: mutedInk}
		if width := canvas.TextWidthStyle(item.Detail, style) + 1; item.Detail != "" && x+width <= end { // as a whole or not
			canvas.Label(item.Detail, gfx.Rect{X: end - width, Y: row.Y, Width: width, Height: row.Height}, style)
		}
	}
	if len(f.items) > documentChoices {
		track := area.Height - 10
		size := track * documentChoices / float32(len(f.items))
		y := area.Y + 5 + track*float32(f.first)/float32(len(f.items))
		canvas.Rounded(gfx.Rect{X: area.X + area.Width - 6, Y: y, Width: 4, Height: size}, 2, mutedInk.WithAlpha(0.4))
	}
}

func (f *documentField) listPointer(event gfx.PointerEvent) gfx.EventResult {
	row := f.first + int((event.Y-f.listed.Y-5)/documentChoiceHeight)
	if row < 0 || row >= len(f.items) {
		return gfx.EventResult{Handled: true}
	}
	switch {
	case event.Kind == gfx.PointerMove && f.selected != row:
		f.selected = row
	case event.Kind == gfx.PointerDown:
		f.accept(row)
	default:
		return gfx.EventResult{Handled: true}
	}
	return gfx.EventResult{Handled: true, Repaint: true}
}

func (f *documentField) listScroll(event gfx.ScrollEvent) gfx.EventResult {
	step := 1
	if event.DeltaY < 0 {
		step = -1
	}
	f.first = min(max(f.first+3*step, 0), max(len(f.items)-documentChoices, 0))
	return gfx.EventResult{Handled: true, Repaint: true}
}
