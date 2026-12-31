package main

import (
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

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
	button := ui.ButtonBase(b.label).Size(size, size).Shrink(0).Radius(8).Center().Disabled(b.disabled).Tooltip(b.tip)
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
			ui.Text(b.letter).Mono().FontSize(14).Bold().Color(color)
		}
	})
	return button.Clicked()
}

func (e *sqlEditor) declareBar() {
	busy := e.tab.busy
	empty := strings.TrimSpace(e.text()) == ""
	bar := ui.Row().FillWidth().Height(35).Shrink(0).PadX(12).Gap(2).Items(ui.Center).Background(chrome)
	bar.Children(func() {
		if (toolButton{icon: &EditorPlay, label: "Execute selection/query", tip: "Execute selection/query (Ctrl + ↵)",
			color: runInk, background: runTint, hover: runHover, disabled: busy || empty}).clicked() {
			e.runCurrent()
		}
		if (toolButton{icon: &EditorFastForward, label: "Execute all SQL", tip: "Execute all SQL (Alt + X)",
			color: runAllInk, disabled: busy || empty}).clicked() {
			e.runAll()
		}
		if e.tab.results.plan.loading {
			if (toolButton{icon: &lucide.Square, label: "Stop explain", tip: "Stop explain", color: danger, background: danger.WithAlpha(0.1)}).clicked() {
				e.tab.stopPlan()
			}
		} else if (toolButton{icon: &lucide.GitBranch, label: "Explain plan", tip: "Explain plan (Ctrl + E)",
			color: planInk, disabled: busy || empty}).clicked() {
			e.explain()
		}
		if name := analyzes(e.tab.databaseType()); name != "" {
			e.declareAnalyze(name, busy)
		}
		if (toolButton{icon: &EditorMessageSquareText, label: "Toggle line comment", tip: "Toggle line comment (Ctrl + /)",
			color: mutedInk, hover: muted, disabled: busy || empty}).clicked() {
			e.toggleComment()
			e.focus = true
		}
		layOut := toolButton{icon: &EditorAlignLeft, label: "Format SQL", tip: "Format SQL (Ctrl + Shift + F)", color: amberInk, disabled: busy || empty}
		if e.formatting.slow() {
			layOut = toolButton{label: "Cancel", tip: "Cancel", color: amberInk, running: true}
		}
		switch clicked := layOut.clicked(); {
		case clicked && layOut.running:
			e.formatting.cancel(e.tab.workspace)
		case clicked:
			e.format()
		}
		if (toolButton{icon: &lucide.Minimize2, label: "Compress SQL", tip: "Compress SQL",
			color: amberInk, disabled: busy || empty}).clicked() {
			e.compress()
		}
		letters := toolButton{letter: "A", label: "Use lower-case SQL keywords", tip: "Use lower-case SQL keywords", color: faded(amberInk, 0.7), hover: faded(amberTint, 0.1)}
		if prefs.lowerCase() {
			letters = toolButton{letter: "a", label: "Use upper-case SQL keywords", tip: "Use upper-case SQL keywords", color: amberStrong, background: faded(amberTint, 0.1), hover: faded(amberTint, 0.2)}
		}
		if letters.clicked() {
			keywords := "lower"
			if prefs.lowerCase() {
				keywords = "upper"
			}
			e.tab.workspace.keepPreferences(func(p *preferences) { p.Formatter = p.Formatter.with("keywordCase", keywords) })
			e.recaseKeywords(keywords == "lower")
		}
		wrap := toolButton{icon: &EditorWrapText, label: "Word wrap", tip: "Word wrap", color: faded(mutedInk, 0.5), hover: muted}
		if prefs.WordWrap {
			wrap.color, wrap.background, wrap.hover = wrapInk, faded(skyTint, 0.1), faded(skyTint, 0.2)
		}
		if wrap.clicked() {
			e.tab.workspace.keepPreferences(func(p *preferences) { p.WordWrap = !p.WordWrap })
			e.focus = true
		}
		save := "Save to SQL Library (Ctrl + S)"
		if e.path != "" {
			save = "Save to Original File (Ctrl + S)"
		}
		if (toolButton{icon: &EditorSave, label: "Save SQL", tip: save, color: saveInk, disabled: empty}).clicked() {
			e.save()
		}
		if (toolButton{icon: &EditorFolderOpen, label: "Open SQL file", tip: "Open SQL file", color: openInk}).clicked() {
			e.open()
		}
		if (toolButton{icon: &lucide.Download, label: "Import Result Archive", tip: "Import Result Archive", color: cyanInk}).clicked() {
			ui.After(e.tab.workspace.openArchive)
		}
		ui.Spacer()
		ui.Row().Gap(8).Items(ui.Center).MinWidth(0).Children(func() { e.target.declare(e.tab) })
	})
	ui.Row().FillWidth().Height(1).Shrink(0).Background(hairline)
}

// compress takes out the comments and line breaks of the selection or the script.
func (e *sqlEditor) compress() {
	span := e.selection()
	if span.Start == span.End {
		span.Start, span.End = 0, len(e.text())
	}
	e.rewrite(span, e.dialect.compress(e.text()[span.Start:span.End]))
}

// recaseKeywords gives the keywords of the selection or the script the chosen case.
func (e *sqlEditor) recaseKeywords(lower bool) {
	span := e.selection()
	if span.Start == span.End {
		span.Start, span.End = 0, len(e.text())
	}
	e.rewrite(span, e.dialect.recase(e.text()[span.Start:span.End], lower))
}
