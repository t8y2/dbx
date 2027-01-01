package main

import (
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// renamePanel renames the table alias at the caret (EditorRenameAliasPanel.vue).
type renamePanel struct {
	open    bool
	target  *aliasRename
	start   int    // of the statement in the script
	sql     string // the statement
	text    string // the script, which closes the panel when it changes
	tab     *queryTab
	name    ui.Field
	focus   bool // the next paint gives the field the keyboard
	focused bool // it had it
	tried   bool // Enter was pressed, so that an empty name is told
	keys    func(gfx.KeyEvent) gfx.EventResult
	area    gfx.Rect
	anchor  gfx.Rect // where the name is on screen
	marks   []textedit.Span
	active  [1]textedit.Span
}

// renameable is the alias the caret or the selection is on, with its statement.
func (e *sqlEditor) renameable() (target *aliasRename, start int, statement string) {
	if e.shell() || e.tab.speaksRedis() || takesRequests(e.tab.databaseType()) {
		return nil, 0, ""
	}
	found, ok := e.statement()
	if !ok {
		return nil, 0, ""
	}
	selection := e.selection()
	statement = e.text()[found.Start:found.End]
	target = findAliasRename(e.tab.databaseType(), statement, selection.Start-found.Start, selection.End-found.Start)
	return target, found.Start, statement
}

func (e *sqlEditor) renameAlias() {
	target, start, statement := e.renameable()
	if target == nil {
		e.tab.workspace.toaster.Show(tr("Place the cursor on a table alias or alias reference"), "", ui.ToastDefault)
		return
	}
	e.closeCompletion()
	p := &e.rename
	*p = renamePanel{open: true, target: target, start: start, sql: statement, text: e.text(), tab: e.tab, focus: true, marks: p.marks[:0]}
	p.name.SetText(target.name)
	p.name.Select(0, utf8.RuneCountInString(target.name))
	for _, at := range target.occurrences {
		p.marks = append(p.marks, textedit.Span{Start: start + at.start, End: start + at.end})
	}
	p.active[0] = p.marks[target.active]
}

func (e *sqlEditor) closeRename() {
	e.rename.open, e.rename.marks = false, e.rename.marks[:0]
}

// applyRename writes the new name over every occurrence, as one step that can be undone.
func (e *sqlEditor) applyRename() {
	p := &e.rename
	name := trimName(p.name.Text())
	p.tried = true
	if p.target.check(name) != renameFine {
		p.focus = true
		return
	}
	renamed, caret := p.target.renamed(p.sql, name)
	e.closeRename()
	e.focus = true
	if renamed == p.sql || e.tab != p.tab || e.text() != p.text {
		return
	}
	e.replace(textedit.Span{Start: p.start, End: p.start + len(p.sql)}, renamed)
	e.selectBytes(p.start+caret, p.start+caret)
	e.view.Code.Reveal(e.caret())
}

func renameProblemText(problem renameProblem, name string) string {
	switch problem {
	case renameEmpty:
		return tr("Enter a new alias")
	case renameReserved:
		return tr("Cannot use an unquoted SQL keyword")
	case renameConflict:
		return trf("Alias \"%s\" already exists in this scope", name)
	}
	return tr("Invalid alias identifier")
}

func (e *sqlEditor) declareRename() {
	p := &e.rename
	if p.open && (p.tab != e.tab || p.text != e.text()) {
		e.closeRename()
	}
	if !p.open {
		return
	}
	if p.keys == nil {
		p.keys = func(event gfx.KeyEvent) gfx.EventResult {
			if event.Key != gfx.KeyEscape || event.Release {
				return gfx.EventResult{}
			}
			e.closeRename()
			e.focus = true
			return gfx.EventResult{Handled: true, Repaint: true}
		}
	}
	name := trimName(p.name.Text())
	problem := p.target.check(name)
	failed := problem != renameFine && (problem != renameEmpty || p.tried)
	if at, shown := e.view.Code.OffsetBounds(p.active[0].Start); shown {
		p.anchor = at // and stays there when the name is scrolled away
	}
	anchor := p.anchor
	anchor.Height = prefs.codeTextBottom()
	ui.Key("rename alias")
	overlay := ui.Overlay(ui.OverlaySpec{Band: ui.LayerPaneChrome, Bounds: gfx.Rect{Width: 318, Height: 68}})
	overlay.Below(anchor, 6, ui.Start).Children(func() {
		ui.Column().Fill().Pad(8).Gap(4).Background(raised).Radius(10).Border(1, hairline).Shadow(gfx.ShadowLG).Draw(func(d *ui.DrawContext) { p.area = d.Rect }).Children(func() {
			ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
				ui.Row().Size(28, 28).Shrink(0).Center().Children(func() { ui.Icon(lucide.Pencil).Size(16, 16).Color(mutedInk) })
				border := hairline
				if failed {
					border = danger
				}
				ui.Row().Basis(0).Grow(1).Height(32).Items(ui.Center).Radius(8).Border(1, border).PadRight(8).Children(func() {
					field := ui.TextFieldBase(&p.name, tr("New alias"), tr("New alias")).Basis(0).Grow(1).Height(30).PadX(8).FontSize(14).Mono().OnKey(p.keys)
					switch {
					case p.focus:
						p.focus = false
						ui.Canvas().RequestFocus(field.N().ID)
					case field.State().Focused:
						p.focused = true
					case p.focused && !ui.CurrentPage().PointerOver(p.area):
						ui.After(e.closeRename) // a press outside
					}
					if field.Submitted() {
						ui.After(e.applyRename)
					}
					ui.Text(trf("%s occurrences", strconv.Itoa(len(p.target.occurrences)))).FontSize(12).Color(mutedInk)
				})
				for i, button := range [...]struct {
					label string
					icon  gfx.Icon
					act   func()
				}{{"Confirm", lucide.Check, e.applyRename}, {"Cancel", lucide.X, func() { e.closeRename(); e.focus = true }}} {
					ui.KeyInt(i)
					pressed := ui.ButtonBase(tr(button.label)).Size(28, 28).Shrink(0).Center().Radius(8).Tooltip(tr(button.label)).Hover(ui.Look{}.Background(muted))
					pressed.Children(func() { ui.Icon(button.icon).Size(16, 16).Color(mutedInk) })
					if pressed.Clicked() {
						ui.After(button.act)
					}
				}
			})
			if failed {
				ui.Text(renameProblemText(problem, name)).FontSize(11).Color(danger).MarginLeft(34).Ellipsis()
			} else {
				ui.Text(tr("Enter to apply · Esc to cancel")).FontSize(11).Color(mutedInk).MarginLeft(34)
			}
		})
	})
}

