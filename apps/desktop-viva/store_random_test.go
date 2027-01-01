package main

import (
	"os"
	"testing"
)

// Presses at random on the documents of DynamoDB, CouchDB, Solr, Meilisearch and
// HBase. DBX_VIVA_DYNAMO, DBX_VIVA_COUCH, DBX_VIVA_SOLR, DBX_VIVA_MEILI and DBX_VIVA_HBASE name the files of connections to servers whose content is of no use, with
// the table "orders", the database and the index "movies" and the core "products": this changes what is in them.
func TestRandomPressesOnStores(t *testing.T) {
	library := os.Getenv("DBX_VIVA_LIBRARY")
	files := []string{os.Getenv("DBX_VIVA_DYNAMO"), os.Getenv("DBX_VIVA_COUCH"), os.Getenv("DBX_VIVA_SOLR"), os.Getenv("DBX_VIVA_MEILI"), os.Getenv("DBX_VIVA_HBASE")}
	if library == "" || files[0] == "" || files[1] == "" || files[2] == "" || files[3] == "" || files[4] == "" {
		t.Skip("DBX_VIVA_LIBRARY, DBX_VIVA_DYNAMO, DBX_VIVA_COUCH, DBX_VIVA_SOLR, DBX_VIVA_MEILI or DBX_VIVA_HBASE is not set")
	}
	before := []bool{onMac, ownTitlebar}
	defer func() { onMac, ownTitlebar = before[0], before[1] }()
	defer applyTheme(false)
	defer func(p preferences) { prefs = p }(prefs)
	for seed := range uint64(125) {
		data, err := os.ReadFile(files[seed%5])
		if err != nil {
			t.Fatal(err)
		}
		connections, summaries, err := parseConnections(data)
		if err != nil {
			t.Fatal(err)
		}
		alive := pressAtRandom(t, library, seed, connections, func(w *workspace) {
			w.connections = append([]connection{}, summaries...)
			prefs.DocumentView = []string{"document", tableDocuments}[seed/5%2]
			object := objectRequest{target: target{ConnectionID: summaries[0].ID, Database: dynamoRegion}, Name: "orders", Kind: collectionKind, TableType: "ITEMS"}
			text := `SELECT * FROM "orders"`
			if seed%5 == 1 {
				object = objectRequest{target: target{ConnectionID: summaries[0].ID, Database: elasticPlace}, Name: "movies", Kind: collectionKind, TableType: "SEARCH_INDEX"}
				text = "GET /movies/m0001\n\nPOST /movies/_find\n{\"selector\": {}}"
			}
			if seed%5 == 4 {
				w.openHBase(target{ConnectionID: summaries[0].ID, Database: []string{"default", "lab"}[seed/5%2]}, []string{"users", "events"}[seed/5%2], false)
				return
			}
			if seed%5 == 3 {
				if seed/5%5 < 3 {
					w.openMeiliServer(summaries[0].ID)
					w.tabs[len(w.tabs)-1].(*meiliServerPage).section = meiliServerSections[seed/5%5].id
					return
				}
				w.openMeili(target{ConnectionID: summaries[0].ID, Database: elasticPlace}, []string{"movies", "empty", "missing"}[seed/25%3])
				w.tabs[len(w.tabs)-1].(*meiliPage).section = meiliIndexSections[seed/75%3].id
				return
			}
			if seed%5 == 2 {
				if seed/5%2 == 0 {
					w.openSolr(summaries[0].ID)
					page := w.tabs[len(w.tabs)-1].(*solrPage)
					page.view, page.core = append(solrServerViews, solrCoreViews...)[seed/10%17].id, "products"
					return
				}
				object = objectRequest{target: target{ConnectionID: summaries[0].ID, Database: elasticPlace}, Name: "products", Kind: collectionKind, TableType: "SEARCH_INDEX"}
				text = "GET /products/select?q=*:*\n\nPOST /products/query\n{\"query\": \"brand:acme\"}"
			}
			switch seed / 10 % 4 {
			case 0:
				w.openQuery("Requests", object.target, text).execute(text)
			case 1:
				object.Name = []string{"empty", "missing"}[seed/40%2]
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
