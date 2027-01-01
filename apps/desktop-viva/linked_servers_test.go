package main

import "testing"

func TestTheSchemaOfALinkedServerIsReadable(t *testing.T) {
	for schema, want := range map[string]string{
		"dbo": "dbo", "": "",
		"__dbx_sqlserver_linked__:%E4%B8%BB%201|shop|dbo": "主 1.shop.dbo",
	} {
		at := target{Schema: schema}
		if got := at.shownSchema(); got != want || at.isLinked() != (got != schema) {
			t.Errorf("%q is shown as %q", schema, got)
		}
	}
}
