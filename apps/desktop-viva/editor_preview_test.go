package main

import "testing"

func TestChangesCanBePreviewed(t *testing.T) {
	for sql, want := range map[string]bool{
		"update t set a = 1":              true,
		"  DELETE FROM t":                 true,
		"Insert into t values (1)":        true,
		"select * from t":                 false,
		"updated_rows":                    false,
		"with x as (select 1) delete t":   false,
		"-- update t set a = 1\nselect 1": false,
	} {
		if got := changesRows.MatchString(sql); got != want {
			t.Errorf("%q: %t, want %t", sql, got, want)
		}
	}
}
