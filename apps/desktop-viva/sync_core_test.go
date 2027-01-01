package main

import (
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

var testCatalog = syncCatalog{
	Encrypted:   true,
	Connections: []syncItem{{"a", "Shop"}, {"b", "Archive"}}, ConnectionSecrets: []string{"a", "b"},
	Files:  []syncItem{{"f", "report.sql"}},
	Editor: []syncItem{{"fontSize", "fontSize"}, {"wordWrap", "wordWrap"}},
	AI:     []syncItem{{"m", "Claude"}}, Plugins: []pluginItem{{"p", "x", "Plugin"}, {"p", "y", "Plugin"}},
	Sidebar: true,
}

// What is not ticked must not be missing in the selection: that would take all of it, and
// delete what the snapshot does not have.
func TestSelectionNamesEveryList(t *testing.T) {
	groups := syncGroups(&testCatalog, nil, false)
	for _, group := range groups {
		group.tick(false)
	}
	encoded, err := json.Marshal(selected(groups))
	if err != nil {
		t.Fatal(err)
	}
	for _, list := range []string{"connections", "connectionSecrets", "tunnelProfiles", "tunnelSecrets", "savedSqlFolders", "savedSqlFiles", "desktopSettings", "editorSettings", "aiConfigs", "pluginUiStorage"} {
		if !strings.Contains(string(encoded), `"`+list+`":[]`) {
			t.Errorf("%s is not empty in %s", list, encoded)
		}
	}
	if !strings.Contains(string(encoded), `"sidebarLayout":false`) || !strings.Contains(string(encoded), `"includeSecrets":false`) {
		t.Errorf("selected %s", encoded)
	}
}

func TestCredentialsGoWithTheirConnections(t *testing.T) {
	groups := syncGroups(&testCatalog, nil, true)
	groups[0].lines[1].on = false
	chosen := selected(groups)
	if !slices.Equal(*chosen.Connections, []string{"a"}) || !slices.Equal(*chosen.ConnectionSecrets, []string{"a"}) {
		t.Errorf("selected %v with the credentials of %v", *chosen.Connections, *chosen.ConnectionSecrets)
	}
	if !chosen.Secrets || !chosen.Credentials || len(*chosen.Plugins) != 2 || (*chosen.Plugins)[1].Key != "y" {
		t.Errorf("selected %+v", chosen)
	}
}

func TestSnapshotTellsWhatItChanges(t *testing.T) {
	effects := syncEffects{
		"connections":    {"a": "same", "b": "new"},
		"editorSettings": {"fontSize": "replaced", "wordWrap": "same"},
	}
	choice := syncChoice{groups: syncGroups(&testCatalog, effects, false)}
	if added, replaced, intact := choice.effects(); added != 1 || replaced != 1 || intact != 2 {
		t.Errorf("%d new, %d replaced, %d unchanged", added, replaced, intact)
	}
	for _, group := range choice.groups {
		for _, line := range group.lines {
			if line.list == "editorSettings" && !slices.Equal(line.changed, []string{"fontSize"}) {
				t.Errorf("the settings that change are %v", line.changed)
			}
		}
	}
	choice.dropSecrets()
	if slices.ContainsFunc(choice.groups, func(g *syncGroup) bool { return g.secret }) {
		t.Error("the encrypted group is still there")
	}
}

func TestPlacesAreKeptWithoutPasswords(t *testing.T) {
	path := filepath.Join(t.TempDir(), "viva-sync.json")
	places, err := readSyncPlaces(path)
	if err != nil || places.Method != webdavSync || places.WebDAV.Path != defaultSnapshotPath {
		t.Fatalf("read %+v, %v", places, err)
	}
	places.WebDAV.Endpoint = " https://example.com/ "
	at := places.place("hunter2")["at"].(map[string]any)
	if at["endpoint"] != "https://example.com/" || at["password"] != "hunter2" {
		t.Errorf("the place is %v", at)
	}
	page := syncPage{places: places, access: "hunter2"}
	if kept := string(page.encoded()); strings.Contains(kept, "hunter2") {
		t.Errorf("kept %s", kept)
	}
}

func TestReportHasNothingOfTheUser(t *testing.T) {
	got := reportable("2027-01-01\nDBX Viva\npaint: duplicate key \"customers\" in /home/ann/x\n\ngoroutine 1\n\t/home/ann/go/a.go:3\n", "/home/ann")
	want := "2027-01-01\nDBX Viva\npaint: duplicate key \"…\" in ~/x\n\ngoroutine 1\n\t~/go/a.go:3"
	if got != want {
		t.Errorf("got %q", got)
	}
}
