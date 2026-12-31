package main

import (
	_ "embed"
	"encoding/json"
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
	connectionFile := flag.String("connection", "", "Path to a DBX ConnectionConfig JSON file")
	database := flag.String("database", "main", "Database for the query tab")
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
	var target struct {
		Name         string `json:"name"`
		DatabaseType string `json:"db_type"`
	}
	if err := json.Unmarshal(data, &target); err != nil {
		return fmt.Errorf("read DBX connection: %w", err)
	}
	stateDir, err := filepath.Abs(*state)
	if err != nil {
		return err
	}

	core, err := openCore(*library, sessionOptions{
		StateDir: stateDir, Database: *database, Connection: data,
	})
	if err != nil {
		return err
	}
	defer core.close()

	page := queryPage{
		core: core, connection: target.Name, database: *database, resultFile: *resultFile,
		updates: make(chan queryUpdate, 2),
	}
	page.results.databaseType = target.DatabaseType
	page.results.extract = core.extract
	page.results.failed = func(err error) { page.status = err.Error() }
	if *traceFile != "" {
		file, err := os.Create(*traceFile)
		if err != nil {
			return err
		}
		defer file.Close()
		page.trace = newTrace(file)
	}
	if err := useInterfaceFonts(); err != nil {
		return err
	}
	page.editor.SetText(*initialSQL)
	defer page.pending.Wait()
	return desktop.Run(
		app.Config{Title: "DBX Viva Query", Width: 1400, Height: 780},
		ui.PageConfig{View: page.view, Invalidator: &page.invalidate},
	)
}
