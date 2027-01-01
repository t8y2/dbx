package main

import (
	"bytes"
	_ "embed"
	"errors"
	"image"
	"image/draw"
	"image/png"
	"runtime"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
)

// The desktop client stays in the tray when its window is closed, unless the user chooses
// otherwise, and then goes on with what it does, its backups among it.

// windowChoices is what of the settings of the desktop client says what closing does.
type windowChoices struct {
	TrayIcon    bool `json:"show_tray_icon"`
	StartHidden bool `json:"minimize_to_tray_on_start"`
	QuitOnClose bool `json:"quit_on_close"`
	CloseAsked  bool `json:"close_action_prompted"` // the user has said what the close button does
}

var defaultWindowChoices = windowChoices{TrayIcon: true}

type trayState struct {
	choices     windowChoices
	application *app.Application // nil until the window is open
	window      trayWindow
	item        *app.StatusItem // the icon, where it shows
	// closes is how to close the window, while the user is asked what closing is to do.
	closes func()
}

// trayWindow is what the tray does with the window.
type trayWindow interface {
	Show()
	Hide()
}

var (
	//go:embed brand/dbx.png
	trayPicture []byte
	// macOS colors the shape for its menu bar.
	//go:embed brand/tray-macos-template.png
	trayTemplate []byte
)

func trayIcon() (app.StatusIcon, error) {
	picture, template := trayPicture, runtime.GOOS == "darwin"
	if template {
		picture = trayTemplate
	}
	decoded, err := png.Decode(bytes.NewReader(picture))
	if err != nil {
		return app.StatusIcon{}, err
	}
	pixels := image.NewNRGBA(image.Rect(0, 0, decoded.Bounds().Dx(), decoded.Bounds().Dy()))
	draw.Draw(pixels, pixels.Rect, decoded, decoded.Bounds().Min, draw.Src)
	return app.StatusIcon{Size: pixels.Rect.Dx(), RGBA: pixels.Pix, Template: template}, nil
}

func (w *workspace) loadWindowChoices() {
	w.tray.choices = defaultWindowChoices
	w.report(w.core.call("window.choices", struct{}{}, &w.tray.choices))
}

// chooseWindow takes what closing is to do from now on.
func (w *workspace) chooseWindow(choices windowChoices) {
	w.tray.choices = choices
	w.showTray()
	w.background.run(func() func() {
		err := w.core.call("window.keepChoices", choices, new(any))
		return func() { w.report(err) }
	})
}

// openTray puts the icon in the tray once the window is open. A window that is to start there
// is hidden, when nothing was asked of this run.
func (w *workspace) openTray(application *app.Application, window trayWindow, asked bool) {
	w.tray.application, w.tray.window = application, window
	w.showTray()
	if w.tray.choices.StartHidden && w.tray.item != nil && !asked {
		window.Hide()
	}
}

// showTray adds or takes away the icon, as the settings say. A desktop without a place for
// it has none, and closing its window then quits.
func (w *workspace) showTray() {
	t := &w.tray
	switch {
	case t.application == nil:
	case !t.choices.TrayIcon:
		t.item.Remove()
		t.item = nil
	case t.item == nil:
		icon, err := trayIcon()
		if err == nil {
			t.item, err = t.application.AddStatusItem(app.StatusItemConfig{
				Tooltip: "DBX", Icon: icon,
				OnClick: func(app.StatusClick) { t.window.Show() },
				Menu:    w.trayMenu,
			})
		}
		if !errors.Is(err, app.ErrNoStatusArea) && !errors.Is(err, app.ErrUnsupported) {
			w.report(err)
		}
	}
}

func (w *workspace) trayMenu() []app.MenuItem {
	return []app.MenuItem{
		{Title: tr("Show DBX"), OnSelect: w.tray.window.Show},
		{Separator: true},
		{Title: tr("Quit DBX"), OnSelect: func() { w.quitShown(w.tray.application.Quit) }},
	}
}

// quitShown shows the window, as the desktop client does before it quits, and quits once it
// has taken in what happened while it was hidden, which may be something to ask about.
func (w *workspace) quitShown(closes func()) {
	w.tray.reveal()
	w.background.post(func() { w.requestQuit(closes) })
}

func (t *trayState) reveal() {
	if t.window != nil {
		t.window.Show()
	}
}

// canHide reports that a hidden window can be brought back: by its icon, or as macOS and
// Windows do when the program is opened again.
func (t *trayState) canHide() bool {
	return t.window != nil && (t.item != nil || runtime.GOOS != "linux")
}

// requestClose is the close button of the window: it quits, or hides the window while the
// client goes on. The user says which the first time.
func (w *workspace) requestClose(closes func()) {
	t := &w.tray
	switch {
	case !t.canHide() || t.choices.CloseAsked && t.choices.QuitOnClose:
		w.requestQuit(closes)
	case !t.choices.CloseAsked:
		t.closes = closes
		w.background.invalidate.Invalidate()
	default:
		w.hideToTray()
	}
}

func (w *workspace) hideToTray() {
	w.report(w.endSession()) // nothing is drawn, which would keep it, while the window is hidden
	w.tray.window.Hide()
}

// declareCloseChoice asks what the close button does (CloseActionPromptDialog.vue).
func (w *workspace) declareCloseChoice() {
	t := &w.tray
	if t.closes == nil {
		return
	}
	minimizeID := dialogPart("close action", "minimize")
	minimize, quit := false, false
	_, closed := dialog{name: "close action", title: tr("Close window"), width: 440, stays: true, focus: minimizeID}.declare(func() {
		ui.Wrap(tr("Choose what happens when you click the close button. You can change this later in Settings > Appearance.")).
			FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		minimize = textButton("Minimize to tray", outlineButton, nil).Hit(minimizeID, tr("Minimize to tray")).Clicked()
		quit = textButton("Quit DBX", primaryButton, nil).Clicked()
	})
	closes := t.closes
	switch {
	case minimize || quit:
		t.closes = nil
		choices := t.choices
		choices.QuitOnClose, choices.CloseAsked = quit, true
		w.chooseWindow(choices)
		ui.After(func() { w.requestClose(closes) })
	case closed:
		t.closes = nil
	}
}
