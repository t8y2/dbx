package main

import (
	"slices"
	"testing"
)

func TestAResultIsMovedByTheNamesTheUserGives(t *testing.T) {
	if got := uniqueNames([]string{"id", "ID", "", "id_2", " name "}); !slices.Equal(got, []string{"id", "ID_2", "column_3", "id_2_2", "name"}) {
		t.Fatal(got)
	}
	if tableNameOf("订单") != "query_result" || tableNameOf("my orders") != "my_orders" {
		t.Fatal(tableNameOf("订单"), tableNameOf("my orders"))
	}
	w := testWorkspace()
	pane := &w.openQuery("", target{ConnectionID: "a", Database: "shop"}, "").results
	result := &statementResult{at: target{ConnectionID: "a", Database: "shop"}}
	result.result = queryResult{Columns: []string{"id", "id"}, ColumnTypes: []string{"int", "text"}, Rows: [][]value{{{}, {}}}}
	result.grid.pane = pane
	result.grid.show(result.result)
	pane.results = []*statementResult{result}
	pane.transfer()
	d := &w.resultTransfer
	d.to.at = target{ConnectionID: "b", Database: "x"}
	d.to.schemas = []string{"public"}
	if d.ready() {
		t.Fatal("a schema has to be chosen where there are some")
	}
	if d.to.at.Schema = "public"; !d.ready() {
		t.Fatalf("%+v", d)
	}
	// Names that were typed count only while the mapping is on.
	d.columns[1].Name = "ID"
	if d.problem() != "" || d.request().Columns[1].Name != "id_2" {
		t.Fatalf("%+v", d.request())
	}
	if d.mapped = true; d.problem() == "" {
		t.Fatal("two columns have one name")
	}
	d.columns[0].left = true
	request := d.request()
	if d.problem() != "" || len(request.Columns) != 1 || request.Columns[0].At != 1 || request.Width != 2 || len(request.Rows) != 1 || request.SourceTable != nil {
		t.Fatalf("%+v", request)
	}
	if d.columns[1].left = true; d.problem() == "" {
		t.Fatal("nothing would be written")
	}
}
