package main

import (
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/keymap"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/window"
)

// What connects Vim to the SQL editor: its keys, its cursor and the line below the text.

// codemirror-vim's block cursor is #ff9696.
var vimCursorInk, vimFoundFill = ui.RGBA(255, 150, 150, 0.6), ui.RGBA(255, 170, 0, 0.3)

// vimKept is what Vim keeps for all editors: registers, macros and mappings.
var vimKept = newVimMemory()

// vimView is the Vim of an editor. The zero value is one that Vim mode was not on for.
type vimView struct {
	engine  *vim
	typedAt time.Time // when the last key of insert mode was typed

	cursor  [1]textedit.Span // under the cursor of the visual mode
	sql     string           // that found was looked for in
	pattern string
	found   []textedit.Span
}

// vimming is the Vim of the editor, or nil while Vim mode is off.
func (e *sqlEditor) vimming() *vim {
	view := &e.vi
	if !prefs.VimMode {
		if view.engine != nil {
			view.engine.doc.SetOverwrite(false)
			view.engine = nil
		}
		return nil
	}
	if view.engine != nil && view.engine.doc == e.doc() {
		return view.engine
	}
	v := &vim{doc: e.doc(), mem: vimKept, host: vimEditor{e}, tab: 2, want: -1, shown: e.doc().Selection()}
	view.engine = v
	if selection := v.shown; selection.Start == selection.End {
		v.setCursor(selection.End)
	}
	if !v.mem.configured && e.tab != nil {
		v.mem.configured = true
		e.tab.workspace.background.run(func() func() {
			config := vimrc()
			return func() { v.configure(config) }
		})
	}
	return v
}

type vimEditor struct{ e *sqlEditor }

func (h vimEditor) clipboard() string {
	text, _ := app.ClipboardText()
	return text
}

func (h vimEditor) setClipboard(text string) {
	if err := app.SetClipboardText(text); err != nil {
		h.e.tab.workspace.toaster.Show(trf("Copy failed: %s", err.Error()), "", ui.ToastError)
	}
}

func (h vimEditor) saveScript() { h.e.save() }

// vimActions are those that :dbx takes: DBX_VIM_ACTIONS of vimDbxActions.ts.
var vimActions = []string{
	"executeSql", "executeSqlInNewResultTab", "explainSql", "formatSql", "saveSql", "expandSelectStar", "renameSqlAlias",
	"toggleLineComment", "toggleBlockComment", "selectCurrentStatement", "previousStatement", "nextStatement", "statementStart",
	"uppercaseSelection", "lowercaseSelection", "sendSelectionToAi", "sqlIntentionActions",
	"newQuery", "closeTab", "closeOtherTabs", "closeAllTabs", "reopenClosedTab", "openSettings",
}

func (h vimEditor) runAction(name string) bool {
	if !slices.Contains(vimActions, name) {
		return false
	}
	e, w := h.e, h.e.tab.workspace
	page := w.page()
	switch name {
	case "executeSql":
		e.runCurrent()
	case "sqlIntentionActions":
		e.showIntentions()
	case "newQuery":
		w.newQuery()
	case "closeTab":
		if page != nil {
			w.closeTabs([]tabPage{page})
		}
	case "closeOtherTabs":
		if page != nil {
			w.closeOtherTabs(page)
		}
	case "closeAllTabs":
		w.closeTabs(w.shownTabs())
	case "reopenClosedTab":
		w.reopenClosedTab()
	case "openSettings":
		w.openSettings()
	default:
		if act := editorActions[shortcutID(name)]; act != nil {
			act(e)
		}
	}
	return true
}

func (h vimEditor) linesShown() (int, int) { return h.e.view.Code.VisibleLines() }

