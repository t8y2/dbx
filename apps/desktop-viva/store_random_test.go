package main

import (
	"os"
	"testing"
)

// Presses at random on the documents of DynamoDB and CouchDB. DBX_VIVA_DYNAMO and
// DBX_VIVA_COUCH name the files of connections to servers whose content is of no use, with
// the table "orders" and the database "movies": this changes what is in them.
func TestRandomPressesOnStores(t *testing.T) {
	library := os.Getenv("DBX_VIVA_LIBRARY")
	files := []string{os.Getenv("DBX_VIVA_DYNAMO"), os.Getenv("DBX_VIVA_COUCH")}
	if library == "" || files[0] == "" || files[1] == "" {
		t.Skip("DBX_VIVA_LIBRARY, DBX_VIVA_DYNAMO or DBX_VIVA_COUCH is not set")
	}
	before := []bool{onMac, ownTitlebar}
	defer func() { onMac, ownTitlebar = before[0], before[1] }()
	defer applyTheme(false)
	defer func(p preferences) { prefs = p }(prefs)
	for seed := range uint64(50) {
		data, err := os.ReadFile(files[seed%2])
		if err != nil {
			t.Fatal(err)
		}
		connections, summaries, err := parseConnections(data)
		if err != nil {
			t.Fatal(err)
		}
		alive := pressAtRandom(t, library, seed, connections, func(w *workspace) {
			w.connections = append([]connection{}, summaries...)
			prefs.DocumentView = []string{"document", tableDocuments}[seed/2%2]
			object := objectRequest{target: target{ConnectionID: summaries[0].ID, Database: dynamoRegion}, Name: "orders", Kind: collectionKind, TableType: "ITEMS"}
			text := `SELECT * FROM "orders"`
			if seed%2 == 1 {
				object = objectRequest{target: target{ConnectionID: summaries[0].ID, Database: elasticPlace}, Name: "movies", Kind: collectionKind, TableType: "SEARCH_INDEX"}
				text = "GET /movies/m0001\n\nPOST /movies/_find\n{\"selector\": {}}"
			}
			switch seed / 4 % 4 {
			case 0:
				w.openQuery("Requests", object.target, text).execute(text)
			case 1:
				object.Name = []string{"empty", "missing"}[seed/16%2]
				fallthrough
			default:
				w.openDocuments(object, false)
			}
		})
		if !alive {
			return
		}
	}
}
