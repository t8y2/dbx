package main

import (
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/ui"
)

// codeInk names the colors of SQL. They are looked up while painting, so a change of
// theme needs nothing read again.
type codeInk uint8

const (
	plainInk codeInk = iota
	keywordInk
	typeInk
	builtinInk
	identifierInk
	tableInk
	stringInk
	numberInk
	noteInk
	operatorInk
	codeInkCount
)

// The editor's colors: the web client's default editor themes, which are VS Code's for a
// light window and One Dark for a dark one.
var (
	codeColors [codeInkCount]ui.Color
	codePaper  ui.Color
	caretInk   ui.Color
	codeStyle  components.CodeEditorStyle
)

// The hues of the editor's bar and of what opens over the text.
var (
	runInk, runAllInk               ui.Color
	runTint, runHover               ui.Color
	tealInk                         ui.Color
	apartInk                        ui.Color
	previewInk                      ui.Color
	labelsInk, labelsTint           ui.Color
	transactionInk, transactionTint ui.Color
	amberInk, amberStrong           ui.Color
	wrapInk, saveInk, openInk       ui.Color
	cyanInk                         ui.Color
	popupBorder, popupSelected      ui.Color
	popupDetail, popupMatch         ui.Color
	frameLine                       = ui.RGBA(34, 197, 94, 0.75)
	matchFill, matchLine            = ui.RGBA(59, 130, 246, 0.07), ui.RGBA(59, 130, 246, 0.24)
	pairFill                        = ui.RGBA(140, 140, 140, 0.3)
	aliasFill, aliasLine            = ui.RGBA(34, 139, 74, 0.16), ui.RGBA(34, 139, 74, 0.28)
	renameFill, renameLine          = ui.RGBA(59, 130, 246, 0.16), ui.RGBA(59, 130, 246, 0.45)
	renameActiveFill                = ui.RGBA(59, 130, 246, 0.26)
	renameActiveLine                = ui.RGBA(59, 130, 246, 0.8)
	databaseTint, schemaTint        = ui.RGB(234, 179, 8), ui.RGB(245, 158, 11)
	amberTint, skyTint              = ui.RGB(245, 158, 11), ui.RGB(14, 165, 233)
	succeededFill, failedFill       = ui.RGB(5, 150, 105), ui.RGB(220, 38, 38)
)

// selectionFill is behind selected code and selected text of a reply, in both themes.
var selectionFill = ui.RGBA(148, 163, 184, 0.38)

var _ = themed(func(pick shades) {
	codeColors = [codeInkCount]ui.Color{
		plainInk:      pick(ui.RGB(56, 58, 66), ui.RGB(171, 178, 191)),
		keywordInk:    pick(ui.RGB(0, 0, 255), ui.RGB(198, 120, 221)),
		typeInk:       pick(ui.RGB(38, 127, 153), ui.RGB(229, 192, 123)),
		builtinInk:    pick(ui.RGB(0, 0, 255), ui.RGB(209, 154, 102)),
		identifierInk: pick(ui.RGB(0, 112, 193), ui.RGB(224, 108, 117)),
		tableInk:      ui.RGB(180, 83, 11),
		stringInk:     pick(ui.RGB(163, 21, 21), ui.RGB(152, 195, 121)),
		numberInk:     pick(ui.RGB(9, 134, 88), ui.RGB(229, 192, 123)),
		noteInk:       pick(ui.RGB(0, 128, 0), ui.RGB(125, 135, 153)),
		operatorInk:   pick(ui.RGB(56, 58, 66), ui.RGB(86, 182, 194)),
	}
	codePaper = pick(paper, ui.RGB(40, 44, 52))
	caretInk = pick(ui.RGB(0, 0, 0), ui.RGB(82, 139, 255))
	codeStyle = components.CodeEditorStyle{
		Flush: true, LineHeight: prefs.codeLine(), NaturalPitch: true, TextInset: 2, ScrollPastEnd: true,
		Foreground: codeColors[plainInk], Background: codePaper,
		CurrentLine: pick(ui.RGB(232, 232, 232), ui.RGB(56, 63, 75)), GutterBorder: selectionFill, Selection: selectionFill,
		LineNumber: pick(ui.RGB(35, 120, 147), ui.RGB(125, 135, 153)), CurrentLineNumber: pick(ui.RGB(11, 33, 111), ui.RGB(125, 135, 153)),
		Bracket: pick(ui.RGBA(50, 140, 130, 0.32), ui.RGBA(186, 208, 248, 0.28)),
		Match:   ui.RGBA(255, 255, 0, 0.33), CurrentMatch: ui.RGBA(255, 106, 0, 0.33),
		Bars: components.ScrollBarStyle{Size: 10, Inset: 3}, Thumb: pick(ui.RGB(181, 181, 181), ui.RGB(92, 95, 102)),
	}
	runInk, runAllInk = pick(ui.RGB(4, 120, 87), ui.RGB(110, 231, 183)), pick(ui.RGB(5, 150, 105), ui.RGB(110, 231, 183))
	transactionInk, transactionTint = pick(ui.RGB(245, 73, 0), ui.RGB(255, 184, 106)), pick(ui.RGB(255, 237, 212), ui.RGBA(126, 42, 12, 0.3))
	tealInk = pick(ui.RGB(0, 150, 137), ui.RGB(70, 236, 213))
	previewInk = ui.RGB(0, 132, 209)
	labelsInk, labelsTint = pick(ui.RGB(0, 153, 102), ui.RGB(94, 233, 181)), ui.RGB(0, 188, 125)
	apartInk = pick(ui.RGB(127, 34, 254), ui.RGB(196, 180, 255))
	runTint, runHover = ui.RGBA(16, 185, 129, 0.1), ui.RGBA(16, 185, 129, 0.2)
	amberInk, amberStrong = pick(ui.RGB(217, 119, 6), ui.RGB(252, 211, 77)), pick(ui.RGB(180, 83, 9), ui.RGB(252, 211, 77))
	wrapInk = pick(ui.RGB(3, 105, 161), ui.RGB(125, 211, 252))
	saveInk, openInk = pick(ui.RGB(37, 99, 235), ui.RGB(147, 197, 253)), pick(ui.RGB(2, 132, 199), ui.RGB(125, 211, 252))
	cyanInk = pick(ui.RGB(0, 146, 184), ui.RGB(83, 234, 253))
	popupBorder = pick(ui.RGB(183, 183, 183), ui.RGBA(158, 158, 163, 0.41))
	popupSelected = pick(ui.RGB(219, 219, 219), ui.RGB(51, 51, 54))
	popupDetail = pick(ui.RGB(76, 76, 76), mutedInk)
	popupMatch = pick(ui.RGB(24, 128, 247), ui.RGB(96, 165, 250))
})
