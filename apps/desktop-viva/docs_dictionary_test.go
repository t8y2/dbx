package main

import (
	"encoding/json"
	"testing"
	"time"
)

func TestADictionaryNamesItsFileAndReadsTheProfilesOfTheWebClient(t *testing.T) {
	d := dataDictionary{format: "docx", databases: []dictionaryPlace{{Database: "a/b", on: true}, {Database: "c"}}}
	if name := d.fileName(); name != "a_b-data-dictionary.docx" {
		t.Errorf("the file is %s", name)
	}
	if path := stampedPath("/tmp/a.b/c.pdf", time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)); path != "/tmp/a.b/c_20260102030405.pdf" {
		t.Errorf("with its time it is %s", path)
	}
	const stored = `{"version":1,"databases":["shop"],"schemas":[{"database":"shop","name":"s"}],"objects":[{"database":"shop","schema":"s","name":"boats"}],` +
		`"layout":{"includeCover":true,"title":"Shop","marginCm":1.5,"paper":"A3"},"appendTimestamp":true,"overwrite":false,"continueOnError":true,"fileName":""}`
	profile, ok := readDictionaryProfile([]byte(stored))
	if !ok || profile.Format != "pdf" || profile.Layout.Margin != 1.5 || profile.Objects[0].Name != "boats" || profile.Schemas[0].Name != "s" {
		t.Errorf("the profile is %+v", profile)
	}
	for _, other := range []string{`{}`, `[]`, `{"version":1,"databases":[],"objects":[],"layout":{},"format":"exe"}`} {
		if _, ok := readDictionaryProfile([]byte(other)); ok {
			t.Errorf("%s is no profile", other)
		}
	}
	d.objects, d.order = []dictionaryObject{{Database: "a/b", Name: "x", Kind: "TABLE"}, {Database: "a/b", Name: "y", Kind: "VIEW"}}, []int{1, 0}
	request, _ := json.Marshal(d.request("/tmp/x", "pdf", true)["objects"])
	if string(request) != `[{"database":"a/b","schema":"","name":"y","kind":"VIEW"},{"database":"a/b","schema":"","name":"x","kind":"TABLE"}]` {
		t.Errorf("the objects are %s", request)
	}
}
