package main

import (
	"slices"
	"strings"
	"testing"
)

// applied is a statement after an intention.
func applied(statement string, choice intention) string {
	for _, edit := range slices.Backward(choice.edits) {
		statement = statement[:edit.span.Start] + edit.text + statement[edit.span.End:]
	}
	return statement
}

func TestNameIntentions(t *testing.T) {
	check := func(sql, needle string, want ...string) {
		t.Helper()
		at := strings.Index(sql, needle)
		var got []string
		for _, choice := range nameIntentions("postgres", sql, at, at) {
			got = append(got, applied(sql, choice))
		}
		if !slices.Equal(got, want) {
			t.Errorf("%s at %q:\n got %q\nwant %q", sql, needle, got, want)
		}
	}
	check("select name from users u", "name", "select u.name from users u")
	check("select name from public.users", "name", "select users.name from public.users")
	check("select u.name from users u", "name", "select name from users u")
	check("select public.users.name from public.users", "name", "select name from public.users")
	check("select ID, \"Name\" from t", "ID", "select t.ID, \"Name\" from t")
	check("select ID, \"Name\" from t", "\"Name", "select ID, t.\"Name\" from t")
	check("select a from x join y on x.i = y.i", "a f", "select x.a from x join y on x.i = y.i", "select y.a from x join y on x.i = y.i")
	// Written after one table elsewhere, it is that table's.
	check("select total from users u join orders o on o.uid = u.id where o.total > 1", "total", "select o.total from users u join orders o on o.uid = u.id where o.total > 1")
	// Without the table it would be ambiguous.
	check("select u.id from users u join orders o on o.id = u.id", "id from")
	check("select a from t where b in (select c from s)", "c from", "select a from t where b in (select s.c from s)")
	check("update t set a = 1 where b = 2", "b = 2", "update t set a = 1 where t.b = 2")
	// A table, an alias, a function, a keyword and a name the list gives are no columns.
	for sql, needle := range map[string]string{
		"select name from users u":         "users",
		"select u.name from users u":       "u.",
		"select count(a) n from t":         "count",
		"select a as b from t order by b":  "b from",
		"select a b from t order by b":     "b from",
		"select a from t order by a desc":  "desc",
		"select 'a' from t":                "a'",
		"select a":                         "a",
		"select a from t where x = :value": "value",
	} {
		check(sql, needle)
	}
}

func TestQualifyTheSelection(t *testing.T) {
	sql := "select id, name, count(id) n, 'id' from users u where id > 0 order by n"
	choices := nameIntentions("postgres", sql, 0, len(sql))
	if len(choices) != 1 || choices[0].kind != qualifySelection {
		t.Fatalf("%+v", choices)
	}
	want := "select u.id, u.name, count(u.id) n, 'id' from users u where u.id > 0 order by n"
	if got := applied(sql, choices[0]); got != want {
		t.Errorf("got %s, want %s", got, want)
	}
	from := strings.Index(sql, "name")
	if got := applied(sql, nameIntentions("postgres", sql, from, from+4)[0]); got != strings.Replace(sql, "name", "u.name", 1) {
		t.Errorf("one word of it: %s", got)
	}
}
