package main

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

// A setting that is not in the list cannot be found, and one that is called something else
// is not scrolled to.
func TestEverySettingCanBeSearchedFor(t *testing.T) {
	known := map[string]bool{}
	for _, entry := range settingEntries {
		known[entry.label] = true
	}
	files, err := filepath.Glob("settings_*.go")
	if err != nil {
		t.Fatal(err)
	}
	cards := regexp.MustCompile(`\b(?:(?:switchCard|settingCard|smallSwitch|settingLabel|settingField|declareSetting|updateHeading)\(|declareNumber\(w, |(?:choice|number|toggle)\("\w+", )"([^"]+)"`)
	found := map[string]bool{"Database Backups": true, "Tunnels": true, "Custom SQL rules": true, "WebDAV Sync": true, "S3 Sync": true, "Snippet Sync": true, "Local Backup": true} // the sections as they are, and labels that have a name
	for _, name := range files {
		source, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		for _, card := range cards.FindAllStringSubmatch(string(source), -1) {
			if found[card[1]] = true; !known[card[1]] {
				t.Errorf("%s: %q is not in settingEntries", name, card[1])
			}
		}
	}
	for label := range known {
		if !found[label] {
			t.Errorf("there is no setting %q", label)
		}
	}
	if found := findSettings("wrap LONG"); len(found) != 1 || found[0].label != "Word wrap" {
		t.Errorf("found %v", found)
	}
	if found := findSettings("join lines"); len(found) != 1 || !found[0].action {
		t.Errorf("found %v", found)
	}
}
