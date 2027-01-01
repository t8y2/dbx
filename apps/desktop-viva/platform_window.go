package main

import (
	"cmp"
	"fmt"
	"hash/fnv"
	"log"
	"runtime"
	"sync/atomic"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/app/singleinstance"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"
)

const defaultTitle = "DBX Viva Query"

const barHeight = 40 // of the bar across the top of the window

// ownTitlebar says that the bar of the window is its title bar, as in the desktop client:
// on macOS beside the system's buttons, on Windows with buttons Viva draws. The window
// manager of a Linux desktop puts its own title bar above.
var ownTitlebar = runtime.GOOS != "linux"

func (w *workspace) window() (app.Config, ui.PageConfig) {
	w.web.OnReady = func() {
		w.webReady = true
		w.background.invalidate.Invalidate()
	}
	config := app.Config{Title: cmp.Or(prefs.WindowTitle, defaultTitle), Width: 1400, Height: 780, OnModifierRelease: w.modifierReleased, OnFocusLost: w.focusLost, OnCloseRequest: w.requestClose, Web: &w.web}
	place := &w.panes.layout.Window
	if place.Width > 0 && place.Height > 0 {
		config.Width, config.Height, config.Maximized = place.Width, place.Height, place.Maximized
		config.Origin = &gfx.Point{X: place.X, Y: place.Y}
	}
	// It is written with the next change of the layout, and as the client ends.
	config.OnFrameChange = func(r gfx.Rect) {
		place.X, place.Y, place.Width, place.Height = r.X, r.Y, int(r.Width), int(r.Height)
	}
	config.OnResize = func(size gfx.Size) {
		if !place.Maximized {
			place.Width, place.Height = int(size.Width), int(size.Height)
		}
	}
	config.OnMaximize = func(maximized bool) { place.Maximized = maximized }
	config.OnKey, config.OnShortcut = w.settings.keys.take, w.settings.keys.take
	if !prefs.SmallWindow { // pages are made for no less, but a tiling window manager may know better
		config.MinWidth, config.MinHeight = 760, 600
	}
	if ownTitlebar {
		config.WindowMode, config.TitlebarHeight = app.WindowCustomTitlebar, barHeight
		config.WindowControls = func() app.WindowControlsStyle {
			return app.WindowControlsStyle{
				Foreground: ink, Hover: ink.WithAlpha(0.1), Pressed: ink.WithAlpha(0.18),
				Close: ui.RGB(251, 44, 54), CloseForeground: ui.RGB(255, 255, 255),
			}
		}
	}
	return config, ui.PageConfig{View: w.view, Theme: &controls, EllipsisTooltips: true, EditMenu: &textMenu, Invalidator: &w.background.invalidate}
}

// titlebarSpace is what the content of the bar keeps free at its ends, where the buttons
// of the window may be.
func titlebarSpace() (left, right float32) {
	left, right = ui.TitlebarInsets()
	return max(left, 8), max(right, 8)
}

// show opens the window and returns when it is closed. opened is given the window.
func (w *workspace) show(opened func(*app.Window)) error {
	return app.RunApplication(func(application *app.Application) error {
		// Command+Q and the Dock end the program without closing a window.
		application.OnQuitRequest(w.quitShown)
		window, page := w.window()
		native, err := desktop.OpenWindow(application, window, page)
		if err == nil {
			w.native = native
			opened(native)
			w.openTray(application, native, w.asked)
		}
		return err
	})
}

// onlyWindow is the claim to be the one client on the data of the user: two would each keep
// the open tabs and undo what the other kept. A later start shows the window of the first.
type onlyWindow struct {
	claim  *singleinstance.Instance
	window atomic.Pointer[app.Window]
}

// take reports whether there is no other client on the directory.
func (o *onlyWindow) take(directory string) bool {
	name := fnv.New64a()
	name.Write([]byte(directory))
	claim, first, err := singleinstance.SingleInstanceWithOptions(fmt.Sprintf("com.dbx.viva.%x", name.Sum64()), nil,
		func(singleinstance.Launch) {
			if window := o.window.Load(); window != nil {
				window.Show()
			}
		}, singleinstance.Options{AllowForeground: true})
	if err != nil {
		log.Print("look for a running client: ", err) // which is no reason not to start
		return true
	}
	o.claim = claim
	return first
}

// showFailure tells why the client did not start or what stopped it: a program opened from
// the desktop has nobody reading what it prints.
func showFailure(failure error) {
	title, details := "DBX cannot start", failure.Error()
	if log := crashLog.Load(); log != nil {
		title = "DBX stopped because of an error"
		details += trf("\n\nYour SQL is kept and comes back the next time DBX starts. What happened is in %s", *log)
	}
	config := app.Config{Title: "DBX Viva", Width: 520, Height: 220}
	_ = app.RunApplication(func(application *app.Application) error {
		_, err := desktop.OpenWindow(application, config, ui.PageConfig{Theme: &controls, View: func() {
			ui.Column().Fill().Pad(24).Gap(12).Background(paper).Children(func() {
				ui.Text(tr(title)).FontSize(16).Weight(ui.WeightMedium).Color(ink)
				ui.Scroll().Basis(0).Grow(1).FillWidth().Children(func() {
					ui.Wrap(details).FontSize(13).LineHeight(20).Color(ink).FillWidth()
				})
				ui.Row().FillWidth().Justify(ui.End).Children(func() {
					if textButton(tr("Close"), primaryButton, nil).Clicked() {
						application.Quit()
					}
				})
			})
		}})
		return err
	})
}
