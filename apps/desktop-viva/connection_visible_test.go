package main

import (
	"slices"
	"testing"
)

func TestThePatternsOfVisibleDatabases(t *testing.T) {
	if got := wildcardsOf(" a% ,b_；%\n a%"); !slices.Equal(got, []string{"a%", "b_", "%"}) {
		t.Errorf("patterns %q", got)
	}
	names := []databaseChoice{{Name: "app_one"}, {Name: "shop"}, {Name: "mysql", System: true}}
	for _, test := range []struct {
		typed             string
		selected          []string
		databases, rules  []string
		canSave, filtered bool
	}{
		// What would show anyway is no filter.
		{selected: []string{"app_one", "shop"}, canSave: true},
		// With the system's, all is all also of tomorrow.
		{selected: []string{"app_one", "shop", "mysql"}, rules: everyDatabase, canSave: true},
		{typed: "app%", selected: []string{"app_one", "shop", "mysql"}, rules: everyDatabase, canSave: true},
		{typed: "app%", selected: []string{"shop"}, databases: []string{"shop"}, rules: []string{"app%"}, canSave: true},
		{typed: "app%, %", databases: nil, rules: []string{"app%"}, canSave: true},
		{typed: "%", canSave: true},
		{selected: []string{"shop"}, databases: []string{"shop"}, canSave: true},
		{},
	} {
		p := databasePicker{names: names, selected: map[string]bool{}}
		for _, name := range test.selected {
			p.selected[name] = true
		}
		p.editRules(&connectionConfig{})
		p.typed, p.rules = test.typed, rulesOf(test.typed)
		if p.canSave() != test.canSave {
			t.Errorf("%q %v: can save %v", test.typed, test.selected, p.canSave())
		}
		if !test.canSave {
			continue
		}
		var config connectionConfig
		p.save(&config)
		if !slices.Equal(config.VisibleDatabases, test.databases) || !slices.Equal(config.VisiblePatterns, test.rules) {
			t.Errorf("%q %v: saved %q %q", test.typed, test.selected, config.VisibleDatabases, config.VisiblePatterns)
		}
	}
}

func TestWhatAPatternShows(t *testing.T) {
	p := databasePicker{names: []databaseChoice{{Name: "app_one"}, {Name: "App"}, {Name: "shop"}}, selected: map[string]bool{"shop": true}, rules: []string{"app%"}}
	if got, _ := p.listed(selectedSide); !slices.Equal(got, []string{"app_one", "shop"}) {
		t.Errorf("selected side %q", got)
	}
	if got, _ := p.listed(availableSide); !slices.Equal(got, []string{"App"}) {
		t.Errorf("available side %q", got)
	}
	if only, some := p.matchedOnly(); only != 1 || !some {
		t.Errorf("matched only %d %v", only, some)
	}
}
