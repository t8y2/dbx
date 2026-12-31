package main

import (
	"strings"
	"testing"
)

// The expected letters were read from the web client: K keyword, T type, I
// identifier, B table, S string, N number, C comment.
func TestHighlightMatchesTheWebClient(t *testing.T) {
	letters := map[codeInk]string{
		keywordInk: "K", builtinInk: "K", typeInk: "T", identifierInk: "I", tableInk: "B", stringInk: "S", numberInk: "N", noteInk: "C",
	}
	for _, test := range []struct{ sql, want string }{
		{`UPDATE journey.pilgrims SET name = 'x' WHERE pilgrims.id = 1;`, "K I B K I S K I I N"},
		{`INSERT INTO journey.realms (id, name) VALUES (1, 'a');`, "K K I B I I K N S"},
		{`DELETE FROM realms r USING pilgrims p WHERE r.id = p.realm_id;`, "K K B I K B I K I I I I"},
		{`TRUNCATE TABLE realms;`, "K K I"},
		{`SELECT * FROM a, b x, (SELECT 1 FROM c) d LEFT JOIN "Quoted" q USING (id) CROSS JOIN LATERAL f(1) g;`,
			"K K B B I K N K B I K K B I K I K K K I N I"},
		{`WITH t AS (SELECT * FROM a) SELECT t.x, a.y FROM t;`, "K I K K K B K I I I I K B"},
		{`ALTER TABLE a ADD COLUMN b int;`, "K K I K K I T"},
		{`SELECT extract(year from d) FROM db.sch.tab WHERE b'01' = x'ff' AND N'a' <> .5 AND 0x1F > 1.;`,
			"K K I K B K I I B K N N K S N K N N"},
		{`select a::numeric(10,2), array[1,2], type, name, level, key FROM information_schema.tables t2;`,
			"K I T N N T N N I I I I K I B I"},
		{`/* open /* nested */ still */ SELECT E'a\'b', "a b", now(), count(*), upper(n) FROM ONLY a -- end`,
			"C K S I K K K I K K B C"},
	} {
		var h highlighter
		h.update(dialectFor("postgres"), test.sql)
		var got []string
		for i := range h.tokens {
			if letter := letters[h.inks[i]]; letter != "" {
				got = append(got, letter)
			}
		}
		if s := strings.Join(got, " "); s != test.want {
			t.Errorf("%s\n got %s\nwant %s", test.sql, s, test.want)
		}
	}
}

func TestHighlightLinesOfAnOpenString(t *testing.T) {
	var h highlighter
	h.update(dialectFor("postgres"), "SELECT 'a\n中文\nb' FROM t")
	runs := h.line("", 1, "中文", nil)
	if len(runs) != 1 || runs[0].Start != 0 || runs[0].End != len("中文") || runs[0].Color != codeColors[stringInk] {
		t.Fatalf("runs = %+v, want the whole line as a string", runs)
	}
}
