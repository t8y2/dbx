package main

import (
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestAnExampleOfABackupHasTheNameTheCoreGives(t *testing.T) {
	now := time.Date(2027, 1, 2, 3, 4, 5, 0, time.Local)
	for _, test := range []struct {
		pattern string
		format  backupFormat
		path    string
	}{
		{defaultFileName, sqlBackup, "/b/dbx-backup__Mine__20270102-030405__database__preview0.sql"},
		{"", gzipBackup, "/b/dbx-backup__Mine__20270102-030405__database__preview0.sql.gz"},
		{"{date}-{schedule}", navicatBackup, "/b/20270102-Mine__database.nb3"},
	} {
		if path := backupPath("/b", test.pattern, "Mine", test.format, now); filepath.ToSlash(path) != test.path {
			t.Errorf("%q is %s, not %s", test.pattern, path, test.path)
		}
	}
	for pattern, valid := range map[string]bool{"": true, "{date}": true, "a/b": false, " a": false, "a.": false, `a\b`: false, "a?": false} {
		if validBackupName(pattern) != valid {
			t.Errorf("%q: %v", pattern, !valid)
		}
	}
	if patterns := tablePatterns(" orders, audit_*;orders\npublic.users ,, "); !slices.Equal(patterns, []string{"orders", "audit_*", "public.users"}) {
		t.Error(patterns)
	}
}

func TestABackupIsATaskUntilItIsOver(t *testing.T) {
	w := &workspace{}
	b := &w.backups
	batch := &backupBatch{waiting: []string{"a"}}
	b.batches = []*backupBatch{batch}
	b.form = backupForm{open: true, waits: true, batch: batch}
	run := backupRun{ID: "a", Status: backupRunning, Source: "one-shot", Trigger: "manual", ScheduleName: "Mine", Percent: 40}
	older := backupRun{ID: "b", Status: backupFailed, Started: time.Now().Add(-time.Hour), Trigger: "scheduled", Source: "scheduled"}
	run.Started = time.Now()
	b.take(w, backupSnapshot{Runs: []backupRun{older, run}, Queued: []string{"a"}})
	if b.runs[0].ID != "a" || b.runs[0].Status != backupQueued || len(w.tasks.tasks) != 1 || w.tasks.tasks[0].share >= 0 {
		t.Fatalf("%+v", b.runs)
	}
	if b.runs[0].method() != oneTime || b.runs[1].method() != onSchedule {
		t.Error("the method of a backup")
	}
	w.tasks.stop()
	if task := w.tasks.tasks[0]; task.cancelling {
		t.Error("the end of the window cancels a backup that waits")
	}
	b.take(w, backupSnapshot{Runs: []backupRun{run}})
	if task := w.tasks.tasks[0]; task.share != 0.4 || !task.running() {
		t.Errorf("%+v", task)
	}
	run.Status, run.Files = backupDone, []backupFile{{Path: "/b/shop.sql"}}
	b.take(w, backupSnapshot{Runs: []backupRun{run}})
	if task := w.tasks.tasks[0]; task.state != taskDone || task.path != "/b/shop.sql" || len(b.tasks) != 0 {
		t.Errorf("%+v", task)
	}
	if b.form.open || len(b.batches) != 0 {
		t.Error("the dialog stays after the backup it waits for")
	}
}

func TestBackupsOfSeveralConnectionsNeedNamesOfTheirOwn(t *testing.T) {
	w := &workspace{connections: []connection{{ID: "a", DatabaseType: "mysql"}, {ID: "b", DatabaseType: "opengauss"}, {ID: "c", DatabaseType: "redis"}}}
	w.backUpNow("")
	f := &w.backups.form
	f.config.Directory = "/b"
	if !f.ready(w) || !f.navicat(w) || f.config.FileName != defaultFileName {
		t.Fatalf("%+v", f)
	}
	f.every, f.config.Scope = false, chosenTables
	f.toggle(w, "b")
	if !f.every || f.config.Scope != everyTable || !slices.Equal(f.connections, []string{"a", "b"}) {
		t.Errorf("%+v", f)
	}
	if f.navicat(w) {
		t.Error("openGauss has no such format")
	}
	if f.config.FileName = "{date}"; f.ready(w) {
		t.Error("both would have the same file")
	}
	f.toggle(w, "a")
	if f.toggle(w, "b"); !slices.Equal(f.connections, []string{"b"}) || !f.ready(w) {
		t.Error("the last connection stays", f.connections)
	}
	if f.config.Scope, f.patterns = onlyMatches, " ,"; f.ready(w) {
		t.Error("nothing would match")
	}
}

func TestQuittingAsksWhileABackupRunsHere(t *testing.T) {
	w := &workspace{}
	quit := 0
	allow := func() { quit++ }
	w.backups.busy = true
	w.quit.allow = allow
	w.continueQuitting()
	if quit != 0 || !w.quit.asking {
		t.Fatal("it does not ask")
	}
	w.quit.asking, w.quit.interrupts = false, true
	w.continueQuitting()
	if quit != 1 {
		t.Error("it does not quit")
	}
}

func TestDeletingABackupTellsWhatGoes(t *testing.T) {
	b := &backups{runs: []backupRun{
		{ID: "a", Source: "one-shot", Files: make([]backupFile, 2)}, {ID: "b", Source: "imported", Files: make([]backupFile, 1)},
	}}
	for _, test := range []struct {
		gone []string
		text string
	}{
		{[]string{"a"}, "Delete this backup and its 2 SQL files? This cannot be undone."},
		{[]string{"b"}, "Remove 1 imported backups from the history? The files stay on disk."},
		{[]string{"a", "b"}, "Delete 2 backups and their 2 SQL files? This cannot be undone. Imported backup files are only removed from the history and stay on disk."},
	} {
		if b.gone = test.gone; b.deletion() != test.text {
			t.Error(b.deletion())
		}
	}
}
