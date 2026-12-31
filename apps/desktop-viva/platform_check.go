package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"
)

// check starts the client without a window and without the data of the user: it loads the
// library, opens an empty state directory, takes up what a window would from the core and
// paints one frame with the system's text engine. It is the start test of the packages.
func check(library string) (err error) {
	state, err := os.MkdirTemp("", "dbx-viva-check-")
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, os.RemoveAll(state)) }()
	core, err := openCore(library, sessionOptions{StateDir: state, OwnDir: state, Connections: []json.RawMessage{}})
	if err != nil {
		return err
	}
	defer core.close()
	w := workspace{core: core}
	if err := w.restore(state, nil); err != nil {
		return err
	}
	defer w.background.pending.Wait()
	if err := useInterfaceFonts(); err != nil {
		return err
	}

	engine := app.PlatformTextEngine()
	if engine == nil {
		return errors.New("the text engine of the system cannot be loaded")
	}
	canvas := &gfx.Canvas{}
	canvas.SetTextEngine(engine)
	window, page := w.window()
	driver, err := app.NewDriver(desktop.Configure(ui.NewPage(page), window), canvas)
	if err != nil {
		return fmt.Errorf("paint the window: %w", err)
	}
	defer driver.Close()
	texts := len(canvas.Texts())
	if texts == 0 {
		return errors.New("the window is empty")
	}
	fmt.Printf("DBX Viva starts: the core answers and the window has %d texts\n", texts)
	return nil
}
