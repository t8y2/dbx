package main

import (
	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// The colors of the web client's default theme: tokens.css, as a browser resolves it.
// They change when the theme does, so read them while painting and register what is
// made from them with themed.
var (
	paper, ink, mutedInk, hairline gfx.Color // --background, --foreground, --muted-foreground, --border
	primaryInk, onPrimary          gfx.Color // --primary, --primary-foreground
	chrome                         gfx.Color // --dbx-editor-toolbar and --sidebar: the bars inside the page
	bar                            gfx.Color // --dbx-chrome: the toolbar and the tab bar
	raised                         gfx.Color // --popover
	muted, accent                  gfx.Color // --muted, --accent: what the pointer is on
	fieldLine, ring                gfx.Color // --input, --ring
	danger, success, warning       gfx.Color
)

// shades picks a color for the theme being applied.
type shades func(light, dark gfx.Color) gfx.Color

func paintWith(pick shades) {
	paper = pick(gfx.RGB(255, 255, 255), gfx.RGB(19, 20, 22))
	ink = pick(gfx.RGB(10, 10, 10), gfx.RGB(215, 215, 219))
	mutedInk = pick(gfx.RGB(115, 115, 115), gfx.RGB(151, 152, 157))
	hairline = pick(gfx.RGB(229, 229, 229), gfx.RGBA(111, 111, 115, 0.28))
	primaryInk = pick(gfx.RGB(23, 23, 23), gfx.RGB(208, 208, 214))
	onPrimary = pick(gfx.RGB(250, 250, 250), gfx.RGB(19, 20, 22))
	chrome = pick(gfx.RGB(250, 250, 250), gfx.RGB(25, 25, 28))
	bar = pick(gfx.RGB(245, 245, 245), gfx.RGB(27, 27, 30))
	raised = pick(gfx.RGB(255, 255, 255), gfx.RGB(30, 30, 32))
	muted = pick(gfx.RGB(245, 245, 245), gfx.RGB(42, 42, 45))
	accent = pick(gfx.RGB(245, 245, 245), gfx.RGB(46, 47, 51))
	fieldLine = pick(gfx.RGB(229, 229, 229), gfx.RGBA(111, 111, 114, 0.34))
	ring = pick(gfx.RGB(161, 161, 161), gfx.RGB(133, 134, 139))
	danger = pick(gfx.RGB(231, 0, 11), gfx.RGB(243, 98, 95))
	jsonNameInk, jsonTextInk = pick(gfx.RGB(0, 114, 213), gfx.RGB(147, 197, 253)), pick(gfx.RGB(3, 161, 74), gfx.RGB(134, 239, 172))
	jsonNumberInk, jsonFlagInk = pick(gfx.RGB(217, 139, 9), gfx.RGB(251, 191, 36)), pick(gfx.RGB(16, 50, 80), gfx.RGB(196, 181, 253))
	otherTabInk = pick(gfx.RGB(21, 93, 252), gfx.RGB(81, 162, 255))
	success = pick(gfx.RGB(0, 166, 62), gfx.RGB(5, 223, 114))
	warning = gfx.RGB(254, 154, 0)
}

// controls is the theme of Viva's own controls, made from the colors above.
var controls ui.Theme

var _ = themed(func(pick shades) {
	theme := ui.LightTheme()
	if pick(gfx.Color{}, ink) == ink {
		theme = ui.DarkTheme()
	}
	theme.Background, theme.Foreground = paper, ink
	theme.Card, theme.CardForeground = paper, ink
	theme.Popover, theme.PopoverForeground = raised, ink
	theme.Muted, theme.MutedForeground = muted, mutedInk
	theme.Accent, theme.AccentForeground, theme.Hover = accent, ink, accent
	theme.Secondary, theme.SecondaryForeground = muted, ink
	theme.Border, theme.Input, theme.Ring = hairline, fieldLine, ring
	theme.Primary, theme.PrimaryForeground = primaryInk, onPrimary
	theme.Danger, theme.Success, theme.Warning = danger, success, warning
	theme.Metrics.RadiusControl, theme.Metrics.RadiusSurface = 6, 10
	theme.Tooltip = gfx.TooltipStyle{Radius: 6, PadX: 12, PadY: 6, FontSize: 12, Background: ink, Text: paper}
	controls = theme
})

// themeRevision counts the themes applied, for what keeps colors between paints.
var themeRevision int

var themedParts []func(shades)

// themed registers a function that sets variables made from the theme's colors. It runs
// before the first paint and at every change of theme.
func themed(part func(shades)) bool {
	themedParts = append(themedParts, part)
	return true
}

func applyTheme(dark bool) {
	pick := func(light, _ gfx.Color) gfx.Color { return light }
	if dark {
		pick = func(_, dark gfx.Color) gfx.Color { return dark }
	}
	paintWith(pick)
	for _, part := range themedParts {
		part(pick)
	}
	themeRevision++
}

func init() { applyTheme(false) }

// themeMode is what the user chose, in the words the core stores.
type themeMode string

const (
	lightMode  themeMode = "light"
	darkMode   themeMode = "dark"
	systemMode themeMode = "system"
)

// next is the mode after m on the theme button.
func (m themeMode) next() themeMode {
	switch m {
	case darkMode:
		return systemMode
	case systemMode:
		return lightMode
	}
	return darkMode
}

func (m themeMode) label() string {
	return tr(map[themeMode]string{lightMode: "Light", darkMode: "Dark", systemMode: "System"}[m])
}

// appearance is the theme in use. It belongs to the UI thread.
type appearance struct {
	mode   themeMode
	dark   bool
	system func() app.Appearance
}

// use switches to mode. Do it between paints: with ui.After, or before the first one.
func (a *appearance) use(mode themeMode) {
	a.mode = mode
	dark := mode == darkMode || mode == systemMode && a.system() == app.AppearanceDark
	if dark != a.dark {
		a.dark = dark
		applyTheme(dark)
	}
}

func (core *coreSession) themeMode() (themeMode, error) {
	var stored struct {
		ThemeMode themeMode `json:"themeMode"`
	}
	err := core.call("appearance.load", struct{}{}, &stored)
	switch stored.ThemeMode {
	case darkMode, systemMode:
		return stored.ThemeMode, err
	}
	return lightMode, err
}

func (core *coreSession) saveThemeMode(mode themeMode) error {
	return core.call("appearance.update", map[string]themeMode{"themeMode": mode}, new(any))
}

// setTheme switches the theme after this paint and keeps the choice.
func (w *workspace) setTheme(mode themeMode) {
	ui.After(func() { w.look.use(mode) })
	w.background.run(func() func() {
		err := w.core.saveThemeMode(mode)
		return func() { w.report(err) }
	})
}
