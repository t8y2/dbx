package main

import "testing"

func TestProductionScopesAreThoseThatAreProtected(t *testing.T) {
	w := testWorkspace()
	w.connections = []connection{
		{ID: "a", Name: "Orders", connectionLook: connectionLook{ProductionDatabases: "shop\nbilling"}},
		{ID: "b", Name: "Legacy", connectionLook: connectionLook{Production: true, ProductionDatabases: "old"}},
		{ID: "c", Name: "Test"},
	}
	scopes := w.productionScopes()
	if len(scopes) != 2 || len(scopes[0].databases) != 2 || !scopes[1].whole || scopes[1].databases != nil {
		t.Fatalf("they are %+v", scopes)
	}
	if !scopes[0].matches("bill") || scopes[0].matches("old") || !scopes[1].matches("bill") {
		t.Error("the search does not keep what can have the name")
	}
}
