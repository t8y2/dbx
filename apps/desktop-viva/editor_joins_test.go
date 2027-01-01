package main

import (
	"slices"
	"strings"
	"testing"
)

func TestConditionsOfAJoinComeBeforeColumns(t *testing.T) {
	offered := func(join string, tables map[string]*tableColumns) []string {
		e := testEditor("SELECT * FROM " + join + " ON |")
		index := e.tab.workspace.metadata.databases[e.tab.at]
		index.objects = nil
		for name, columns := range tables {
			index.objects = append(index.objects, databaseObject{Name: name, Apply: name, Schema: "public", Kind: "table"})
			index.columns["public."+name] = columns
		}
		e.startCompletion()
		var labels []string
		for _, item := range e.completion.items {
			if strings.Contains(item.label, " = ") {
				labels = append(labels, item.label)
			} else {
				labels = append(labels, "...")
				break
			}
		}
		return labels
	}
	column := func(name, kind string) columnDetails { return columnDetails{Name: name, Apply: name, DataType: kind} }
	columns := func(all ...columnDetails) *tableColumns { return &tableColumns{Columns: all} }
	companies := columns(column("id", "bigint"), column("code", "varchar(20)"), column("region_id", "int"), column("size", "int"))
	for _, test := range []struct {
		join   string
		tables map[string]*tableColumns
		want   string
	}{
		// The key that is named after the table, one both have, then any other column.
		{"companies c JOIN staff s", map[string]*tableColumns{
			"companies": companies, "staff": columns(column("id", "bigint"), column("company_id", "bigint"), column("code", "character varying"), column("region_id", "bigint"), column("size", "text")),
		}, "c.id = s.company_id, c.region_id = s.region_id, c.code = s.code, ..."},
		// A key of an unknown table, when nothing better is known.
		{"companies JOIN visits", map[string]*tableColumns{
			"companies": columns(column("id", "bigint")), "visits": columns(column("id", "bigint"), column("firm_id", "bigint")),
		}, "..."},
		// What the database says is not said again.
		{"companies c JOIN staff s", map[string]*tableColumns{
			"companies": companies, "staff": {Columns: []columnDetails{column("company_id", "bigint"), column("code", "text")}, ForeignKeys: []foreignKey{{Column: "company_id", RefTable: "companies", RefColumn: "id"}}},
		}, "s.company_id = c.id, c.code = s.code, ..."},
	} {
		if got := strings.Join(offered(test.join, test.tables), ", "); got != test.want {
			t.Errorf("%s: %s, want %s", test.join, got, test.want)
		}
	}
	for table, one := range map[string]string{"companies": "company", "boxes": "box", "cases": "case", "statuses": "status", "addresses": "address", "users": "user", "staff": "staff", "status": "status"} {
		if singular(table) != one {
			t.Errorf("one of %s is a %s", table, singular(table))
		}
	}
	if !slices.Equal([]string{joinFamily("numeric(10,2)"), joinFamily("timestamp with time zone"), joinFamily("json")}, []string{"number", "time", "json"}) {
		t.Error("types are told apart wrongly")
	}
}
