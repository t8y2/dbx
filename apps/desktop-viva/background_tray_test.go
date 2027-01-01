package main

import (
	"errors"
	"runtime"
	"slices"
	"testing"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
)

// fakeDesktop is a desktop with a tray, or without one, and a window on it.
type fakeDesktop struct {
	noTray               bool
	icons, shown, hidden int
	quits                int
	menu                 func() []app.MenuItem
}

func (d *fakeDesktop) Show() { d.shown++ }
func (d *fakeDesktop) Hide() { d.hidden++ }

func (d *fakeDesktop) OpenWindow(app.Config, *gfx.Canvas, func()) (app.WindowControl, error) {
	return nil, app.ErrUnsupported
}

func (d *fakeDesktop) AddStatusItem(config app.StatusItemConfig) (app.StatusItemControl, error) {
	if d.noTray {
		return nil, app.ErrNoStatusArea
	}
	d.icons++
	d.menu = config.Menu
	return d, nil
}

func (d *fakeDesktop) SetIcon(app.StatusIcon) error { return nil }
func (d *fakeDesktop) SetTooltip(string)            {}
func (d *fakeDesktop) Remove()                      { d.icons-- }
func (d *fakeDesktop) SetDockBadge(string)          {}
func (d *fakeDesktop) SetProgress(float32)          {}
func (d *fakeDesktop) Quit()                        { d.quits++ }
func (d *fakeDesktop) Post(work func())             { work() }

func (d *fakeDesktop) run(t *testing.T, test func(*app.Application)) {
	app.UseApplicationRunner(func(start func(app.Host) error) error { return start(d) })
	t.Cleanup(func() { app.UseApplicationRunner(nil) })
	// It opens no window of its own, which RunApplication says when it returns.
	if err := app.RunApplication(func(application *app.Application) error {
		test(application)
		return nil
	}); !errors.Is(err, app.ErrNoWindows) {
		t.Fatal(err)
	}
}

func TestTheWindowGoesToTheTrayOrQuitsAsTheUserSays(t *testing.T) {
	desktop := &fakeDesktop{}
	desktop.run(t, func(application *app.Application) {
		w := &workspace{}
		w.tray.choices = defaultWindowChoices
		w.openTray(application, desktop, false)
		if desktop.icons != 1 || desktop.hidden != 0 {
			t.Fatal("the icon", desktop.icons, desktop.hidden)
		}
		closed := 0
		closes := func() { closed++ }

		w.requestClose(closes)
		if w.tray.closes == nil || closed != 0 || desktop.hidden != 0 {
			t.Fatal("the first time it does not ask")
		}
		w.tray.closes = nil
		w.tray.choices.CloseAsked = true
		w.requestClose(closes)
		if desktop.hidden != 1 || closed != 0 {
			t.Error("it does not go to the tray", desktop.hidden, closed)
		}
		w.tray.choices.QuitOnClose = true
		w.requestClose(closes)
		if desktop.hidden != 1 || closed != 1 {
			t.Error("it does not quit", desktop.hidden, closed)
		}

		var titles []string
		for _, item := range desktop.menu() {
			titles = append(titles, item.Title)
		}
		if !slices.Equal(titles, []string{"Show DBX", "", "Quit DBX"}) {
			t.Error(titles)
		}
		desktop.menu()[0].OnSelect()
		desktop.menu()[2].OnSelect()
		w.background.apply() // as the window does when it is drawn again
		if desktop.shown != 2 || desktop.quits != 1 {
			t.Error("the menu of the icon", desktop.shown, desktop.quits)
		}

		w.tray.choices.TrayIcon = false
		w.showTray()
		if desktop.icons != 0 || w.tray.item != nil {
			t.Error("the icon stays")
		}
	})
}

func TestQuittingAHiddenWindowShowsItsQuestion(t *testing.T) {
	desktop := &fakeDesktop{}
	desktop.run(t, func(application *app.Application) {
		w := &workspace{}
		w.tray.choices = defaultWindowChoices
		w.openTray(application, desktop, false)
		desktop.menu()[2].OnSelect()
		w.backups.busy = true // which came while nothing was drawn
		w.background.apply()
		if !w.quit.asking || desktop.quits != 0 || desktop.shown == 0 {
			t.Error(w.quit.asking, desktop.quits, desktop.shown)
		}
	})
}

func TestAWindowThatStartsInTheTrayIsHidden(t *testing.T) {
	for _, test := range []struct {
		name          string
		noTray, asked bool
		hidden        int
	}{{name: "as chosen", hidden: 1}, {name: "something was asked of this run", asked: true}, {name: "no tray", noTray: true}} {
		desktop := &fakeDesktop{noTray: test.noTray}
		desktop.run(t, func(application *app.Application) {
			w := &workspace{}
			w.tray.choices = windowChoices{TrayIcon: true, StartHidden: true}
			w.openTray(application, desktop, test.asked)
			if desktop.hidden != test.hidden {
				t.Error(test.name, desktop.hidden)
			}
		})
	}
}

func TestClosingQuitsWhereNothingCouldBringTheWindowBack(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("macOS and Windows bring a hidden window back without an icon")
	}
	desktop := &fakeDesktop{noTray: true}
	desktop.run(t, func(application *app.Application) {
		w := &workspace{}
		w.tray.choices = windowChoices{TrayIcon: true, CloseAsked: true}
		w.openTray(application, desktop, false)
		closed := 0
		w.requestClose(func() { closed++ })
		if closed != 1 || desktop.hidden != 0 {
			t.Error(closed, desktop.hidden)
		}
	})
}
