package main

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/text/find"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// findBar is the bar over the editor that finds and replaces.
type findBar struct {
	open, replacing    bool
	query, replacement ui.Field
	options            find.Options
	compiled           *find.Query
	failed             bool // the expression is not valid
	key, text          string
	matches            []textedit.Span
	focus              bool // the next paint gives the query the keyboard
	recent             findRecent
	keys               func(gfx.KeyEvent) gfx.EventResult
	replaceKeys        func(gfx.KeyEvent) gfx.EventResult
}

// openFind shows the bar, with the selection as what to look for.
func (e *sqlEditor) openFind() {
	bar := &e.find
	selection := e.selection()
	if selected := e.text()[selection.Start:selection.End]; selected != "" && !strings.Contains(selected, "\n") {
		bar.query.SetText(selected)
	}
	bar.query.Select(0, len([]rune(bar.query.Text())))
	bar.open, bar.focus = true, true
	bar.search(e.text())
}

// findText opens the bar with a text that was looked for elsewhere.
func (e *sqlEditor) findText(text string) {
	e.find.query.SetText(text)
	caret := e.doc().Caret()
	e.doc().SetSelection(textedit.Range{Start: caret, End: caret})
	e.openFind()
}

// selectMatches puts a cursor on every match, as many as there can be.
func (e *sqlEditor) selectMatches() {
	var found []textedit.Range
	for _, match := range e.find.matches[:min(len(e.find.matches), maxCursors)] {
		found = append(found, textedit.Range{Start: e.doc().RuneIndex(match.Start), End: e.doc().RuneIndex(match.End)})
	}
	if len(found) > 0 {
		e.doc().SetSelections(found, 0)
		e.focus = true
	}
}

func (e *sqlEditor) closeFind() bool {
	if !e.find.open {
		return false
	}
	e.find.open, e.focus = false, true
	caret := e.doc().Caret()
	e.doc().SetSelection(textedit.Range{Start: caret, End: caret})
	return true
}

// search brings the matches up to date and reports whether what is looked for changed.
func (bar *findBar) search(sql string) bool {
	key := fmt.Sprint(bar.options) + bar.query.Text()
	changed := bar.key != key || bar.compiled == nil
	if changed {
		compiled, err := find.Compile(bar.query.Text(), bar.options)
		bar.failed = err != nil
		if err != nil {
			compiled, _ = find.Compile("", find.Options{})
		}
		bar.key, bar.compiled = key, compiled
	}
	if changed || bar.text != sql {
		bar.text = sql
		bar.matches, _ = bar.compiled.Matches(bar.matches[:0], sql, 0)
	}
	return changed
}

// step selects the next match or the one before, going round at the ends.
func (e *sqlEditor) step(forward bool) {
	bar := &e.find
	bar.search(e.text())
	at := find.Previous(bar.matches, e.selection().Start)
	if forward {
		at = find.Next(bar.matches, e.selection().End)
	}
	e.selectMatch(at)
}

// lookFor is a step that the user asks for, whose query is worth remembering.
func (e *sqlEditor) lookFor(forward bool) {
	if e.find.open {
		rememberFind(e.find.query.Text())
	}
	e.step(forward)
}

func (e *sqlEditor) selectMatch(at int) {
	if at < 0 {
		return
	}
	match := e.find.matches[at]
	e.selectBytes(match.Start, match.End)
	e.view.Code.Reveal(match.End)
}

// current is the match that is selected, or -1.
func (e *sqlEditor) currentMatch() int {
	selection := e.selection()
	return find.Index(e.find.matches, selection.Start, selection.End)
}

func (e *sqlEditor) replaceMatch() {
	bar := &e.find
	at := e.currentMatch()
	if at < 0 {
		e.step(true)
		return
	}
	match := bar.matches[at]
	value := bar.compiled.Replacement(e.text(), match, bar.replacement.Text())
	e.replace(match, value)
	e.step(true)
}

func (e *sqlEditor) replaceMatches() {
	bar := &e.find
	bar.search(e.text())
	edit, count := bar.compiled.ReplaceAllEdit(e.text(), bar.replacement.Text())
	if count > 0 {
		e.replace(textedit.Span{Start: edit.Start, End: edit.End}, edit.Text)
	}
}

func (bar *findBar) status(current int) string {
	switch {
	case bar.query.Text() == "":
		return ""
	case len(bar.matches) == 0:
		return "No results"
	}
	return fmt.Sprintf("%d/%d", current+1, len(bar.matches))
}

