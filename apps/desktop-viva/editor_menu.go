package main

import (
	"errors"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// declareMenu gives the text the web client's context menu, of which "More" has the
// items that are not in its first group.
func (e *sqlEditor) declareMenu(box ui.Box) {
	if press, ok := ui.Canvas().PointerOn(box.N().ID); ok && press.Kind == gfx.PointerDown && press.Button == gfx.PointerButtonSecondary {
		codeeditor.PlaceMenuCaret(&e.view.Code, e.doc(), gfx.Point{X: press.X, Y: press.Y})
		e.closeCompletion()
	}
	ui.ContextMenu(box, func(menu *ui.MenuItems) {
		size := func(menu *ui.MenuItems) {
			menu.RowHeight(24)
			menu.FontSize(13)
			menu.WidthRange(300, 0)
		}
		size(menu)
		selection := e.selection()
		selected, empty, busy := selection.Start != selection.End, strings.TrimSpace(e.text()) == "", e.tab.busy
		item := func(menu *ui.MenuItems, name string, icon gfx.Icon, keys chord, on bool, act func()) {
			row := menu.Item(tr(name)).Icon(icon).Disabled(!on)
			if keys.key != "" {
				row = row.Keys(keys.modifiers, keys.key)
			}
			if row.Clicked() {
				e.focus = true
				ui.After(act)
			}
		}
		run, layOut := "Execute SQL", "Format SQL"
		if selected {
			run, layOut = "Execute selection", "Format selected SQL"
		}
		item(menu, run, EditorPlay, boundChords["executeSql"], !empty && !busy, e.runCurrent)
		item(menu, layOut, EditorAlignLeft, boundChords["formatSql"], !empty, e.format)
		item(menu, "Execute SQL in new result tab", lucide.SquarePlay, boundChords["executeSqlInNewResultTab"], !empty && !busy, e.runApart)
		item(menu, "Explain plan", lucide.GitBranch, boundChords["explainSql"], !empty && !busy, e.explain)
		item(menu, "Undo", EditorUndo2, chord{primary, "z"}, e.doc().CanUndo(), func() { e.doc().Undo() })
		item(menu, "Redo", EditorRedo2, chord{primary | shift, "z"}, e.doc().CanRedo(), func() { e.doc().Redo() })
		item(menu, "Copy selection", lucide.Copy, chord{primary, "c"}, selected, func() { e.copySpan(selection) })
		item(menu, "Send to AI", lucide.Bot, boundChords["sendSelectionToAi"], selected, e.sendToChat)
		item(menu, "Cut selection", EditorScissors, chord{primary, "x"}, selected, func() {
			if e.copySpan(selection) {
				e.replace(selection, "")
			}
		})
		item(menu, "Paste", EditorClipboardPaste, chord{primary, "v"}, true, e.paste)
		item(menu, "Paste and restore source SQL", lucide.WandSparkles, chord{}, true, e.pasteRestored)
		item(menu, "Find/Replace", lucide.Search, boundChords["find"], true, e.openFind)
		item(menu, "Convert to uppercase", EditorCaseUpper, boundChords["uppercaseSelection"], selected, func() { e.changeCase(strings.ToUpper) })
		item(menu, "Convert to lowercase", EditorCaseLower, boundChords["lowercaseSelection"], selected, func() { e.changeCase(strings.ToLower) })
		menu.Separator()
		menu.Sub(tr("More"), func(menu *ui.MenuItems) {
			size(menu)
			item(menu, "Execute all SQL", EditorFastForward, boundChords["executeAllSql"], !empty && !busy, e.runAll)
			_, _, previewable := e.previewed()
			item(menu, "Preview changes", lucide.Eye, chord{}, previewable && !busy, e.previewChanges)
			if table := e.tableAtCaret(); table != nil {
				item(menu, "View Data", lucide.Table, chord{}, true, func() {
					at := e.tab.at
					at.Schema = table.Schema
					e.tab.workspace.openTable(objectRequest{target: at, Name: table.Name, Kind: table.treeKind()}, "")
				})
				item(menu, "View Structure", lucide.Columns3, chord{}, true, func() { e.openPeek(*table, "") })
				if at := e.tab.at; table.treeKind() == tableKind && e.tab.workspace.changesTables(at) {
					item(menu, "Edit Structure", lucide.PencilRuler, chord{}, true, func() {
						at.Schema = table.Schema
						e.tab.workspace.openStructure(objectRequest{target: at, Name: table.Name, Kind: tableKind})
					})
				}
				item(menu, "View DDL", lucide.FileCode, chord{}, true, func() { e.openDDL(*table) })
			}
			menu.Separator()
			item(menu, "Comment selection", EditorMessageSquareText, boundChords["toggleLineComment"], selected, e.toggleComment)
			item(menu, "Block comment selection", EditorMessageSquareText, boundChords["toggleBlockComment"], selected, e.toggleBlockComment)
			item(menu, "Compress selected SQL", lucide.Minimize2, chord{}, selected, e.compress)
			item(menu, "Toggle fold", lucide.FoldVertical, boundChords["toggleFold"], !empty, e.toggleFold)
			item(menu, "Fold all", lucide.FoldVertical, boundChords["foldAll"], !empty, e.foldAll)
			item(menu, "Unfold all", lucide.UnfoldVertical, boundChords["unfoldAll"], !empty, e.unfoldAll)
			item(menu, "Toggle case", EditorArrowDownUp, boundChords["toggleCaseSelection"], selected, e.toggleCase)
			item(menu, "Toggle naming style", EditorCaseUpper, boundChords["convertNamingStyle"], selected, e.toggleNamingStyle)
			item(menu, "Expand * to columns", lucide.Table2, boundChords["expandSelectStar"], !empty, e.expandStar)
			renameable, _, _ := e.renameable()
			item(menu, "Rename alias", lucide.Pencil, boundChords["renameSqlAlias"], renameable != nil, e.renameAlias)
			item(menu, "Extend selection", EditorTextSelect, boundChords["extendSelection"], !empty, e.extendSelection)
			item(menu, "Add next occurrence", EditorTextSelect, boundChords["addNextSelectionOccurrence"], !empty, e.addNextOccurrence)
			item(menu, "Select all occurrences", EditorTextSelect, boundChords["selectAllSelectionOccurrences"], !empty, e.selectOccurrences)
			item(menu, "Select line ends", EditorTextSelect, boundChords["selectLineEnds"], !empty, e.selectLineEnds)
			item(menu, "Select current statement", EditorTextSelect, boundChords["selectCurrentStatement"], true, e.selectStatement)
			item(menu, "Copy current statement", lucide.Copy, chord{}, true, func() {
				if found, ok := e.statement(); ok {
					e.copySpan(textedit.Span{Start: found.Start, End: found.End})
				}
			})
			menu.Separator()
			item(menu, "Delete empty lines", lucide.Trash2, chord{}, true, e.deleteEmptyLines)
			menu.Separator()
			item(menu, "Select all", EditorTextSelect, chord{primary, "a"}, true, func() { e.selectBytes(0, len(e.text())) })
		}).Icon(EditorEllipsis)
	})
}

// copySpan puts a part of the script on the clipboard and reports whether it is there.
func (e *sqlEditor) copySpan(span textedit.Span) bool {
	err := app.SetClipboardText(e.text()[span.Start:span.End])
	if err != nil {
		e.tab.workspace.toaster.Show(trf("Copy failed: %s", err.Error()), "", ui.ToastError)
	}
	return err == nil
}

func (e *sqlEditor) paste() { e.insert(e.clipboard()) }

func (e *sqlEditor) clipboard() string {
	value, err := app.ClipboardText()
	if err != nil && !errors.Is(err, app.ErrUnsupported) {
		e.tab.workspace.report(err)
	}
	return value
}

func (e *sqlEditor) insert(value string) {
	if value != "" {
		e.doc().Paste(value)
		e.view.Code.Reveal(e.caret())
	}
}

// pasteRestored pastes the SQL that program code on the clipboard puts together.
func (e *sqlEditor) pasteRestored() {
	source, w := e.clipboard(), e.tab.workspace
	if source == "" {
		return
	}
	request := parameterRequest{target: e.tab.at, SQL: source, Task: e.formatting.start(), Settings: prefs.script()}
	e.formatted, e.formattedAt = e.text(), e.selection()
	w.background.run(func() func() {
		var sql string
		err := w.core.call("editor.restore", request, &sql)
		return func() {
			switch {
			case !e.formatting.finish(request.Task) || e.wentOn():
				return
			case err != nil:
				w.report(err)
				return
			case sql == source:
				w.toaster.Show(tr("No concatenated SQL detected; pasted the original text"), "", ui.ToastDefault)
			default:
				w.toaster.Show(tr("Restored SQL from source code (undo to get the original text)"), "", ui.ToastDefault)
			}
			e.insert(sql)
		}
	})
}

// tableAtCaret is the table or view that is named where the caret is, if any.
func (e *sqlEditor) tableAtCaret() *databaseObject {
	caret := e.caret()
	for _, token := range e.highlight.tokens {
		if token.Start <= caret && caret <= token.End && (token.kind == wordToken || token.kind == quotedToken) {
			table, _ := e.tableAt(textedit.Span{Start: token.Start, End: token.End})
			return table
		}
	}
	return nil
}

// openDDL shows how the table was made in a tab of its own.
func (e *sqlEditor) openDDL(table databaseObject) { e.tab.workspace.openDDL(e.tab.at, table) }

func (w *workspace) openDDL(at target, table databaseObject) {
	at.Schema = table.Schema
	w.tableDDL(objectRequest{target: at, Name: table.Name, Kind: table.treeKind()}, func(sql string, err error) {
		if err != nil {
			w.report(err)
			return
		}
		w.openQuery(trf("DDL - %s", table.Name), at, sql)
	})
}
