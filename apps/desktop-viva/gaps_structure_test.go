package main

import "testing"

// Doris and StarRocks are saved as MySQL with a profile, and have rules of their own.
func TestStructureTypeOfAProfile(t *testing.T) {
	w := &workspace{connections: []connection{
		{ID: "sr", DatabaseType: "mysql", DriverProfile: "starrocks"},
		{ID: "tidb", DatabaseType: "mysql", DriverProfile: "tidb"},
	}}
	if got := w.structureType(target{ConnectionID: "sr"}); got != "starrocks" {
		t.Errorf("StarRocks follows %s", got)
	}
	if got := w.structureType(target{ConnectionID: "tidb"}); got != "mysql" {
		t.Errorf("TiDB follows %s", got)
	}
}

// The databases whose structure the web client changes are those the native client does.
func TestStructureRules(t *testing.T) {
	for databaseType, want := range map[string]structureLimits{
		"opengauss": {name: "openGauss", columns: true, comments: true, foreignKeys: true, constraints: true},
		"doris":     {name: "Apache Doris", columns: true, comments: true, moves: true},
	} {
		got := limitsOf[databaseType]
		if got == nil {
			t.Fatalf("no rules for %s", databaseType)
		}
		if got.columns != want.columns || got.comments != want.comments || got.moves != want.moves || len(got.indexTypes) == 0 || len(got.presets) == 0 {
			t.Errorf("%s: %+v", databaseType, got)
		}
	}
	for _, databaseType := range []string{"trino", "redis", "cassandra"} {
		if limitsOf[databaseType] != nil {
			t.Errorf("%s cannot be changed", databaseType)
		}
	}
}

func TestANestedTypeKeepsTheLengthOfItsElement(t *testing.T) {
	if base, length := splitType("array<varchar(10)>"); base != "array<varchar(10)>" || length != "" {
		t.Errorf("%q, %q", base, length)
	}
}
