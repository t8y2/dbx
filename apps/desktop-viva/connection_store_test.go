package main

import (
	"regexp"
	"testing"
)

func TestConnectionSubtitleHidesTheAddress(t *testing.T) {
	for _, test := range []struct {
		connection connection
		want       string
	}{
		{connection{DatabaseType: "postgres", Host: "db.eu.example.com", Port: 5432}, "PostgreSQL · db.***.***.com:****"},
		{connection{DatabaseType: "mysql", Host: "example.com", Port: 3306}, "MySQL · example.***:****"},
		{connection{DatabaseType: "mysql", Host: "localhost", Port: 3306}, "MySQL · ***:****"},
		{connection{DatabaseType: "sqlite", Host: "/data/a.db"}, "SQLite · /data/a.db"},
		{connection{DatabaseType: "redis", Host: "10.0.0.7", Port: 6379}, "redis · 10.***.***.7:****"},
	} {
		if got := test.connection.subtitle(); got != test.want {
			t.Errorf("the subtitle is %q, want %q", got, test.want)
		}
	}
}

func TestSavedConnectionsReplaceGivenOnes(t *testing.T) {
	saved := []connection{{ID: "a", Name: "edited"}, {ID: "b"}}
	merged := mergeConnections(saved, []connection{{ID: "c"}, {ID: "a", Name: "given"}})
	if len(merged) != 3 || merged[0].Name != "edited" || merged[2].ID != "c" {
		t.Fatalf("merged into %+v", merged)
	}
}

func TestDraftIsNamedWhenTheUserDidNot(t *testing.T) {
	draft := newDraft(kindOf("postgres"))
	if draft.Port != 5432 || draft.Username != "postgres" || !draft.SavePassword {
		t.Fatalf("a new connection starts with %+v", draft)
	}
	if name := draft.named().Name; !regexp.MustCompile(`^PostgreSQL_[0-9a-z]{4}$`).MatchString(name) {
		t.Errorf("the name made up is %q", name)
	}
	if !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(draft.ID) {
		t.Errorf("the ID is %q", draft.ID)
	}
}
