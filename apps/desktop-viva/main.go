package main

import (
	_ "embed"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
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
	library := flag.String("library", "", "Path to the DBX C ABI dynamic library")
	connectionFile := flag.String("connection", "", "Path to a JSON file with a DBX ConnectionConfig or an array of them")
	database := flag.String("database", "", "Database of the first query tab; the connection's own when empty")
	state := flag.String("state-dir", "", "Directory for DBX core state")
	initialSQL := flag.String("sql", "", "Initial SQL in the query editor")
	resultFile := flag.String("result-json", "", "Save successful query results as DBX JSON for comparison")
	traceFile := flag.String("trace", "", "Write the state of the result grid to this file as JSON lines for tests")
	flag.Parse()
	if *library == "" || *connectionFile == "" || *state == "" {
		return errors.New("-library, -connection, and -state-dir are required")
	}

	data, err := os.ReadFile(*connectionFile)
	if err != nil {
		return err
	}
	configs, connections, err := parseConnections(data)
	if err != nil {
		return fmt.Errorf("read DBX connections: %w", err)
	}
	stateDir, err := filepath.Abs(*state)
	if err != nil {
		return err
	}
	core, err := openCore(*library, sessionOptions{StateDir: stateDir, Connections: configs})
	if err != nil {
		return err
	}
	defer core.close()

	w := workspace{core: core, connections: connections, resultFile: *resultFile}
	if *traceFile != "" {
		file, err := os.Create(*traceFile)
		if err != nil {
			return err
		}
		defer file.Close()
		w.trace = newTrace(file)
	}
	if err := useInterfaceFonts(); err != nil {
		return err
	}
	if len(connections) > 0 {
		name := *database
		if name == "" {
			name = connections[0].Database
		}
		w.openQuery("Query", target{ConnectionID: connections[0].ID, Database: name}, *initialSQL, false)
	}
	defer w.background.pending.Wait()
	return desktop.Run(
		app.Config{Title: "DBX Viva Query", Width: 1400, Height: 780},
		ui.PageConfig{View: w.view, Invalidator: &w.background.invalidate},
	)
}
