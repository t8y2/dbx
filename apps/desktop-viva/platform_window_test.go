package main

import (
	"testing"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"
)

// openWindow paints the start page of a workspace that has no connections.
func openWindow(t *testing.T, w *workspace, canvas *gfx.Canvas) *app.Driver {
	t.Helper()
	config, page := w.window()
	driver, err := app.NewDriver(desktop.Configure(ui.NewPage(page), config), canvas)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(driver.Close)
	return driver
}

func TestBarIsTheTitlebar(t *testing.T) {
	defer func(before bool) { ownTitlebar = before }(ownTitlebar)
	ownTitlebar = true
	canvas := &gfx.Canvas{}
	driver := openWindow(t, &workspace{}, canvas)
	left, right := canvas.TitlebarInsets()
	if left+right == 0 {
		t.Fatal("no room for the buttons of the window")
	}
	for _, hit := range canvas.Hits() {
		if hit.Label == "DBX" && hit.Bounds.X < left || hit.Label == "Settings" && hit.Bounds.X+hit.Bounds.Width > 1400-right {
			t.Errorf("%s at %v is under the buttons of the window (%v, %v)", hit.Label, hit.Bounds, left, right)
		}
	}
	if kind := driver.PressAt(700, 20); kind != app.PressMove {
		t.Errorf("a press on the empty part of the bar is %v", kind)
	}
	if kind := driver.PressAt(1400-right-20, 20); kind != app.PressControl {
		t.Error("a press on Settings moves the window")
	}
}