func (e *sqlEditor) declareFind() {
	bar := &e.find
	if !bar.open {
		return
	}
	if bar.keys == nil {
		bar.keys = func(event gfx.KeyEvent) gfx.EventResult { return e.findKey(event, false) }
		bar.replaceKeys = func(event gfx.KeyEvent) gfx.EventResult { return e.findKey(event, true) }
	}
	if bar.search(e.text()) && bar.query.Text() != "" {
		// As the user types, the selection goes to the first match from where it was.
		e.selectMatch(find.Next(bar.matches, e.selection().Start))
	}
	ui.Column().FillWidth().Shrink(0).Pad(6).Gap(4).Background(raised).Children(func() {
		ui.Row().FillWidth().Height(32).Gap(4).Items(ui.Center).Children(func() {
			expand := toolButton{icon: &lucide.ChevronRight, label: "Expand replace", tip: tr("Expand replace"), color: mutedInk, hover: muted}
			if bar.replacing {
				expand = toolButton{icon: &lucide.ChevronDown, label: "Collapse replace", tip: tr("Collapse replace"), color: mutedInk, hover: muted}
			}
			if expand.sized(28, 16) {
				bar.replacing, bar.focus = !bar.replacing, true
			}
			ui.Row().Width(512).Height(32).Items(ui.Center).PadRight(4).Radius(6).Border(1, ring).Draw(func(d *ui.DrawContext) { bar.recent.under = d.Rect }).Children(func() {
				field := ui.TextFieldBase(&bar.query, tr("Find"), tr("Find")).Basis(0).Grow(1).Height(30).PadX(8).FontSize(14)
				field.OnKey(bar.keys)
				bar.recent.field = field.N().ID
				if bar.focus {
					bar.focus = false
					ui.Canvas().RequestFocus(field.N().ID)
				}
				bar.option("Aa", "Case sensitive", &bar.options.CaseSensitive)
				bar.option("W", "Whole word", &bar.options.WholeWord)
				bar.option(".*", "Regular expression", &bar.options.Regexp)
			})
			color := mutedInk
			if bar.query.Text() != "" && len(bar.matches) == 0 {
				color = danger
			}
			ui.Row().MinWidth(54).Justify(ui.Center).Children(func() {
				ui.Text(tr(bar.status(e.currentMatch()))).FontSize(12).Color(color)
			})
			none := len(bar.matches) == 0
			if (toolButton{icon: &lucide.SquareDashedText, label: trf("Select all matches (up to %d)", maxCursors), tip: trf("Select all matches (up to %d)", maxCursors), color: mutedInk, hover: muted, disabled: none}).sized(28, 16) {
				e.selectMatches()
			}
			if (toolButton{icon: &EditorChevronUp, label: "Previous match", tip: tr("Previous (Shift+Enter)"), color: mutedInk, hover: muted, disabled: none}).sized(28, 16) {
				e.lookFor(false)
				bar.focus = true
			}
			if (toolButton{icon: &lucide.ChevronDown, label: "Next match", tip: tr("Next (Enter)"), color: mutedInk, hover: muted, disabled: none}).sized(28, 16) {
				e.lookFor(true)
				bar.focus = true
			}
			if result := e.tab.results.current(); e.tab.output && !e.tab.hidden && e.tab.results.showsGrid(result) && switchButton("Find in results") {
				text := bar.query.Text()
				e.closeFind()
				e.focus = false
				result.grid.search.query.SetText(text)
				result.grid.openSearch()
			}
			if (toolButton{icon: &lucide.X, label: "Close find", tip: tr("Close (Esc)"), color: mutedInk, hover: muted}).sized(28, 16) {
				e.closeFind()
			}
		})
		if bar.replacing {
			ui.Row().FillWidth().Height(32).Gap(4).Items(ui.Center).PadLeft(32).Children(func() {
				ui.Row().Width(512).Height(32).Items(ui.Center).Radius(6).Border(1, hairline).Children(func() {
					ui.TextFieldBase(&bar.replacement, tr("Replace"), tr("Replace")).Basis(0).Grow(1).Height(30).PadX(8).FontSize(14).OnKey(bar.replaceKeys)
				})
				if findButton("Replace", len(bar.matches) == 0) {
					e.replaceMatch()
				}
				if findButton("Replace All", len(bar.matches) == 0) {
					e.replaceMatches()
				}
			})
		}
	})
	ui.Row().FillWidth().Height(1).Shrink(0).Background(hairline)
	bar.recent.declare(bar)
}

