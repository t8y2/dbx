package main

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestMCPLevelsOfRules(t *testing.T) {
	var p mcpPolicy
	p.setGroupLevel("g", mcpReadOnly)
	if p.inherited([]string{"g"}) != mcpReadOnly || p.inherited(nil) != mcpSafeWrite {
		t.Fatalf("inherited: %s, %s", p.inherited([]string{"g"}), p.inherited(nil))
	}
	p.setConnectionLevel("c", []string{"g"}, mcpFull)
	rule, known := p.connectionRule("c")
	if !known || rule.setting() != mcpFull || rule.legacy() {
		t.Fatalf("connection: %+v", rule)
	}
	// A rule that says what is inherited anyway is not kept.
	p.setConnectionLevel("c", []string{"g"}, mcpInherit)
	if len(p.ConnectionPolicies) != 0 {
		t.Fatalf("kept %+v", p.ConnectionPolicies)
	}
}

func TestMCPOldRuleStaysACeiling(t *testing.T) {
	p := mcpPolicy{ReadOnly: true, ConnectionPolicies: []mcpConnectionRule{{
		ConnectionID: "c", AllowDangerousSQL: true, ExecutionModeConfigured: true, DatabaseScope: selectedDatabases,
		AllowedDatabases: []string{"a"}, DatabasePolicies: []mcpDatabaseRule{{DatabaseName: "a", AllowDangerousSQL: true}},
	}}}
	p.setConnectionLevel("c", nil, mcpInherit)
	rule, _ := p.connectionRule("c")
	if rule.setting() != mcpReadOnly || !rule.DatabasePolicies[0].ReadOnly || rule.legacy() {
		t.Fatalf("an old rule widened: %+v", rule)
	}
}

func TestMCPReadOnlyTakesBackSalesforceWrites(t *testing.T) {
	var p mcpPolicy
	if !p.allowSalesforceDML("c", nil, true) {
		t.Fatal("refused where writing is allowed")
	}
	p.setConnectionLevel("c", nil, mcpReadOnly)
	if rule, _ := p.connectionRule("c"); rule.AllowSalesforceDML {
		t.Fatal("kept on a read only connection")
	}
	if p.allowSalesforceDML("c", nil, true) {
		t.Fatal("allowed on a read only connection")
	}
}

func TestMCPVisibility(t *testing.T) {
	layout := &connectionLayout{Order: []layoutEntry{{Type: groupEntry, ID: "g", Children: []layoutEntry{
		{Type: connectionEntry, ID: "c"}, {Type: groupEntry, ID: "h", Children: []layoutEntry{{Type: connectionEntry, ID: "d"}}},
	}}}}
	groups, connections := groupContents(layout, "g")
	if !slices.Equal(groups, []string{"h"}) || !slices.Equal(connections, []string{"c", "d"}) {
		t.Fatalf("contents: %v %v", groups, connections)
	}
	p := mcpPolicy{AllowedConnectionIDs: []string{"c", "other"}, AllowedGroupIDs: []string{"h"}}
	p.setGroupVisible("g", groups, connections, true)
	if !slices.Equal(p.AllowedGroupIDs, []string{"g"}) || !slices.Equal(p.AllowedConnectionIDs, []string{"other"}) {
		t.Fatalf("chosen: %v %v", p.AllowedGroupIDs, p.AllowedConnectionIDs)
	}
	p.setConnectionVisible("other", false)
	// An empty list is nothing; only no list is everything.
	if encoded, _ := json.Marshal(p.sent()); !p.customScope() || !strings.Contains(string(encoded), `"allowedConnectionIds":[]`) {
		t.Fatalf("sent %s", encoded)
	}
}

func TestMCPRememberedTools(t *testing.T) {
	w := &workspace{}
	w.mcp.dir = t.TempDir()
	if w.consented("dbx_x") {
		t.Fatal("allowed without an answer")
	}
	w.consent("dbx_x")
	if !w.consented("dbx_x") || w.consented("dbx_y") {
		t.Fatal("not the tool that was remembered")
	}
	if until := w.consents()["dbx_x"]; until.After(time.Now().Add(consentLife)) {
		t.Fatalf("until %v", until)
	}
}

func TestMCPPaneSearchIgnoresCaseAndSpaces(t *testing.T) {
	names := []string{"Sales", "salary", "hr"}
	pane := mcpPane{search: " SAL "}
	if got := pane.matching(names); !slices.Equal(got, []string{"Sales", "salary"}) || names[2] != "hr" {
		t.Fatal(got, names)
	}
}
