package main

import "testing"

func TestInsertsNameTheDatabaseWhenTheirTablesAreInSeveral(t *testing.T) {
	result := func(database string, known bool) insertedResult {
		return insertedResult{target: target{Database: "shop"}, Label: "Result of " + database, Into: "dbo", known: known, database: database}
	}
	results := []insertedResult{result("shop", true), result("shop", false)}
	if label := nameDatabases(results, "postgres"); label != "" || results[0].Database != "" {
		t.Fatal("tables of one database are named with it", label)
	}
	results = append(results, result("stock", true))
	if label := nameDatabases(results, "postgres"); label != "Result of shop" {
		t.Fatal("PostgreSQL has no name for a table of another database:", label)
	}
	if label := nameDatabases(results, "sqlserver"); label != "" || results[0].Database != "shop" || results[1].Database != "" || results[2].Database != "stock" {
		t.Fatalf("%q %+v", label, results)
	}
	if only := []insertedResult{result("stock", true)}; nameDatabases(only, "mysql") != "" || only[0].Database != "stock" {
		t.Fatal("the file would write to a table of the database in use")
	}
}