func (h vimEditor) showLine(line int, where rune) {
	sql := h.e.text()
	at := 0
	for range line {
		next := strings.IndexByte(sql[at:], '\n')
		if next < 0 {
			break
		}
		at += next + 1
	}
	code := &h.e.view.Code
	y, ok := code.YAtOffset(at)
	if !ok {
		return
	}
	first, last := code.VisibleLines()
	height := float32(max(last-first-1, 0)) * codeStyle.LineHeight
	switch where {
	case 'z':
		y -= height / 2
	case 'b':
		y -= height
	}
	code.SetScrollY(y)
}

// vimCommandKeys are the keys that the text service sends as commands.
var vimCommandKeys = map[window.TextCommand]string{
	window.TextDeleteBackward: "<BS>", window.TextDeleteForward: "<Del>",
	window.TextMoveLeft: "<Left>", window.TextMoveRight: "<Right>",
	window.TextMoveLineStart: "<Home>", window.TextMoveLineEnd: "<End>",
	window.TextInsertNewline: "<CR>", window.TextInsertLineBreak: "<CR>", window.TextInsertTab: "<Tab>",
}

var vimNamedKeys = map[gfx.Key]string{
	gfx.KeyEscape: "<Esc>", gfx.KeyEnter: "<CR>", gfx.KeyTab: "<Tab>", gfx.KeyBackspace: "<BS>", gfx.KeyDelete: "<Del>",
	gfx.KeyLeft: "<Left>", gfx.KeyRight: "<Right>", gfx.KeyUp: "<Up>", gfx.KeyDown: "<Down>", gfx.KeyHome: "<Home>", gfx.KeyEnd: "<End>",
}

func vimRune(r rune) string {
	switch r {
	case ' ':
		return "<Space>"
	case '\n':
		return "<CR>"
	case '\t':
		return "<Tab>"
	}
	return string(r)
}

// vimTyped takes what the text service sends, and reports whether Vim used it up.
func (e *sqlEditor) vimTyped(event window.TextEvent) bool {
	v := e.vimming()
	if v == nil || e.severalCursors() {
		return false
	}
	v.adopt()
	var keys []string
	switch event.Kind {
	case window.TextInsert:
		for _, r := range event.Text {
			keys = append(keys, vimRune(r))
		}
	case window.TextCommandEvent:
		if key, ok := vimCommandKeys[event.Command]; ok {
			keys = []string{key}
		}
	}
	if v.inserts() && v.line == nil {
		now := time.Now()
		soon := now.Sub(e.vi.typedAt) < time.Second
		e.vi.typedAt = now
		if len(keys) == 1 && v.insertKey(keys[0], soon) {
			e.closeCompletion()
			return true
		}
		if len(keys) > 1 && v.mem.recording != 0 { // an input method gave a word
			v.mem.recorded = append(v.mem.recorded, keys...)
		}
		return false // the editor types it
	}
	if len(keys) == 0 {
		return event.Kind == window.TextSetMarked // an input method composes nothing here
	}
	e.closeCompletion()
	for _, key := range keys {
		v.input(key)
	}
	v.shown = e.doc().Selection()
	return true
}

// vimPressed takes the keys that are no text, and reports whether Vim used the one of event.
func (e *sqlEditor) vimPressed(event gfx.KeyEvent) bool {
	v := e.vimming()
	if v == nil || e.severalCursors() {
		return false
	}
	v.adopt()
	commanding := !v.inserts() || v.line != nil
	name := ""
	switch event.Modifiers {
	case 0:
		name = vimNamedKeys[event.Key]
	case control:
		if c, ok := keymap.FromEvent(event); ok && (c.Char == '[' || commanding && strings.IndexByte("rdufb", c.Char) >= 0) {
			name = "<C-" + string(rune(c.Char)) + ">"
		}
	}
	escape := name == "<Esc>" || name == "<C-[>"
	switch {
	case name == "":
		return false
	case !commanding:
		if escape {
			e.closeCompletion()
			v.press(name)
			return true
		}
		if v.mem.recording != 0 && (name == "<Left>" || name == "<Right>" || name == "<Home>" || name == "<End>") {
			v.mem.recorded = append(v.mem.recorded, name)
		}
		return false
	case escape && v.line == nil && !v.visual() && len(v.keys) == 0 && len(v.typed) == 0 && !v.highlight && v.message == "":
		return false // it closes the search bar and the like
	}
	e.closeCompletion()
	v.input(name)
	return true
}

