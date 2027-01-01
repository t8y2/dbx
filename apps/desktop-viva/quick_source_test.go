package main

import "testing"

func TestTheSourceOfProceduresIsSearchedInOneSQLServer(t *testing.T) {
	w := testWorkspace()
	w.connections = []connection{{ID: "a", Name: "Ledger", DatabaseType: "sqlserver", Database: "books"}, {ID: "b", Name: "Shop", DatabaseType: "postgres", Database: "shop"}}
	w.open = []string{"a", "b"}
	w.openQuery("", target{ConnectionID: "a", Database: "archive"}, "")
	q := &w.quick
	*q = quickOpen{open: true}
	at, ok := q.sourcePlace(w)
	if !ok || at.Database != "archive" {
		t.Fatal("the database of the tab is not the one to search:", at, ok)
	}
	q.setSource(at, true)
	q.field.SetText("total")
	q.update(w)
	if q.home() || q.searching != 1 || q.category != quickObjects {
		t.Fatalf("%+v", q)
	}
	q.remote = []quickItem{{Kind: quickProcedure, Name: "close_month", Schema: "dbo", Object: "close_month", Comment: "set total = 1", Remote: true}}
	q.update(w)
	if results := q.matching(); len(results) != 1 || results[0].description(w) != "set total = 1" {
		t.Fatalf("a procedure without the text in its name is not shown: %+v", results)
	}
	// What was typed is for that server, and not a name to ask the other for.
	q.scope = "b"
	q.update(w)
	if q.source.on || q.field.Text() != "" {
		t.Fatal("the search went on in another database")
	}
	q.update(w)
	if q.searching != 0 || len(q.remote) != 0 {
		t.Fatalf("%+v", q)
	}
}
