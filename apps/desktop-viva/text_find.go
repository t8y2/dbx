package main

import (
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/text/find"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// textFind is the bar that finds in a text that is no SQL, and replaces where the text is
// edited (TextContentSearchBar.vue). It searches the text as it is shown.
type textFind struct {
	findBar
	refocus bool // the text takes the keyboard in the next paint

	// What is on screen, and whether it can be changed, as of this paint.
	view     *codeeditor.Editor
	document *textedit.Editor
	edits    bool
}

func (t *textFind) openFind() {
	document := t.document
	if document == nil {
		return
	}
	bar, selection := &t.findBar, document.Selection()
	if selection.Start != selection.End {
		text := document.String()
		if selected := text[document.ByteOffset(selection.Start):document.ByteOffset(selection.End)]; len(selected) < 1000 && onOneLine(selected) == selected {
			bar.query.SetText(selected)
		}
	}
	bar.query.Select(0, len([]rune(bar.query.Text())))
	bar.open, bar.focus = true, true
}

func (t *textFind) closeFind() {
	t.open = false
	if t.document != nil {
		t.document.SetSelection(textedit.Range{Start: t.document.Caret(), End: t.document.Caret()})
		t.view.Snapshot.Marks = nil
	}
	t.refocus = true
}

// selectedMatch is the match that is selected, or -1.
func (t *textFind) selectedMatch() int {
	selection := t.document.Selection()
	return find.Index(t.matches, t.document.ByteOffset(selection.Start), t.document.ByteOffset(selection.End))
}

// step selects the next match or the one before, going round at the ends.
func (t *textFind) step(forward bool) {
	document := t.document
	t.search(document.String())
	selection := document.Selection()
	at := find.Previous(t.matches, document.ByteOffset(selection.Start))
	if forward {
		at = find.Next(t.matches, document.ByteOffset(selection.End))
	}
	t.selectMatch(at)
}

func (t *textFind) selectMatch(at int) {
	if at < 0 {
		return
	}
	match := t.matches[at]
	t.document.SetSelection(textedit.Range{Start: t.document.RuneIndex(match.Start), End: t.document.RuneIndex(match.End)})
	t.view.Code.Reveal(match.End)
}

// replace writes the replacement in place of the match that is selected and goes to the
// next, or of all of them.
func (t *textFind) replace(all bool) {
	document := t.document
	if !t.edits || document == nil {
		return
	}
	bar, text := &t.findBar, document.String()
	bar.search(text)
	at := t.selectedMatch()
	var place textedit.Span
	var value string
	switch {
	case all:
		edit, count := bar.compiled.ReplaceAllEdit(text, bar.replacement.Text())
		if count == 0 {
			return
		}
		place, value = textedit.Span{Start: edit.Start, End: edit.End}, edit.Text
	case at < 0:
		t.step(true)
		return
	default:
		place = bar.matches[at]
		value = bar.compiled.Replacement(text, place, bar.replacement.Text())
	}
	document.ReplaceRange(textedit.Range{Start: document.RuneIndex(place.Start), End: document.RuneIndex(place.End)}, value)
	if !all {
		t.step(true)
	}
}

func (t *textFind) findKey(event gfx.KeyEvent, replacing bool) gfx.EventResult {
	switch {
	case event.Release:
		return gfx.EventResult{}
	case event.Key == gfx.KeyEscape:
		t.closeFind()
	case event.Key == gfx.KeyEnter && replacing && event.Modifiers == 0:
		t.replace(false)
	case event.Key == gfx.KeyEnter && event.Modifiers&^shift == 0, event.Key == gfx.KeyF3:
		t.step(event.Modifiers&shift == 0)
	default:
		return gfx.EventResult{}
	}
	return gfx.EventResult{Handled: true, Repaint: true}
}

// declareFind shows the bar and marks what it finds in the view, which was declared before.
// edits tells whether the text can be changed.
func (t *textFind) declareFind(view *codeeditor.Editor, document *textedit.Editor, edits bool) {
	t.view, t.document, t.edits = view, document, edits
	bar := &t.findBar
	if !bar.open || document == nil {
		return
	}
	if bar.keys == nil {
		bar.keys = func(event gfx.KeyEvent) gfx.EventResult { return t.findKey(event, false) }
		bar.replaceKeys = func(event gfx.KeyEvent) gfx.EventResult { return t.findKey(event, true) }
	}
	if bar.search(document.String()) && bar.query.Text() != "" {
		t.selectMatch(find.Next(bar.matches, document.ByteOffset(document.Selection().Start)))
	}
	at := t.selectedMatch()
	view.Snapshot.Marks, view.Snapshot.CurrentMark = bar.matches, textedit.Span{}
	if at >= 0 {
		view.Snapshot.CurrentMark = bar.matches[at]
	}
	none := len(bar.matches) == 0
	input := func(value *ui.Field, name string, keys func(gfx.KeyEvent) gfx.EventResult) ui.Box {
		return ui.TextFieldBase(value, tr(name), tr(name)).Basis(0).Grow(1).MinWidth(0).Height(26).PadX(8).FontSize(12).OnKey(keys)
	}
	ui.Column().FillWidth().Shrink(0).PadX(12).PadY(6).Gap(4).Background(raised).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
			if t.edits {
				expand := toolButton{icon: &lucide.ChevronRight, label: "Expand replace", tip: "Replace", color: mutedInk, hover: muted}
				if bar.replacing {
					expand = toolButton{icon: &lucide.ChevronDown, label: "Collapse replace", tip: "Replace", color: mutedInk, hover: muted}
				}
				if expand.sized(24, 14) {
					bar.replacing, bar.focus = !bar.replacing, true
				}
			}
			line := hairline
			if bar.failed {
				line = danger
			}
			ui.Row().Basis(0).Grow(1).MinWidth(0).MaxWidth(320).Height(28).Items(ui.Center).PadRight(4).Radius(6).Border(1, line).Children(func() {
				field := input(&bar.query, "Find", bar.keys)
				if bar.focus {
					bar.focus = false
					field.RequestFocus()
				}
				bar.option("Aa", "Case sensitive", &bar.options.CaseSensitive)
				bar.option(".*", "Regular expression", &bar.options.Regexp)
			})
			color := mutedInk
			if bar.query.Text() != "" && none {
				color = danger
			}
			ui.Row().MinWidth(54).Shrink(0).Justify(ui.Center).Children(func() { ui.Text(tr(bar.status(at))).FontSize(12).Color(color) })
			if (toolButton{icon: &EditorChevronUp, label: "Previous match", tip: "Previous (Shift+Enter)", color: mutedInk, hover: muted, disabled: none}).sized(24, 14) {
				t.step(false)
			}
			if (toolButton{icon: &lucide.ChevronDown, label: "Next match", tip: "Next (Enter)", color: mutedInk, hover: muted, disabled: none}).sized(24, 14) {
				t.step(true)
			}
			if (toolButton{icon: &lucide.X, label: "Close find", tip: "Close (Esc)", color: mutedInk, hover: muted}).sized(24, 14) {
				t.closeFind()
			}
		})
		if !bar.replacing || !t.edits {
			return
		}
		ui.Row().FillWidth().Gap(4).Items(ui.Center).PadLeft(28).Children(func() {
			ui.Row().Basis(0).Grow(1).MinWidth(0).MaxWidth(320).Height(28).Items(ui.Center).Radius(6).Border(1, hairline).Children(func() {
				input(&bar.replacement, "Replace", bar.replaceKeys)
			})
			if findButton("Replace", none) {
				t.replace(false)
			}
			if findButton("Replace All", none) {
				t.replace(true)
			}
		})
	})
}

// keyboard gives the text the key that finds in it, and the keyboard once the bar is closed.
func (t *textFind) keyboard(box ui.Box) ui.Box {
	if box.Shortcut(ui.Primary, "f") {
		t.openFind()
	}
	if t.refocus {
		t.refocus = false
		box.RequestFocus()
	}
	return box
}

// over shows the bar over a view that is only read, which declare declares.
func (t *textFind) over(view *sqlView, declare func() ui.Box) ui.Box {
	t.declareFind(&view.view, view.document, false)
	return t.keyboard(declare())
}
