package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func (d *schemaDiagram) keepAs(w *workspace, before string, s *tableStructure) string {
	s.page.object.Schema = "shop"
	s.planned = s.draft()
	return d.keepDraft(w, "shop", before, s)
}

func newTableOf(name string, keys ...*foreignKeyDraft) *tableStructure {
	s := &tableStructure{page: &tablePage{object: objectRequest{Name: name}}, creating: true, was: new(structureInfo), foreignKeys: keys}
	s.columns = []*columnDraft{{ID: "new:7", Name: "id", DataType: "bigint", Key: true}, {ID: "new:9", Name: "ref", DataType: "bigint"}}
	return s
}

func TestDraftsOfTheDiagramWaitForTheSync(t *testing.T) {
	w, d := shopDiagramOf(t)
	// A table that refers to one that is made after it by the user.
	ratings := newTableOf(" ratings ", &foreignKeyDraft{Name: "fk_kind", Column: "ref", RefTable: "kinds", RefColumn: "id"})
	if problem := d.keepAs(w, "", ratings); problem != "" {
		t.Fatal(problem)
	}
	if problem := d.keepAs(w, "", newTableOf("buyers")); problem == "" {
		t.Fatal("a draft took the name of a table that is there")
	}
	if problem := d.keepAs(w, "", newTableOf("sorts")); problem != "" {
		t.Fatal(problem)
	}
	place := d.Places["sorts"]
	if problem := d.keepAs(w, "sorts", newTableOf("kinds")); problem != "" || d.Places["kinds"] != place || d.table("sorts") != nil {
		t.Fatal(problem, "a draft with another name moved or was doubled", d.Places)
	}
	// A column is dropped and one added.
	orders := &tableStructure{page: &tablePage{object: objectRequest{Name: "orders"}}, was: new(structureInfo)}
	orders.columns = []*columnDraft{
		{Name: "id", DataType: "int", Key: true, Original: json.RawMessage(`{"name":"id"}`)},
		{Name: "product_id", DataType: "int", Original: json.RawMessage(`{"name":"product_id"}`), Dropped: true},
		{Name: "note", DataType: "text", Nullable: true},
	}
	d.keepAs(w, "orders", orders)
	d.change(w, func() { d.Waiting = append(d.Waiting, waitingChange{Schema: "shop", Name: "buyers", Drop: true}) })

	var labels []string
	for _, change := range d.syncOrder() {
		labels = append(labels, change.label())
	}
	if got := strings.Join(labels, "; "); got != "kinds (2 cols, CREATE); ratings (2 cols, CREATE); orders (+1/-1 cols, ALTER); buyers (DROP TABLE)" {
		t.Fatal(got)
	}
	if got := d.summary(); got != "ratings.ref N1 kinds Foreign key; orders.product_id N1 products Inferred · medium" {
		t.Fatal(got) // that of the table to drop is not shown
	}
	table := d.table("orders")
	if table.badge() != "Pending changes" || !table.Columns[1].dropped || !table.Columns[2].added || d.table("kinds").badge() != "Draft" || d.table("buyers").badge() != "Drop table" {
		t.Fatalf("%+v", table)
	}
	if request := d.dbmlRequest(); len(request.Tables) != 3 {
		t.Fatal("the export asks for tables the database does not have:", len(request.Tables))
	}

	d.step(w, &d.undo, &d.redo)
	if d.table("buyers").waits != nil {
		t.Fatal("undo left the table to be dropped")
	}
	d.step(w, &d.redo, &d.undo)
	// What ran no longer waits, here and in what is kept.
	w.diagrams.synced(w, d.key(), []syncStep{{change: d.Waiting[0]}, {change: d.Waiting[1]}})
	if kept := w.diagrams.all[d.key()].Waiting; len(kept) != 2 || kept[0].Name != "orders" {
		t.Fatalf("%+v", kept)
	}
}

func TestADraftIsTakenUpAgainOnlyWhileItFits(t *testing.T) {
	made := newTableOf("ratings")
	again := &tableStructure{page: made.page, creating: true, was: new(structureInfo)}
	if !again.restore(json.RawMessage(made.draft())) || again.draft() != made.draft() || again.number() != 10 {
		t.Fatal(again.draft(), again.made)
	}
	was := func(kind string) []*columnDraft {
		return []*columnDraft{{Name: "id", Original: json.RawMessage(`{"name":"id","data_type":"` + kind + `"}`)}}
	}
	edited := &tableStructure{page: made.page, was: new(structureInfo), columns: append(was("int"), &columnDraft{Name: "more"})}
	kept := json.RawMessage(edited.draft())
	if same := (&tableStructure{page: made.page, columns: was("int")}); !same.restore(kept) || len(same.columns) != 2 {
		t.Fatal("the draft of a table that is as it was was lost")
	}
	if other := (&tableStructure{page: made.page, columns: was("bigint")}); other.restore(kept) || len(other.columns) != 1 {
		t.Fatal("a draft was put over a table that has changed")
	}
}
