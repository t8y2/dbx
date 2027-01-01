package main

import (
	"cmp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

func faded(c ui.Color, alpha float32) ui.Color {
	c.Alpha *= alpha
	return c
}

// toolButton is one of the small icon buttons of the bar.
type toolButton struct {
	icon       *gfx.Icon
	letter     string // in place of an icon
	label, tip string
	color      ui.Color
	background ui.Color
	hover      ui.Color
	disabled   bool
	running    bool // it turns, and a click stops it
}

func (b toolButton) clicked() bool { return b.sized(24, 14) }

// sized declares the button in a square of size around an icon of its own size.
func (b toolButton) sized(size, icon float32) bool {
	color := b.color
	if b.disabled {
		color = faded(color, 0.5)
	}
	if b.hover.Alpha == 0 {
		b.hover = faded(b.color, 0.1)
	}
	button := ui.ButtonBase(tr(b.label)).Size(size, size).Shrink(0).Radius(8).Center().Disabled(b.disabled).Tooltip(language.Text(b.tip))
	if b.background.Alpha > 0 {
		button = button.Background(b.background)
	}
	if !b.disabled {
		button = button.Hover(ui.Look{}.Background(b.hover))
	}
	button.Children(func() {
		if b.running {
			ui.Spinner().Size(icon, icon)
		} else if b.icon != nil {
			ui.Icon(*b.icon).Size(icon, icon).Color(color)
		} else {
			ui.Text(tr(b.letter)).Mono().FontSize(14).Bold().Color(color)
		}
	})
	return button.Clicked()
}

func (e *sqlEditor) declareBar() {
	e.tab.follow()
	if e.expanding != nil {
		e.expanding()
	}
	busy := e.tab.busy
	empty := strings.TrimSpace(e.text()) == ""
	bar := ui.Row().FillWidth().Height(35).Shrink(0).PadX(12).Gap(2).Items(ui.Center).Background(chrome).
		Draw(func(d *ui.DrawContext) {
			if e.barWidth != d.Rect.Width {
				e.barWidth = d.Rect.Width
				d.Canvas.RequestFrame()
			}
		})
	bar.Children(func() {
		if e.tab.stoppable() {
			stop := toolButton{icon: &filledSquare, label: "Stop query", tip: tr("Stop query"), color: danger, background: faded(danger, 0.1), hover: faded(danger, 0.2), disabled: e.tab.session.stopping}
			if stop.clicked() {
				e.tab.stop()
			}
		} else if (toolButton{icon: &EditorPlay, label: "Execute selection/query", tip: withKeys("Execute selection/query (%s)", "executeSql", keyHint),
			color: runInk, background: runTint, hover: runHover, disabled: busy || empty}).clicked() {
			e.runCurrent()
		}
		if e.tab.speaksMongo() {
			e.declareLanguage()
		}
		if (toolButton{icon: &EditorFastForward, label: "Execute all SQL", tip: withKeys("Execute all SQL (%s)", "executeAllSql", keyHint),
			color: runAllInk, disabled: busy || empty}).clicked() {
			e.runAll()
		}
		if (toolButton{icon: &lucide.SquarePlay, label: "Execute SQL in new result tab", tip: withKeys("Execute SQL in new result tab (%s)", "executeSqlInNewResultTab", keyHint),
			color: apartInk, disabled: busy || empty}).clicked() {
			e.runApart()
		}
		if e.tab.speaksMongo() || takesRequests(e.tab.databaseType()) {
			// A find() explains itself, and a search is profiled.
		} else if e.tab.speaksRedis() {
			e.tab.workspace.declareRedisGuard() // there are no plans
		} else if e.tab.results.plan.loading {
			if (toolButton{icon: &lucide.Square, label: "Stop explain", tip: tr("Stop explain"), color: danger, background: danger.WithAlpha(0.1)}).clicked() {
				e.tab.stopPlan()
			}
		} else if (toolButton{icon: &lucide.GitBranch, label: "Explain plan", tip: withKeys("Explain plan (%s)", "explainSql", keyHint),
			color: planInk, disabled: busy || empty}).clicked() {
			e.explain()
		}
		_, _, previewable := e.previewed()
		narrow := e.narrowness()
		if previewable && narrow == 0 {
			if (toolButton{icon: &lucide.Eye, label: "Preview changes", tip: trIn("editor.previewChanges", "Preview changes"), color: previewInk, disabled: busy}).clicked() {
				e.previewChanges()
			}
		}
		if name := analyzes(e.tab.databaseType()); name != "" && narrow < 3 {
			e.declareAnalyze(name, busy)
		}
		if (toolButton{icon: &EditorMessageSquareText, label: "Toggle line comment", tip: withKeys("Toggle line comment (%s)", "toggleLineComment", keyHint),
			color: mutedInk, hover: muted, disabled: busy || empty}).clicked() {
			e.toggleComment()
			e.focus = true
		}
		if narrow < 2 && !e.tab.speaksRedis() {
			layOut := toolButton{icon: &EditorAlignLeft, label: "Format SQL", tip: withKeys("Format SQL (%s)", "formatSql", keyHint), color: amberInk, disabled: busy || empty}
			if e.formatting.slow() {
				layOut = toolButton{label: "Cancel", tip: tr("Cancel"), color: amberInk, running: true}
			}
			switch clicked := layOut.clicked(); {
			case clicked && layOut.running:
				e.formatting.cancel(e.tab.workspace)
			case clicked:
				e.format()
			}
		}
		if narrow == 0 {
			e.declareRareTools(busy || empty)
		}
		if e.tab.source != nil {
			e.tab.source.declareButtons(e.tab)
			if narrow > 0 {
				e.declareMoreTools(busy || empty, narrow)
			}
			ui.Spacer()
			ui.Row().Gap(8).Items(ui.Center).MinWidth(0).Children(func() { e.target.declare(e.tab, narrow) })
			return
		}
		save := withKeys("Save to SQL Library (%s)", "saveSql", keyHint)
		if e.path != "" {
			save = withKeys("Save to Original File (%s)", "saveSql", keyHint)
		}
		if (toolButton{icon: &EditorSave, label: "Save SQL", tip: save, color: saveInk, disabled: empty}).clicked() {
			e.save()
		}
		if narrow == 0 {
			if (toolButton{icon: &EditorFolderOpen, label: "Open SQL file", tip: tr("Open SQL file"), color: openInk}).clicked() {
				e.open()
			}
			if (toolButton{icon: &lucide.Download, label: "Import Result Archive", tip: tr("Import Result Archive"), color: cyanInk}).clicked() {
				ui.After(e.tab.workspace.openArchive)
			}
			if (toolButton{icon: &EditorClipboardPaste, label: "ExPaste: paste as IN condition", tip: tr("ExPaste: paste as IN condition"), color: tealInk, disabled: e.shell() || e.tab.speaksRedis()}).clicked() {
				e.pasteInCondition()
			}
			if (toolButton{icon: &lucide.CirclePlay, label: "Multi-db execute", tip: tr("Multi-db execute"), color: primaryInk, disabled: busy || empty}).clicked() {
				ui.After(e.runOnSeveral)
			}
		} else {
			e.declareMoreTools(busy || empty, narrow)
		}
		e.declareTransaction()
		ui.Spacer()
		ui.Row().Gap(8).Items(ui.Center).MinWidth(0).Children(func() { e.target.declare(e.tab, narrow) })
	})
	ui.Row().FillWidth().Height(1).Shrink(0).Background(hairline)
	e.tab.session.declareNotice()
}

// narrowness is how much the bar folds away because its pane is narrow, as the tiers of
// editorToolbarTier.ts: nothing, the tools that are used less, the formatter and the button
// that clears the database too, or even the choice of the schema and of measured plans.
func (e *sqlEditor) narrowness() int {
	at := e.tab.at
	const (
		tool    = 26
		padding = 24 + 26 // with the gaps between the pickers
	)
	pickers := float32(0)
	for i, label := range []string{e.tab.workspace.connectionName(at.ConnectionID), cmp.Or(at.Database, tr("Select database")), cmp.Or(at.Schema, tr("Select schema"))} {
		if i > 0 && (takesRequests(e.tab.databaseType()) || vectorProducts[e.tab.databaseType()] != "") {
			break
		}
		if i == 2 && !(e.tab.hasSchemas() && e.tab.workspace.hasSchemas(at.ConnectionID)) {
			continue
		}
		pickers += 52 + ui.Canvas().TextWidthStyle(label, gfx.TextStyle{Size: 12, Weight: gfx.WeightMedium})
	}
	always := float32(padding + 6*tool)
	if analyzes(e.tab.databaseType()) != "" {
		always += tool
	}
	if slices.Contains(transactional, e.tab.databaseType()) {
		always += 1.7 * tool
	}
	if e.tab.uncommitted() {
		always += 2 * tool
	}
	if e.tab.source != nil {
		always += 6 * tool // its button that writes has a label, and it can be read again
	}
	switch room := e.barWidth - always; {
	case e.barWidth == 0 || room >= pickers+10*tool:
		return 0
	case room >= pickers+3*tool:
		return 1
	case room >= 3*68+tool: // the pickers cut off their names
		return 2
	}
	return 3
}

func (e *sqlEditor) declareRareTools(idle bool) {
	if (toolButton{icon: &lucide.Minimize2, label: "Compress SQL", tip: tr("Compress SQL"),
		color: amberInk, disabled: idle}).clicked() {
		e.compress()
	}
	if (toolButton{icon: &lucide.FoldVertical, label: "Fold all", tip: withKeys("Fold all (%s)", "foldAll", keyHint), color: mutedInk, hover: muted, disabled: idle}).clicked() {
		e.foldAll()
		e.focus = true
	}
	if (toolButton{icon: &lucide.UnfoldVertical, label: "Unfold all", tip: withKeys("Unfold all (%s)", "unfoldAll", keyHint), color: mutedInk, hover: muted, disabled: idle}).clicked() {
		e.unfoldAll()
		e.focus = true
	}
	letters := toolButton{letter: "A", label: "Use lower-case SQL keywords", tip: tr("Use lower-case SQL keywords"), color: faded(amberInk, 0.7), hover: faded(amberTint, 0.1)}
	if prefs.lowerCase() {
		letters = toolButton{letter: "a", label: "Use upper-case SQL keywords", tip: tr("Use upper-case SQL keywords"), color: amberStrong, background: faded(amberTint, 0.1), hover: faded(amberTint, 0.2)}
	}
	if letters.clicked() {
		e.toggleCaseOfKeywords()
	}
	wrap := toolButton{icon: &EditorWrapText, label: "Word wrap", tip: tr("Word wrap"), color: faded(mutedInk, 0.5), hover: muted}
	if prefs.WordWrap {
		wrap.color, wrap.background, wrap.hover = wrapInk, faded(skyTint, 0.1), faded(skyTint, 0.2)
	}
	if wrap.clicked() {
		e.toggleWordWrap()
	}
	check := toolButton{icon: &diagnosticsIcon, label: "SQL semantic diagnostics: Off (click to enable)", color: faded(mutedInk, 0.5), hover: muted}
	if prefs.Diagnostics != diagnosticsOff {
		check = toolButton{icon: &diagnosticsIcon, label: "SQL semantic diagnostics: On (click to disable)", color: labelsInk, background: faded(labelsTint, 0.1), hover: faded(labelsTint, 0.2)}
	}
	check.tip = tr(check.label)
	if check.clicked() {
		e.tab.workspace.keepPreferences(func(p *preferences) {
			if p.Diagnostics == diagnosticsOff {
				p.Diagnostics = "enabled"
			} else {
				p.Diagnostics = diagnosticsOff
			}
		})
	}
	hints := toolButton{icon: &insertHintsIcon, label: "INSERT column hints: Off (click to enable)", color: faded(mutedInk, 0.5), hover: muted}
	if prefs.InsertHints {
		hints = toolButton{icon: &insertHintsIcon, label: "INSERT column hints: On (click to disable)", color: openInk, background: faded(skyTint, 0.1), hover: faded(skyTint, 0.2)}
	}
	hints.tip = tr(hints.label)
	if hints.clicked() {
		e.tab.workspace.keepPreferences(func(p *preferences) { p.InsertHints = !p.InsertHints })
	}
}

// declareMoreTools is the menu with the tools that have no room.
func (e *sqlEditor) declareMoreTools(idle bool, narrow int) {
	more := ui.ButtonBase(tr("More actions")).Size(24, 24).Shrink(0).Radius(8).Center().Tooltip(tr("More actions")).Hover(ui.Look{}.Background(muted))
	more.Children(func() { ui.Icon(lucide.Ellipsis).Size(14, 14).Color(mutedInk) })
	if more.Clicked() {
		e.more = !e.more
	}
	ui.Menu(more, &e.more, func(menu *ui.MenuItems) {
		if name := analyzes(e.tab.databaseType()); name != "" && narrow > 2 && menu.Item(tr(name)).Checked(e.analyze).Clicked() {
			e.analyze = !e.analyze
		}
		if _, _, previewable := e.previewed(); previewable && menu.Item(trIn("editor.previewChanges", "Preview changes")).Icon(lucide.Eye).Disabled(e.tab.busy).Clicked() {
			ui.After(e.previewChanges)
		}
		if narrow > 1 && menu.Item(tr("Format SQL")).Icon(EditorAlignLeft).Disabled(idle).Clicked() {
			ui.After(e.format)
		}
		if menu.Item(tr("Compress SQL")).Icon(lucide.Minimize2).Disabled(idle).Clicked() {
			ui.After(e.compress)
		}
		if menu.Item(tr("Fold all")).Icon(lucide.FoldVertical).Disabled(idle).Clicked() {
			ui.After(e.foldAll)
		}
		if menu.Item(tr("Unfold all")).Icon(lucide.UnfoldVertical).Disabled(idle).Clicked() {
			ui.After(e.unfoldAll)
		}
		letters := "Use lower-case SQL keywords"
		if prefs.lowerCase() {
			letters = "Use upper-case SQL keywords"
		}
		if menu.Item(tr(letters)).Clicked() {
			e.toggleCaseOfKeywords()
		}
		if menu.Item(tr("Word wrap")).Icon(EditorWrapText).Checked(prefs.WordWrap).Clicked() {
			e.toggleWordWrap()
		}
		if menu.Item(tr("Open SQL file")).Icon(EditorFolderOpen).Clicked() {
			ui.After(e.open)
		}
		if menu.Item(tr("Import Result Archive")).Icon(lucide.Download).Clicked() {
			ui.After(e.tab.workspace.openArchive)
		}
		if menu.Item(tr("ExPaste: paste as IN condition")).Icon(EditorClipboardPaste).Disabled(e.shell() || e.tab.speaksRedis()).Clicked() {
			ui.After(e.pasteInCondition)
		}
		if e.tab.source == nil && menu.Item(tr("Multi-db execute")).Icon(lucide.CirclePlay).Disabled(idle).Clicked() {
			ui.After(e.runOnSeveral)
		}
		if at := e.tab.at; narrow > 1 && at.Database != "" && menu.Item(tr("Clear database")).Icon(lucide.X).Clicked() {
			ui.After(func() { e.tab.retarget(target{ConnectionID: at.ConnectionID}) })
		}
	})
}

func (e *sqlEditor) toggleCaseOfKeywords() {
	keywords := "lower"
	if prefs.lowerCase() {
		keywords = "upper"
	}
	e.tab.workspace.keepPreferences(func(p *preferences) { p.Formatter = p.Formatter.with("keywordCase", keywords) })
	e.recaseKeywords(keywords == "lower")
}

func (e *sqlEditor) toggleWordWrap() {
	e.tab.workspace.keepPreferences(func(p *preferences) { p.WordWrap = !p.WordWrap })
	e.focus = true
}

// compress takes out the comments and line breaks of the selection or the script.
func (e *sqlEditor) compress() {
	span := e.selection()
	if span.Start == span.End {
		span.Start, span.End = 0, len(e.text())
	}
	if e.tab.requests() {
		e.rewrite(span, compressRequests(e.text()[span.Start:span.End]))
		return
	}
	e.rewrite(span, e.dialect.compress(e.text()[span.Start:span.End]))
}

// recaseKeywords gives the keywords of the selection or the script the chosen case.
func (e *sqlEditor) recaseKeywords(lower bool) {
	if e.shell() || e.tab.requests() {
		return // its names are what they are
	}
	span := e.selection()
	if span.Start == span.End {
		span.Start, span.End = 0, len(e.text())
	}
	e.rewrite(span, e.dialect.recase(e.text()[span.Start:span.End], lower))
}