// vimLetterKeys takes the chords of Vim before the shortcuts of the editor do, which share
// some of them where Control is the key of shortcuts.
func (e *sqlEditor) vimLetterKeys(box ui.Box) (claimed string) {
	v := e.vimming()
	if v == nil || v.inserts() && v.line == nil {
		return ""
	}
	const letters = "rdufb"
	for _, letter := range letters {
		if box.Shortcut(control, string(letter)) {
			v.adopt()
			v.input("<C-" + string(letter) + ">")
		}
	}
	return letters
}

// presentVim paints the cursor of Vim and the places of its last search.
func (e *sqlEditor) presentVim(snapshot *components.CodeEditorSnapshot, sql string) {
	view := &e.vi
	var cursor, found []textedit.Span
	snapshot.ShowCaret, snapshot.CaretWidth = true, 0
	if v := e.vimming(); v != nil && !e.severalCursors() {
		v.adopt()
		switch {
		case v.mode == vimNormal:
			snapshot.CaretWidth, snapshot.CaretColor = e.cell, vimCursorInk
		case v.visual():
			snapshot.ShowCaret = false
			if v.head < e.doc().RuneCount() {
				view.cursor[0] = textedit.Span{Start: e.doc().ByteOffset(v.head), End: e.doc().ByteOffset(v.head + 1)}
				cursor = view.cursor[:]
			}
		}
		pattern := ""
		if v.highlight {
			pattern = v.mem.search
		}
		if v.line != nil && v.line.prompt != ":" {
			pattern = v.line.text // the places show while it is typed
		}
		if pattern != "" {
			if view.sql != sql || view.pattern != pattern {
				view.sql, view.pattern, view.found = sql, pattern, view.found[:0]
				for _, match := range vimPattern(view.pattern).FindAllStringIndex(sql, maxSelectionMatches) {
					if match[1] > match[0] {
						view.found = append(view.found, textedit.Span{Start: match[0], End: match[1]})
					}
				}
			}
			found = view.found
		}
	}
	e.layers[5] = components.CodeEditorMarkLayer{Spans: cursor, Color: vimCursorInk}
	e.layers[6] = components.CodeEditorMarkLayer{Spans: found, Color: vimFoundFill}
}

// The words of Vim for its modes, as codemirror-vim shows them.
var vimModeNames = [...]string{"--NORMAL--", "--INSERT--", "--REPLACE--", "--VISUAL--", "--VISUAL LINE--"}

// declareVimStatus is the panel of codemirror-vim below the text: the mode, or else what
// is typed after : / and ?, what Vim says or what it records, and the keys of a command
// that is not complete.
func (e *sqlEditor) declareVimStatus() {
	v := e.vimming()
	if v == nil {
		return
	}
	left, color := vimModeNames[v.mode], ink
	switch {
	case v.line != nil:
		left = v.line.prompt + v.line.text + "▏"
	case v.message != "":
		left, color = v.message, danger
	case v.mem.recording != 0:
		left = "recording @" + string(v.mem.recording)
	}
	right := strings.Join(v.keys, "") + strings.Join(v.typed, "")
	ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
	ui.Row().FillWidth().Height(21).Shrink(0).PadX(10).Gap(12).Background(bar).Children(func() {
		ui.Text(left).Mono().FontSize(12).LineHeight(21).Color(color).Grow(1).Basis(0).Ellipsis()
		ui.Text(right).Mono().FontSize(12).LineHeight(21).Color(ink)
	})
}