// trimName is a name without the space around it.
func trimName(name string) string { return strings.TrimSpace(name) }

// maxMarkedStatement is the longest statement whose aliases are marked: it is read again
// for every key that is typed in it.
const maxMarkedStatement = 32 << 10

// aliasMarks shows where the table alias at the caret is declared and read through
// (codemirrorSqlAliasHighlights.ts).
type aliasMarks struct {
	text  string
	caret int
	spans []textedit.Span
}

func (m *aliasMarks) find(e *sqlEditor, sql string) []textedit.Span {
	selection := e.selection()
	if selection.Start != selection.End || e.rename.open {
		return nil
	}
	if caret := selection.Start; caret != m.caret || sql != m.text {
		m.caret, m.text, m.spans = caret, sql, m.spans[:0]
		statement, ok := e.script.at(caret)
		if !ok || e.script.text != sql || statement.End-statement.Start > maxMarkedStatement || e.shell() || e.tab.speaksRedis() {
			m.text = "" // the script is still being split, or has no aliases
			return nil
		}
		m.spans = aliasSpans(m.spans, e.tab.databaseType(), sql[statement.Start:statement.End], statement.Start, caret-statement.Start)
	}
	return m.spans
}

// aliasSpans adds the places of the table alias at the caret of a statement that begins at
// start: its declaration, and each name it is the qualifier of.
func aliasSpans(spans []textedit.Span, databaseType, statement string, start, caret int) []textedit.Span {
	found := findAliasRename(databaseType, statement, caret, caret)
	if found == nil || found.common {
		return spans
	}
	for _, at := range found.occurrences {
		end := at.end
		if end < len(statement) && statement[end] == '.' {
			if next, ok := found.dialect.lexer.next(statement, end+1); ok && next.Start == end+1 {
				end = next.End
			}
		}
		spans = append(spans, textedit.Span{Start: start + at.start, End: start + end})
	}
	return spans
}
