package main

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"runtime/debug"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/vivaui/viva/gfx"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
)

// Presses what a new user can press, at random, in a window without connections: each part
// is tested with what it needs, and this finds the places where that is missing. It takes
// the Rust library from DBX_VIVA_LIBRARY. DBX_VIVA_SEED runs one round again.
func TestRandomPressesOnANewClient(t *testing.T) {
	library := os.Getenv("DBX_VIVA_LIBRARY")
	if library == "" {
		t.Skip("DBX_VIVA_LIBRARY names no library")
	}
	before := []bool{onMac, ownTitlebar}
	defer func() { onMac, ownTitlebar = before[0], before[1] }()
	defer applyTheme(false)
	defer func(p preferences) { prefs = p }(prefs)
	seeds := make([]uint64, 120)
	for i := range seeds {
		seeds[i] = uint64(i)
	}
	if one := os.Getenv("DBX_VIVA_SEED"); one != "" {
		seeds = seeds[:1]
		if _, err := fmt.Sscan(one, &seeds[0]); err != nil {
			t.Fatal(err)
		}
	}
	for _, seed := range seeds {
		if !pressAtRandom(t, library, seed, []json.RawMessage{}, func(*workspace) {}) {
			return
		}
	}
}

// What opens a window of the system or a page in the browser, or downloads a driver.
var leavesTheWindow = []string{
	"DBX", "GitHub", "Learn more", "Open SQL file", "Import Connections", "Import Result Archive",
	"Install", "Reinstall", "Install JDBC plugin", "Install from Maven", "Local install", "Import JAR", "Import local driver file",
	"Import offline package", "Offline driver downloads", "View JDBC docs", "View Phoenix docs", "Choose JDBC driver JAR",
	"Create DuckDB file", "Create SQLite file", "Select the TNS_ADMIN directory", "Select certificate directory",
	"Export SVG", "Export PNG", "Export JSON", "Export DBML", "Export Mermaid", "Export .sql", "Export Diffs (XLSX)",
}

// prepare opens what is pressed on, with the connections there are.
func pressAtRandom(t *testing.T, library string, seed uint64, connections []json.RawMessage, prepare func(*workspace)) (alive bool) {
	random := rand.New(rand.NewPCG(seed, 9))
	onMac, ownTitlebar = seed%2 == 0, seed%3 != 0
	var path []string
	defer func() {
		if failure := recover(); failure != nil {
			t.Errorf("seed %d in %s: %v after %q\n%s", seed, language.Code(), failure, path[max(0, len(path)-8):], debug.Stack())
		}
	}()
	state := t.TempDir()
	core, err := openCore(library, sessionOptions{StateDir: state, OwnDir: state, Connections: connections})
	if err != nil {
		t.Fatal(err)
	}
	defer core.close()
	w := &workspace{core: core}
	defer w.background.pending.Wait()
	if err := w.restore(state, nil); err != nil {
		t.Fatal(err)
	}
	// Two texts can be the same word in another language, and most are longer than in English.
	code := "en"
	if seed%2 == 1 {
		code = language.Languages[seed/2%uint64(len(language.Languages))].Code
	}
	if err := speak(code); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = speak("en") }()
	prepare(w)
	canvas := &gfx.Canvas{}
	driver := openWindow(t, w, canvas)
	do := func(err error) {
		if err != nil {
			panic(err)
		}
	}
	for range 60 {
		time.Sleep(time.Millisecond) // for the core to answer
		do(driver.Pump())
		do(driver.Advance(200 * time.Millisecond))
		x, y := random.Float32()*1400, random.Float32()*780
		name := fmt.Sprintf("%.0f,%.0f", x, y)
		if hits := canvas.Hits(); len(hits) > 0 && random.IntN(4) > 0 {
			hit := hits[random.IntN(len(hits))]
			if slices.ContainsFunc(leavesTheWindow, func(label string) bool { return hit.Label == label || hit.Label == tr(label) }) {
				continue
			}
			name, x, y = hit.Label, hit.Bounds.X+hit.Bounds.Width/2, hit.Bounds.Y+hit.Bounds.Height/2
		} else if id, ok := driver.HitTest(x, y); ok && slices.ContainsFunc(hits, func(hit gfx.Hit) bool { return hit.ID == id }) {
			continue // pressed by name
		}
		do(driver.Move(x, y))
		switch random.IntN(9) {
		case 0:
			name += " (menu)"
			path = append(path, name)
			do(driver.ClickButton(x, y, gfx.PointerButtonSecondary))
		case 1:
			path = append(path, name+" (double)")
			do(driver.DoubleClick(x, y))
		case 2:
			path = append(path, name+" (drag)")
			do(driver.Press(x, y, gfx.PointerButtonPrimary))
			do(driver.Move(x+60, y+30))
			do(driver.Release(x+60, y+30, gfx.PointerButtonPrimary))
		case 3:
			path = append(path, "Escape")
			do(driver.Key(gfx.KeyEscape, 0))
		default:
			path = append(path, name)
			do(driver.Click(x, y))
		}
	}
	return true
}

// ui.SetClipboardText works while the page is declared and panics in ui.After and in what
// the background reports: a menu that copies does so there.
func TestTextIsCopiedWithApp(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range files {
		source, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasSuffix(name, "_test.go") && strings.Contains(string(source), "ui.SetClipboardText") {
			t.Errorf("%s: use app.SetClipboardText", name)
		}
	}
}
