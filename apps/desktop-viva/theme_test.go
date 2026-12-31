package main

import (
	"testing"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
)

func TestThemeFollowsTheSystemOnlyWhenAsked(t *testing.T) {
	system := app.AppearanceDark
	look := appearance{mode: lightMode, system: func() app.Appearance { return system }}
	defer applyTheme(false)

	light := paper
	look.use(systemMode)
	if !look.dark || paper == light || gridStyle.Background != paper || controls.Background != paper {
		t.Fatal("the system's dark look was not applied to every part")
	}
	system = app.AppearanceLight
	look.use(look.mode)
	if look.dark || paper != light || typeColors[integerType] != gfx.RGB(0x1d, 0x4e, 0xd8) {
		t.Fatal("the switch back to the light look was not applied to every part")
	}
	system = app.AppearanceDark
	look.use(lightMode)
	if look.dark {
		t.Fatal("a chosen light theme followed the system")
	}
}

func TestThemeButtonCyclesAsTheWebClientDoes(t *testing.T) {
	mode := lightMode
	for _, want := range []themeMode{darkMode, systemMode, lightMode} {
		if mode = mode.next(); mode != want {
			t.Fatalf("next is %s, want %s", mode, want)
		}
	}
}
