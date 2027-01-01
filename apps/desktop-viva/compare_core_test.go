package main

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestATableIsComparedWithTheOneOfItsName(t *testing.T) {
	d := &schemaCompare{picked: map[string]bool{"a": true, "B": true, "c": true}, mapped: map[string]string{"c": "a"}}
	tables := []string{"a", "b", "d"}
	want := func(name, other string) {
		t.Helper()
		if got := d.targetOf(name, tables); got != other {
			t.Errorf("%s is compared with %q, want %q", name, got, other)
		}
	}
	want("c", "a") // as the user said
	want("a", "")  // which has no other then
	want("B", "")
	d.options.AnyTableNameCase = true
	want("B", "b")
	tables = append(tables, "B2", "b2")
	want("b2", "b2")
	want("bB", "")
}

func TestASwapKeepsTheTablesTogether(t *testing.T) {
	d := &schemaCompare{picked: map[string]bool{"a": true, "x": true}, mapped: map[string]string{"x": "y"}}
	d.from.tables, d.to.tables = []string{"a", "x"}, []string{"a", "y"}
	d.swap()
	if !d.picked["a"] || !d.picked["y"] || len(d.picked) != 2 || d.mapped["y"] != "x" || len(d.mapped) != 1 {
		t.Errorf("picked %v, mapped %v", d.picked, d.mapped)
	}
}

func TestTheNameOfTheSchemaIsLeftOut(t *testing.T) {
	for sql, want := range map[string]string{
		`CREATE TABLE "journey"."demons" (`:       `CREATE TABLE "demons" (`,
		"REFERENCES journey.demons(id)":           "REFERENCES demons(id)",
		"SELECT my_journey.a, `journey`.`b`":      "SELECT my_journey.a, `b`",
		"journey.a = journey.b AND x = 'journey'": "a = b AND x = 'journey'",
	} {
		if got := withoutSchemaName(sql, "journey"); got != want {
			t.Errorf("%s became %s", sql, got)
		}
	}
}

func TestALineOfADefinitionIsAboutAPart(t *testing.T) {
	for _, test := range []struct {
		line string
		kind comparedKind
		name string
		want bool
	}{
		{`  "name" character varying(80) NOT NULL,`, comparedColumn, "name", true},
		{`  "name_en" text,`, comparedColumn, "name", false},
		{"  `id` int NOT NULL,", comparedColumn, "id", true},
		{"  UNIQUE KEY `by_name` (`name`)", comparedIndex, "by_name", true},
		{`CREATE INDEX "by_name" ON "a"."t"`, comparedIndex, "by_name", true},
		{"  PRIMARY KEY (`id`)", comparedIndex, "PRIMARY", true},
		{`  CONSTRAINT "fk" FOREIGN KEY ("a")`, comparedForeignKey, "fk", true},
		{") ENGINE=InnoDB", comparedOption, "engine", true},
	} {
		if got := describes(test.line, &comparedObject{Kind: test.kind, Name: test.name}); got != test.want {
			t.Errorf("%q is about %s: %v", test.line, test.name, got)
		}
	}
}

func dataForm() *dataCompare {
	d := &dataCompare{}
	d.forgetTables()
	d.from.tables, d.to.tables = []string{"a", "b"}, []string{"a", "z"}
	d.columns["a"] = &pickableColumns{list: []comparableColumn{{Name: "ID", Key: true}, {Name: "name"}, {Name: "updated_at", Audit: true}}}
	return d
}

func TestTheOnlyTableGoesWithTheOneOfItsName(t *testing.T) {
	d := dataForm()
	tick := func(names ...string) string {
		d.picked = map[string]bool{}
		for _, name := range names {
			d.picked[name] = true
		}
		d.followOnly(d.chosen())
		return d.target
	}
	if got := tick("a"); got != "a" {
		t.Errorf("a goes with %q", got)
	}
	if got := tick("b"); got != "" || d.targetOf("b") != "b" {
		t.Errorf("b goes with %q", got)
	}
	d.target = "z"
	if tick("a", "b"); d.targetOf("b") != "b" {
		t.Error("several go with those of their names")
	}
}

func TestKeyColumnsAreNeverIgnored(t *testing.T) {
	d := dataForm()
	d.ignored, d.ignoredIn["a"] = []string{"id", "UPDATED_AT"}, []string{"other"}
	if got := d.ignoredOf("a"); !slices.Equal(got, []string{"updated_at"}) {
		t.Errorf("ignored %v", got)
	}
	d.setKeys("a", []string{"updated_at"})
	if got := d.ignoredOf("a"); !slices.Equal(got, []string{"ID"}) {
		t.Errorf("ignored with another key %v", got)
	}
	d.setKeys("a", []string{"ID"})
	if _, manual := d.keysOf("a"); manual {
		t.Error("the primary key is not a choice of the user")
	}
	d.setKeys("a", nil)
	if keys, manual := d.keysOf("a"); !manual || keys == nil {
		t.Error("no key at all is a choice, which the core must not take for the primary key")
	}
}

func TestChosenRowsAreCounted(t *testing.T) {
	rows := dataRows{total: 10}
	rows.choose(true)
	rows.toggle(3)
	rows.toggle(4)
	rows.toggle(4)
	if rows.count() != 9 || rows.takes(3) || !rows.takes(4) {
		t.Errorf("%d of all, 3 %v, 4 %v", rows.count(), rows.takes(3), rows.takes(4))
	}
	rows.choose(false)
	rows.toggle(3)
	if rows.count() != 1 || !rows.takes(3) || rows.takes(4) {
		t.Errorf("%d of none, 3 %v, 4 %v", rows.count(), rows.takes(3), rows.takes(4))
	}
}

func TestARowInALine(t *testing.T) {
	var row comparedRow
	err := json.Unmarshal([]byte(`{"key":[["id",9007199254740993],["k","x"]],"values":[{"column":"n","source":"new","target":null},{"column":"b","source":true,"target":""}]}`), &row)
	if err != nil {
		t.Fatal(err)
	}
	if got := row.keyText(); got != "id=9007199254740993, k=x" {
		t.Errorf("key %q", got)
	}
	if got := row.text(modifiedRows); got != "n: NULL -> new, b:  -> true" {
		t.Errorf("changes %q", got)
	}
	if got := row.text(removedRows); got != "n=NULL, b=" {
		t.Errorf("removed %q", got)
	}
}

func TestALongScriptIsShownWithoutItsMiddle(t *testing.T) {
	if short, characters, _ := shortScript("SELECT 1;"); short != "SELECT 1;" || characters != 0 {
		t.Errorf("short script %q", short)
	}
	for _, script := range []string{strings.Repeat("INSERT;\n", 5000), strings.Repeat("好", 9000), strings.Repeat("a\n", 201)} {
		short, characters, lines := shortScript(script)
		if len(short) > previewCharacters+8 || strings.Count(short, "\n") > previewLines+2 || !strings.Contains(short, "…") {
			t.Errorf("%d bytes and %d lines are shown", len(short), strings.Count(short, "\n"))
		}
		if shown := len([]rune(short)) - 3; shown+characters != len([]rune(script)) || lines == 0 {
			t.Errorf("%d shown, %d not, of %d", shown, characters, len([]rune(script)))
		}
	}
}
