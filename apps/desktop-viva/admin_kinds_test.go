package main

import "testing"

func TestAdministrationOfAServer(t *testing.T) {
	w := &workspace{connections: []connection{
		{ID: "sr", DatabaseType: "mysql", DriverProfile: "StarRocks"},
		{ID: "gbase", DatabaseType: "gbase"},
		{ID: "og", DatabaseType: "gaussdb", DriverProfile: "openGauss"},
		{ID: "gauss", DatabaseType: "gaussdb"},
		{ID: "kwdb", DatabaseType: "kwdb"},
		{ID: "quest", DatabaseType: "questdb"},
	}}
	for id, want := range map[string]struct {
		effective    string
		users, pages bool
	}{
		"sr":    {"starrocks", true, false},
		"gbase": {"mysql", true, true},
		"og":    {"gaussdb", true, true},
		"gauss": {"gaussdb", true, false},
		"kwdb":  {"kwdb", true, false},
		"quest": {"questdb", false, false},
	} {
		at := target{ConnectionID: id}
		if got := w.effectiveType(at); got != want.effective || hasUserEntry(got) != want.users || w.hasServerPages(at) != want.pages {
			t.Errorf("%s: type %q, users %v, pages %v", id, got, hasUserEntry(got), w.hasServerPages(at))
		}
	}
}

func TestAServerIsNamedWithItsVersionOnce(t *testing.T) {
	for version, want := range map[serverVersion]string{
		{Product: "PostgreSQL", Version: "17.4"}:                  "PostgreSQL 17.4",
		{Product: "openGauss", Version: "(openGauss 7.0.0) on x"}: "(openGauss 7.0.0) on x",
		{Product: "KingbaseES", Version: "KingbaseES V009R001"}:   "KingbaseES V009R001",
		{Product: "KingbaseES", Version: "V9R1"}:                  "KingbaseES V9R1",
	} {
		if got := version.identity(); got != want {
			t.Errorf("%+v is %q, want %q", version, got, want)
		}
	}
}

func TestTheSessionsWhichCanBeNarrowedToRunningSQL(t *testing.T) {
	for kind, want := range map[[2]string]bool{
		{"postgres", ""}: true, {"postgres", "polardb-postgres"}: true, {"postgres", "greenplum"}: false,
		{"mysql", "mysql"}: true, {"mysql", "mariadb"}: false, {"opengauss", ""}: false, {"kingbase", ""}: false,
	} {
		if got := hasActivityFilter(kind[0], kind[1]); got != want {
			t.Errorf("%v: %v", kind, got)
		}
	}
}
