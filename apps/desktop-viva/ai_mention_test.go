package main

import (
	"slices"
	"strings"
	"testing"
)

func TestMentionIsFoundBeforeTheCaret(t *testing.T) {
	for text, want := range map[string]string{
		"@": "", "how many @pil": "pil", "(@shop.ord": "shop.ord", "中文 @客户": "客户", "@a@b": "a@b",
		"mail@host": "-", "@pil grims": "-", "": "-",
	} {
		found, ok := openMentionAt(text, len(text))
		if got := found.query; ok != (want != "-") || ok && (got != want || text[found.start:found.end] != "@"+want) {
			t.Errorf("%q: got %+v %v", text, found, ok)
		}
	}
	if found, ok := openMentionAt("@pil and more", 3); !ok || found.query != "pi" {
		t.Errorf("got %+v %v with the caret in the word", found, ok)
	}
}

func TestMentionIsWrittenAsTheWebClientWritesIt(t *testing.T) {
	at := target{ConnectionID: "c", Database: "d"}
	for _, test := range []struct{ schema, table, want string }{
		{"s", "orders", "@s.orders"}, {"", "客户", "@客户"}, {"my schema", `a"b`, `@"my schema"."a""b"`},
	} {
		if got := mentionTable(at, test.schema, test.table, false).Raw; got != test.want {
			t.Errorf("got %s, want %s", got, test.want)
		}
	}
	chat := &aiChat{}
	chat.mention(mentionTable(at, "s", "orders", false))
	chat.mention(mentionTable(at, "s", "ORDERS", false))
	if len(chat.mentions) != 1 {
		t.Errorf("got %+v", chat.mentions)
	}
}

func TestTemplatesHaveALimitTogether(t *testing.T) {
	long := strings.Repeat("字", 7000)
	set := templateSet{all: []aiTemplate{{"a", "A", long}, {"b", "B", long}, {"c", "C", long}, {"d", "D", "short"}}}
	if got := set.fitting([]string{"a", "gone", "b", "a", "c", "d"}); !slices.Equal(got, []string{"a", "b", "d"}) {
		t.Errorf("got %v", got)
	}
}

func TestTemplatesFollowTheDatabase(t *testing.T) {
	w := &workspace{connections: []connection{{ID: "p", DatabaseType: "postgres"}, {ID: "m", DatabaseType: "mysql"}}}
	w.ai.loaded = true
	set := &w.ai.templates
	set.loaded, set.all = true, []aiTemplate{{"a", "A", "x"}, {"b", "B", "y"}}
	w.ai.settings.Selection.DefaultTemplates = map[string][]string{"mysql": {"b"}}
	w.ai.settings.Selection.LastTemplates = map[string][]string{"postgres": {"a"}, "mysql": {"a"}}
	check := func(id string, want ...string) {
		t.Helper()
		w.chat().at = target{ConnectionID: id}
		if set.follow(w); !slices.Equal(set.chosen, want) {
			t.Errorf("got %v, want %v", set.chosen, want)
		}
	}
	check("p", "a") // what was used last
	set.chosen = nil
	check("p") // the user's choice stays
	check("m", "b")
	check("p") // and nothing comes back by itself
}

func TestFailureIsSaidInTheLanguageOfTheUser(t *testing.T) {
	const message = "Database returned an SQL error (stage: execute).\n\nERROR: no such column"
	if got := ownWords(message); got != message {
		t.Errorf("got %q", got)
	}
	if got := ownWords("ERROR: no such column"); got != "ERROR: no such column" {
		t.Errorf("got %q", got)
	}
}
