package main

import (
	"os"
	"testing"
)

// Presses at random on the pages, the dialogs and the editor of an Elasticsearch server.
// DBX_VIVA_ELASTIC names the file of a connection to one whose content is of no use, with the
// indices "types" and "empty": this changes and deletes them.
func TestRandomPressesOnIndices(t *testing.T) {
	library, file := os.Getenv("DBX_VIVA_LIBRARY"), os.Getenv("DBX_VIVA_ELASTIC")
	if library == "" || file == "" {
		t.Skip("DBX_VIVA_LIBRARY or DBX_VIVA_ELASTIC is not set")
	}
	before := []bool{onMac, ownTitlebar}
	defer func() { onMac, ownTitlebar = before[0], before[1] }()
	defer applyTheme(false)
	defer func(p preferences) { prefs = p }(prefs)
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	connections, summaries, err := parseConnections(data)
	if err != nil {
		t.Fatal(err)
	}
	texts := []string{
		"GET /types/_search\n{\"profile\": true}", "# all\nGET /types/_count\n\nGET /missing\nGET /", "SELECT * FROM \"types\"", "SELECT keyword FROM types WHERE nope = 1; SELECT 1",
	}
	for seed := range uint64(60) {
		alive := pressAtRandom(t, library, seed, connections, func(w *workspace) {
			w.connections = append([]connection{}, summaries...)
			prefs.DocumentView = []string{"document", tableDocuments}[seed%2]
			at := target{ConnectionID: summaries[0].ID, Database: elasticPlace}
			index := objectRequest{target: at, Name: []string{"types", "empty", "missing"}[seed/2%3], Kind: collectionKind, TableType: "SEARCH_INDEX"}
			switch seed % 5 {
			case 0, 1:
				w.openDocuments(index, false)
			case 2, 3:
				text := texts[seed/5%uint64(len(texts))]
				w.openQuery("Requests", at, text).execute(text)
			default:
				switch seed / 5 % 5 {
				case 0:
					w.elastic.create.ask(w, at.ConnectionID)
				case 1:
					w.clearIndex(index)
				case 2:
					w.elastic.facts.ask(w, index, indexMapping)
				case 3:
					w.elastic.facts.ask(w, index, indexSettings)
				default:
					w.elastic.facts.ask(w, index, indexStats)
				}
			}
		})
		if !alive {
			return
		}
	}
}
