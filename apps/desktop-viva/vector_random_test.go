package main

import (
	"os"
	"testing"
)

// Presses at random on the pages of collections of vectors. DBX_VIVA_VECTORS names the file
// of a connection to a Milvus whose content is of no use, with the collection "articles" in
// the databases "default" and "lab": this changes and drops them.
func TestRandomPressesOnVectors(t *testing.T) {
	library, file := os.Getenv("DBX_VIVA_LIBRARY"), os.Getenv("DBX_VIVA_VECTORS")
	if library == "" || file == "" {
		t.Skip("DBX_VIVA_LIBRARY or DBX_VIVA_VECTORS is not set")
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
	for seed := range uint64(40) {
		alive := pressAtRandom(t, library, seed, connections, func(w *workspace) {
			w.connections = append([]connection{}, summaries...)
			at := target{ConnectionID: summaries[0].ID, Database: []string{"default", "lab"}[seed%2]}
			collection := objectRequest{target: at, Name: []string{"articles", "missing"}[seed/2%5/4], Kind: collectionKind, TableType: "VECTORS"}
			w.openVectors(collection)
			page := w.tabs[len(w.tabs)-1].(*vectorPage)
			page.choose([]vectorMode{vectorBrowse, vectorSearch, vectorUpsert, vectorDelete}[seed%4])
			if seed%3 == 0 {
				page.run()
			}
		})
		if !alive {
			return
		}
	}
}
