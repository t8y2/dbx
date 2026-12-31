package main

import (
	"encoding/json"
	"testing"
)

func TestFormatterSettingKeepsWhatDiffersAndWhatIsUnknown(t *testing.T) {
	stored := `{"sqlFormatter":{"tabWidth":4,"keywordCase":"upper","linesBetweenQueries":1,"commaPosition":7,"later":[1],"paramTypes":{"named":[":"]}}}`
	p := readPreferences(json.RawMessage(stored))
	want := rawSetting(`{"commaPosition":7,"later":[1],"paramTypes":{"named":[":"]},"tabWidth":4}`)
	if p.Formatter != want {
		t.Errorf("read %s, want %s", p.Formatter, want)
	}
	if p.Formatter.option("tabWidth") != 4.0 || p.Formatter.option("commaPosition") != "after" || p.Formatter.option("keywordCase") != "upper" {
		t.Error("an option is not the stored one, or the default for one of another type")
	}
	p.Formatter = p.Formatter.with("keywordCase", "lower")
	if !p.lowerCase() {
		t.Error("keywords are not in lower case")
	}
	if back := p.Formatter.with("keywordCase", "upper"); back != want {
		t.Errorf("after a change and back: %s, want %s", back, want)
	}
}

func TestResetFormatterIsStoredAsAnEmptyObject(t *testing.T) {
	before := defaultPreferences
	before.Formatter = before.Formatter.with("tabWidth", 4.0)
	patch, err := json.Marshal(defaultPreferences.changed(before))
	if want := `{"sqlFormatter":{}}`; err != nil || string(patch) != want {
		t.Errorf("got %s, %v, want %s", patch, err, want)
	}
}

func TestBlockingNeedsAsking(t *testing.T) {
	p := readPreferences(json.RawMessage(`{"confirmDangerousSqlExecution":false,"blockDdlExecution":true}`))
	if p.ConfirmDangerous || p.BlockDDL {
		t.Errorf("got %+v", p)
	}
}

func TestVariableChoicesAreSparse(t *testing.T) {
	var none rawSetting
	if !none.variable("oracle", "substitution") || none.variable("mysql", "substitution") || none.variable("neo4j", "named") || !none.variable("duckdb", "dollar") {
		t.Error("the defaults are wrong")
	}
	off := none.withVariable("mysql", "positional", false)
	if want := rawSetting(`{"mysql":{"positional":false}}`); off != want || off.variable("mysql", "positional") || !off.variable("postgres", "positional") {
		t.Errorf("got %s, want %s", off, want)
	}
	if back := off.withVariable("mysql", "positional", true); back != "" {
		t.Errorf("a choice as the default stays: %s", back)
	}
	// Whether it is the default depends on the database.
	if kept := none.withVariable("kingbase", "substitution", false); kept != `{"kingbase":{"substitution":false}}` {
		t.Errorf("got %s", kept)
	}
	read := readPreferences(json.RawMessage(`{"sqlVariableSyntaxOverrides":{"mysql":7,"oracle":{"named":false,"shell":true}}}`))
	if want := rawSetting(`{"oracle":{"named":false}}`); read.Variables != want {
		t.Errorf("read %s, want %s", read.Variables, want)
	}
}
