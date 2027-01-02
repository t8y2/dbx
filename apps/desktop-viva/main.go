package main

import (
	"cmp"
	_ "embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
)

// The windows of macOS belong to the thread the program starts on.
func init() { runtime.LockOSThread() }

func main() {
	if err := run(); err != nil {
		log.Print(err)
		showFailure(err)
		os.Exit(1)
	}
}

// The Latin faces of the DBX web client, for the page and for its tables. Other
// scripts fall back to the system's fonts, as they do there.
var (
	//go:embed fonts/Geist-Variable.ttf
	geist []byte
	//go:embed fonts/Geist-Tabular.ttf
	geistTabular []byte
)

func useInterfaceFonts() error {
	family, _, err := app.RegisterFont(geist)
	if err == nil {
		app.SetInterfaceFontFamily(family)
		_, _, err = app.RegisterFont(geistTabular)
	}
	if err != nil && !errors.Is(err, app.ErrUnsupported) {
		return fmt.Errorf("register the interface fonts: %w", err)
	}
	return nil
}

func run() error {
	if os.Getenv("DBX_PLUGIN_ID") == checkPlugin {
		return servePlugin(os.Stdin, os.Stdout)
	}
	library := flag.String("library", "", "Path to the DBX Rust library; the one that came with the program when empty")
	connectionFile := flag.String("connection", "", "Path to a JSON file with a DBX ConnectionConfig or an array of them, for this run besides the saved connections")
	database := flag.String("database", "", "Database of the query tab opened on the first -connection; the connection's own when empty")
	state := flag.String("state-dir", "", "Directory for connections, settings and history; DBX_DATA_DIR or one of its own when empty, not that of the DBX desktop client")
	initialSQL := flag.String("sql", "", "Initial SQL in the query editor")
	resultFile := flag.String("result-json", "", "Save successful query results as DBX JSON for comparison")
	traceFile := flag.String("trace", "", "Write the state of the result grid to this file as JSON lines for tests")
	checking := flag.Bool("check", false, "Start without a window and without your data, and exit: tells whether the client works on this system")
	checkingPages := flag.Bool("check-pages", false, "Show the page of a test plugin in a window, without your data, and exit: tells whether the web engine of this system works for plugins")
	printVersion := flag.Bool("version", false, "Print the version and exit")
	backupWorker := flag.Bool(backupWorkerFlag, false, "Run the backups of -state-dir without a window, for as long as they are to go on in the background")
	flag.Parse()
	if *printVersion {
		fmt.Println(version())
		return nil
	}
	if *checking {
		if err := check(*library); err != nil {
			log.Fatal(err)
		}
		return nil
	}
	if *checkingPages {
		if err := checkPages(*library); err != nil {
			log.Fatal(err)
		}
		return nil
	}
	if *state == "" {
		shared, err := dataDirectory()
		if err != nil {
			return err
		}
		*state = shared
	}

	configs, given, err := readConnections(*connectionFile)
	if err != nil {
		return fmt.Errorf("read DBX connections: %w", err)
	}
	stateDir, err := filepath.Abs(*state)
	if err != nil {
		return err
	}
	if *backupWorker {
		return runBackupWorker(*library, stateDir)
	}
	var only onlyWindow
	if !only.take(stateDir) {
		return nil
	}
	defer only.claim.Close()
	recordCrashes(stateDir)
	own, err := ownDirectory()
	if err != nil {
		own = stateDir // no home, as in a container
	}
	core, err := openCore(*library, sessionOptions{StateDir: stateDir, OwnDir: own, Connections: configs})
	if err != nil {
		return err
	}
	defer core.close()

	w := workspace{core: core, resultFile: *resultFile}
	w.backups.background.args = backupWorkerArgs(stateDir, *library)
	w.asked = len(given) > 0 || *initialSQL != ""
	if err := w.restore(stateDir, given); err != nil {
		return err
	}
	if *traceFile != "" {
		file, err := os.Create(*traceFile)
		if err != nil {
			return err
		}
		defer file.Close()
		w.trace = newTrace(file)
	}
	w.loadWindowChoices()
	if err := useInterfaceFonts(); err != nil {
		return err
	}
	if len(given) > 0 && (*initialSQL != "" || len(w.tabs) == 0) {
		w.openQuery("", target{ConnectionID: given[0].ID, Database: cmp.Or(*database, given[0].Database)}, *initialSQL)
	}
	w.readPlugins(false)
	w.listen()
	w.resumeBackgroundBackups()
	err = w.show(only.window.Store)
	w.tasks.stop()
	w.hangUp()
	w.background.pending.Wait()
	w.panes.file.set(w.panes.layout)
	err = errors.Join(err, w.panes.file.write(), w.writeDefaultQueries())
	return errors.Join(err, w.endSession())
}

// readConnections reads the connections of a file, or none without one.
func readConnections(path string) ([]json.RawMessage, []connection, error) {
	if path == "" {
		return []json.RawMessage{}, nil, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, nil, err
	}
	return parseConnections(data)
}

// restore takes up the connections, the theme, the layout and the tabs of earlier runs. A window
// opens without a layout or a theme that cannot be read.
func (w *workspace) restore(stateDir string, given []connection) error {
	saved, err := w.core.savedConnections()
	if err != nil {
		return fmt.Errorf("load saved connections: %w", err)
	}
	w.connections = mergeConnections(saved, given)
	w.report(w.loadGroups())
	w.report(w.loadDatabaseGroups())
	w.loadPreferences()
	mode, err := w.core.themeMode()
	w.report(err)
	w.look.system = app.SystemAppearance
	w.look.use(mode)
	w.report(w.useLanguage())
	w.report(w.conditions.load(stateDir))
	w.panes.file = newLayoutFile(stateDir)
	diagrams, err := newArrangementFile(stateDir)
	w.diagrams = diagrams
	w.report(err)
	kept, err := w.panes.file.load()
	w.report(err)
	w.panes.restore(kept)
	w.parameters, err = readParameters(stateDir)
	w.report(err)
	w.rowKeys, err = readRowKeys(stateDir)
	w.report(err)
	w.toaster.Position = ui.ToastBottomCenter
	w.loadLibrary()
	if kept.LibraryOpen {
		w.openDock(libraryDock)
	}
	w.restoreSession(stateDir)
	w.mcp.dir = stateDir
	return nil
}
