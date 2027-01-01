package main

import (
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestASchedulesDirectoryStaysBelowTheChosenOne(t *testing.T) {
	for pattern, valid := range map[string]bool{
		"": true, defaultRunDirectory: true, "{schedule}/{date}/{timestamp}-{runId}": true, "/a": false, "a/": false, "a/../b": false,
		"./a": false, "C:a": false, `\a`: false, `a\b`: true,
	} {
		if validRunDirectory(pattern) != valid {
			t.Errorf("%q: %v", pattern, !valid)
		}
	}
	times := scheduleTimes{backupSchedule: backupSchedule{Name: "Nightly", RunDirectory: "{schedule}/{date}", TimeZone: "Europe/Berlin"}}
	times.coming = time.Date(2027, 1, 1, 23, 30, 0, 0, time.UTC)
	config := backupConfig{Directory: "/b", FileName: "{database}-{timestamp}", Format: gzipBackup}
	if path := filepath.ToSlash(times.examplePath(&config)); path != "/b/Nightly/20270102/database-20270102-003000.sql.gz" {
		t.Error(path)
	}
}

func TestAScheduleKeepsWhatItsFormDoesNotShow(t *testing.T) {
	w := &workspace{connections: []connection{{ID: "a", DatabaseType: "mysql"}}}
	schedule := backupSchedule{
		ID: "s", Name: "Nightly", Frequency: everyWeek, Interval: 12, TimeOfDay: "03:30", Weekday: 5, Retention: 0, TimeZone: "UTC",
		Created: "2026-01-01T00:00:00Z", Updated: "2026-01-02T00:00:00Z", LastRun: "2026-01-02T03:30:00Z", LastStatus: "success",
		backupConfig: backupConfig{ConnectionID: "a", Scope: butMatches, Patterns: []string{"log_*", "tmp"}, Directory: "/b", Data: true, Format: gzipBackup},
	}
	w.editSchedule(schedule)
	f := &w.backups.form
	made := f.schedule.made(f)
	if made.Updated != schedule.Updated || made.LastRun != schedule.LastRun || made.Retention != 0 || made.Interval != 12 || !slices.Equal(made.Patterns, schedule.Patterns) {
		t.Errorf("%+v", made)
	}
	if made.FileName != defaultFileName || made.RunDirectory != defaultRunDirectory {
		t.Error("the core does not take an empty name", made.FileName, made.RunDirectory)
	}
	if made.when() != "Friday at 03:30" || !slices.Equal(made.what(), []string{"All databases", "2 exclude rules"}) {
		t.Error(made.when(), made.what())
	}
	if f.schedule.forever = false; f.schedule.made(f).Retention != 10 {
		t.Error("the usual number of runs")
	}
}

func TestATableThatIsGoneStaysChosenUntilItIsTakenOut(t *testing.T) {
	f := backupForm{connections: []string{"a"}, config: backupConfig{Scope: chosenTables, Directory: "/b", Data: true}}
	f.databases.set([]string{"shop"}, func(string) bool { return true })
	f.targets = []backupTable{{"shop", "shop", "orders"}}
	f.tables.set([]string{"shop.orders"}, func(string) bool { return true })
	f.missing = []backupTable{{"shop", "shop", "old"}}
	w := &workspace{}
	if f.ready(w) {
		t.Error("the backup would fail")
	}
	if f.missing = nil; !f.ready(w) || len(f.request("a").Tables) != 1 {
		t.Error("it cannot start")
	}
}
