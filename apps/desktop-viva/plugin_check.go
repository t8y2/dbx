package main

import (
	"bufio"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
)

// The test of the web engine of a system: a plugin whose page tries what it may do and what
// it may not. Its program is this one; see servePlugin.

const checkPlugin = "dbx.viva.check"

//go:embed plugin_check
var checkPluginFiles embed.FS

// pageCheckTime is how long the page may take. A new machine starts its web engine slowly.
const pageCheckTime = 90 * time.Second

// checkPages shows the page of the test plugin in a window and waits for what it finds.
func checkPages(library string) (err error) {
	state, err := os.MkdirTemp("", "dbx-viva-check-")
	if err != nil {
		return err
	}
	// The engine lets go of its files a moment after its page.
	defer func() { _ = os.RemoveAll(state) }()
	if err := writeCheckPlugin(filepath.Join(state, "plugins", checkPlugin)); err != nil {
		return err
	}
	core, err := openCore(library, sessionOptions{StateDir: state, OwnDir: state, Connections: []json.RawMessage{}})
	if err != nil {
		return err
	}
	defer core.close()
	w := workspace{core: core}
	if err := w.restore(state, nil); err != nil {
		return err
	}
	if err := useInterfaceFonts(); err != nil {
		return err
	}
	w.openPluginView("", pluginPlace{Plugin: checkPlugin, Contribution: checkPlugin + ".page", Context: map[string]any{"workbenchId": "check"}}, false)
	page := w.page().(*pluginView)
	w.readPlugins(false)

	var found error
	started := time.Now()
	err = w.show(func(window *app.Window) {
		var look func() func()
		look = func() func() {
			time.Sleep(200 * time.Millisecond)
			return func() {
				report, done := strings.CutPrefix(page.name, "checked: ")
				switch {
				case done && report == "ok":
				case done:
					found = errors.New(report)
				case page.failure != "":
					found = errors.New(page.failure)
				case time.Since(started) < pageCheckTime:
					w.background.run(look)
					return
				default:
					found = fmt.Errorf("the page said nothing in time; its first script ran: %t", page.shown)
				}
				window.Close()
			}
		}
		w.background.run(look)
	})
	w.hangUp()
	w.background.pending.Wait()
	if err = errors.Join(err, found); err == nil {
		fmt.Printf("The page of a plugin works: it loaded, called its program and was kept to itself, in %.1fs\n", time.Since(started).Seconds())
	}
	return err
}

// writeCheckPlugin makes the plugin in a directory, as an installed one is.
func writeCheckPlugin(directory string) error {
	files, err := fs.Sub(checkPluginFiles, "plugin_check")
	if err != nil {
		return err
	}
	if err := os.CopyFS(directory, files); err != nil {
		return err
	}
	program := "check"
	if runtime.GOOS == "windows" {
		program += ".exe"
	}
	manifest, err := os.ReadFile(filepath.Join(directory, "manifest.json"))
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(directory, "manifest.json"), []byte(strings.ReplaceAll(string(manifest), "{{program}}", program)), 0o644); err != nil {
		return err
	}
	own, err := os.Executable()
	if err != nil {
		return err
	}
	from, err := os.Open(own)
	if err != nil {
		return err
	}
	defer from.Close()
	to, err := os.OpenFile(filepath.Join(directory, program), os.O_CREATE|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	_, err = io.Copy(to, from)
	return errors.Join(err, to.Close())
}

// servePlugin is the program of the test plugin, which answers what it is sent.
func servePlugin(in io.Reader, out io.Writer) error {
	lines := bufio.NewReader(in)
	answers := json.NewEncoder(out)
	for {
		line, err := lines.ReadBytes('\n')
		if err != nil {
			return nil // DBX has closed it
		}
		var request struct {
			ID     any             `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if json.Unmarshal(line, &request) != nil || request.ID == nil {
			continue
		}
		answer := map[string]any{"jsonrpc": "2.0", "id": request.ID}
		switch request.Method {
		case "plugin/initialize":
			answer["result"] = map[string]any{"protocolVersion": 1, "capabilities": []string{}, "plugin": map[string]string{"id": checkPlugin, "version": "1.0.0"}}
		case "check/echo":
			answer["result"] = request.Params
			event := map[string]any{"jsonrpc": "2.0", "method": "check/heard", "params": request.Params}
			if err := answers.Encode(event); err != nil {
				return err
			}
		default:
			answer["error"] = map[string]any{"code": -32601, "message": "Method not found: " + request.Method}
		}
		if err := answers.Encode(answer); err != nil {
			return err
		}
	}
}
