package main

import (
	"slices"
	"testing"
)

func TestTextColors(t *testing.T) {
	names := map[codeInk]string{noteInk: "note", identifierInk: "name", stringInk: "string", numberInk: "number", builtinInk: "word", typeInk: "type", operatorInk: "operator", keywordInk: "tag"}
	for _, test := range []struct {
		format, text string
		want         []string
	}{
		{"json", `{"a": "b", "c": [1, true]}`, []string{`name "a"`, `string "b"`, `name "c"`, "number 1", "word true"}},
		{"yaml", "# n\na.b: 1\n- c: 'x' # m\nurl: http://h#i\n---", []string{"note # n", "name a.b", "name c", "string 'x'", "note # m", "name url", "operator ---"}},
		{"properties", "! n\na.b = c\\\n d\ne", []string{"note ! n", "name a.b", "string c\\\n d", "name e"}},
		{"toml", "[a]\nb = \"c\" # n\nd = true", []string{"type [a]", "name b", `string "c"`, "note # n", "name d", "word true"}},
		{"xml", `<!-- n --><a b="c">&amp;</a>`, []string{"note <!-- n -->", "tag <a", "name b", `string "c"`, "tag >", "word &amp;", "tag </a", "tag >"}},
		{"sql", "select 'a', 12 -- n\nfrom t", []string{"tag select", "string 'a'", "number 12", "note -- n", "tag from"}},
		{"shell", "# n\nA=1\nif [ $A ]; then echo \"x\"; fi", []string{"note # n", "name A", "tag if", "word $A", "tag then", `string "x"`, "tag fi"}},
		{"dockerfile", "FROM a\n# n\nrun echo $X 'y'", []string{"tag FROM", "note # n", "tag run", "word $X", "string 'y'"}},
		{"nginx", "server { listen 80; # n\n root $r; }", []string{"tag server", "tag listen", "number 80", "note # n", "tag root", "word $r"}},
		{"text", "a: 1", nil},
	} {
		var colors textColors
		colors.update(test.format, test.text)
		var got []string
		for _, part := range colors.parts {
			got = append(got, names[part.ink]+" "+test.text[part.start:part.end])
		}
		if !slices.Equal(got, test.want) {
			t.Errorf("%s: %q", test.format, got)
		}
	}
}

func TestColorsOfALine(t *testing.T) {
	var colors textColors
	colors.update("xml", "<!-- a\nb --><c/>")
	if runs := colors.line("", 1, "b --><c/>", nil); len(runs) != 3 || runs[0].Start != 0 || runs[0].End != 5 {
		t.Errorf("%+v", runs)
	}
}

func TestBlockComments(t *testing.T) {
	if got := blockCommented("  <a/>\n  <b/>"); got != "  <!-- <a/>\n  <b/> -->" {
		t.Errorf("%q", got)
	}
	if got := blockCommented("  <!-- <a/> -->"); got != "  <a/>" {
		t.Errorf("%q", got)
	}
	if start, end := lineAround("ab\ncd\nef", 4, 6); start != 3 || end != 5 {
		t.Errorf("%d-%d", start, end)
	}
}
