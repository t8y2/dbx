package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// finishWork waits for the background and takes up what came of it, as often as more follows.
func (w *workspace) finishWork() {
	for range 6 {
		w.background.pending.Wait()
		w.background.apply()
	}
}

// Presses at random on the comparison of schemas and that of rows, between two SQLite files
// it may change and drop.
func TestRandomPressesOnComparisons(t *testing.T) {
	library := os.Getenv("DBX_VIVA_LIBRARY")
	if library == "" {
		t.Skip("DBX_VIVA_LIBRARY names no library")
	}
	before := []bool{onMac, ownTitlebar}
	defer func() { onMac, ownTitlebar = before[0], before[1] }()
	defer applyTheme(false)
	defer func(p preferences) { prefs = p }(prefs)
	for seed := range uint64(80) {
		directory := t.TempDir()
		var configs []json.RawMessage
		var summaries []connection
		for _, id := range []string{"a", "b"} {
			file := filepath.Join(directory, id+".db")
			if err := os.WriteFile(file, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			config, _ := json.Marshal(map[string]any{"id": id, "name": "File " + id, "db_type": "sqlite", "host": file, "port": 0, "username": "", "password": ""})
			configs = append(configs, config)
			summaries = append(summaries, connection{ID: id, Name: "File " + id, DatabaseType: "sqlite", Host: file})
		}
		alive := pressAtRandom(t, library, seed, configs, func(w *workspace) {
			w.connections, w.height = summaries, 780
			from, to := target{ConnectionID: "a", Database: "main"}, target{ConnectionID: "b", Database: "main"}
			for at, scripts := range map[target][]string{
				from: {"CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT, more INT)", "CREATE TABLE u(id INTEGER PRIMARY KEY)", "CREATE VIEW v AS SELECT id FROM t",
					"INSERT INTO t(id, name) VALUES (1, 'one'), (2, 'two'), (3, 'three')"},
				to: {"CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT, less INT)", "CREATE TABLE gone(id INTEGER)", "INSERT INTO t(id, name) VALUES (1, 'one'), (2, 'zwei'), (9, 'nine')"},
			} {
				for _, sql := range scripts {
					if err := w.core.runStatement(at, sql, ""); err != nil {
						t.Fatal(err)
					}
				}
			}
			w.comparable.ask(w)
			w.finishWork()
			if seed/2%2 == 0 {
				w.compareSchemasFrom(from)
				d := &w.schemaCompare
				d.to.at = to
				d.options.Rollback = seed%8 < 4
				d.follow(w)
				w.finishWork()
				if seed%5 > 0 {
					d.compare(w)
					w.finishWork()
					if !d.run.found || len(d.run.tops) != 4 {
						t.Fatalf("seed %d: %d differences, %q", seed, len(d.run.tops), d.run.task.failure)
					}
					d.run.review = seed%5 > 2
				}
				return
			}
			w.compareDataFrom(from, "t")
			d := &w.dataCompare
			d.to.at = to
			d.follow(w)
			w.finishWork()
			if seed%5 == 0 {
				return
			}
			d.picked["t"], d.picked["u"] = true, seed%3 == 0
			d.follow(w)
			w.finishWork()
			d.compare(w)
			w.finishWork()
			if all, _ := d.run.totals(); all != [3]int{1, 1, 1} {
				t.Fatalf("seed %d: %v rows differ, %q", seed, all, d.run.task.failure)
			}
		})
		if !alive {
			return
		}
	}
}