func (e *sqlEditor) findKey(event gfx.KeyEvent, replacing bool) gfx.EventResult {
	switch {
	case event.Release:
		return gfx.EventResult{}
	case !replacing && e.find.recent.key(&e.find, event):
	case event.Key == gfx.KeyEscape:
		e.closeFind()
	case event.Key == gfx.KeyEnter && replacing && event.Modifiers == primary|alt:
		e.replaceMatches()
	case event.Key == gfx.KeyEnter && replacing && event.Modifiers == 0:
		e.replaceMatch()
	case event.Key == gfx.KeyEnter && event.Modifiers&^shift == 0, event.Key == gfx.KeyF3:
		e.lookFor(event.Modifiers&shift == 0)
	default:
		return gfx.EventResult{}
	}
	return gfx.EventResult{Handled: true, Repaint: true}
}

func (bar *findBar) option(label, name string, on *bool) {
	color, background := mutedInk, ui.Color{}
	if *on {
		color, background = ink, accent
	}
	button := ui.ButtonBase(tr(name)).Size(28, 24).Shrink(0).Radius(6).Center().Tooltip(tr(name)).Hover(ui.Look{}.Background(muted))
	if *on {
		button = button.Background(background)
	}
	button.Children(func() { ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(color) })
	if button.Clicked() {
		*on, bar.focus = !*on, true
	}
}

func findButton(label string, disabled bool) bool {
	color := mutedInk
	if disabled {
		color = faded(color, 0.5)
	}
	button := ui.ButtonBase(tr(label)).Height(28).PadX(9).Radius(6).Border(1, hairline).Center().Disabled(disabled).Hover(ui.Look{}.Background(muted))
	button.Children(func() { ui.Text(tr(label)).FontSize(12).Color(color) })
	return button.Clicked()
}

// goToLine is the panel that asks for a line number.
type goToLine struct {
	open   bool
	number ui.Field
	failed string
	keys   func(gfx.KeyEvent) gfx.EventResult
	focus  bool
}

func (e *sqlEditor) openGoToLine() {
	e.goTo.open, e.goTo.focus, e.goTo.failed = true, true, ""
	e.goTo.number.SetText("")
}

func (e *sqlEditor) closeGoToLine() bool {
	if !e.goTo.open {
		return false
	}
	e.goTo.open, e.focus = false, true
	return true
}

func (e *sqlEditor) goToKey(event gfx.KeyEvent) gfx.EventResult {
	switch {
	case event.Key == gfx.KeyEscape && !event.Release:
		e.closeGoToLine()
	case event.Key == gfx.KeyEnter && !event.Release:
		text := strings.TrimSpace(e.goTo.number.Text())
		lines := strings.Count(e.text(), "\n") + 1
		number, err := strconv.Atoi(text)
		if text == "" {
			e.goTo.failed = "Enter a line number"
			break
		}
		if err != nil || number < 1 || number > lines {
			e.goTo.failed = trf("Enter a line number between 1 and %d", lines)
			break
		}
		at := textedit.OffsetAt(e.text(), textedit.Position{Line: number - 1})
		e.selectBytes(at, at)
		e.view.Code.Reveal(at)
		e.closeGoToLine()
	default:
		return gfx.EventResult{}
	}
	return gfx.EventResult{Handled: true, Repaint: true}
}

// declareGoToLine shows the panel in the corner of the text, over it.
func (e *sqlEditor) declareGoToLine() {
	panel := &e.goTo
	if !panel.open {
		return
	}
	if panel.keys == nil {
		panel.keys = e.goToKey
	}
	ui.Row().Absolute().Right(16).Top(12).Pad(6).Gap(4).Items(ui.Center).Background(raised).Radius(10).Border(1, hairline).Shadow(gfx.ShadowLG).Children(func() {
		ui.Row().Size(28, 28).Center().Children(func() { ui.Icon(EditorArrowRightToLine).Size(16, 16).Color(mutedInk) })
		border := ring
		if panel.failed != "" {
			border = danger
		}
		ui.Row().Size(160, 32).Items(ui.Center).Radius(8).Border(1, border).PadRight(8).Children(func() {
			field := ui.TextFieldBase(&panel.number, tr("Line number"), tr("Line number")).Basis(0).Grow(1).Height(30).PadX(8).FontSize(14).OnKey(panel.keys)
			if panel.focus {
				panel.focus = false
				ui.Canvas().RequestFocus(field.N().ID)
			}
			ui.Text(trf("%d lines", strings.Count(e.text(), "\n")+1)).FontSize(12).Color(mutedInk)
		})
		if panel.failed != "" {
			ui.Paragraph(panel.failed, 2).MaxWidth(192).FontSize(12).Color(danger)
		}
	})
}
