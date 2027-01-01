package main

import (
	"encoding/json"
	"errors"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/vivaui/viva/app"
)

// loginItems stands in for what the system starts, and gives what was asked of it.
func loginItems(t *testing.T) (registered *[]bool, started *int) {
	login, start := setLoginItem, startBackupWorker
	t.Cleanup(func() { setLoginItem, startBackupWorker = login, start })
	registered, started = &[]bool{}, new(int)
	setLoginItem = func(_ app.Autostart, on bool) error {
		*registered = append(*registered, on)
		return nil
	}
	startBackupWorker = func([]string) error {
		*started++
		return nil
	}
	return registered, started
}

func TestEveryDirectoryHasALoginItemOfItsOwn(t *testing.T) {
	first, second := loginEntry(backupWorkerArgs("/a", "")), loginEntry(backupWorkerArgs("/b", ""))
	if first.ID == second.ID || first.ID != loginEntry(backupWorkerArgs("/a", "")).ID || !first.Restart {
		t.Error(first, second)
	}
	if !slices.Equal(first.Args, []string{"-backup-worker", "-state-dir", "/a"}) {
		t.Error(first.Args)
	}
}

func TestTheWorkerNeedsDataThatIsThere(t *testing.T) {
	state := t.TempDir()
	if err := runBackupWorker("", state); !errors.Is(err, os.ErrNotExist) {
		t.Error(err)
	}
	if files, _ := os.ReadDir(state); len(files) != 0 {
		t.Error("it made some", files)
	}
}

func TestBackupsGoOnInAProcessWithoutAWindow(t *testing.T) {
	library := os.Getenv("DBX_VIVA_LIBRARY")
	if library == "" {
		t.Skip("DBX_VIVA_LIBRARY names no library")
	}
	registered, started := loginItems(t)
	state := t.TempDir()
	core, err := openCore(library, sessionOptions{StateDir: state, OwnDir: state, Connections: []json.RawMessage{}})
	if err != nil {
		t.Fatal(err)
	}
	defer core.close()
	w := &workspace{core: core}
	b := &w.backups.background
	b.args = backupWorkerArgs(state, library)
	settle := func() {
		w.background.pending.Wait()
		w.background.apply()
		w.background.pending.Wait()
		w.background.apply()
	}
	w.setBackgroundBackups(true)
	settle()
	if !b.enabled || b.changing || !slices.Equal(*registered, []bool{true}) || *started != 1 {
		t.Fatal(b.enabled, *registered, *started)
	}
	w.resumeBackgroundBackups() // as at the next start
	settle()
	if *started != 2 {
		t.Error("the worker is not started again", *started)
	}

	worker := make(chan error, 1)
	go func() { worker <- runBackupWorker(library, state) }()
	config := backupConfig{ConnectionID: "gone", Directory: state, Structure: true, Data: true, Scope: everyTable, Format: sqlBackup}
	var run backupRun
	if err := core.backupOrder("run", map[string]any{"request": map[string]any{"config": config, "timeZone": "UTC"}}, &run); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(100 * time.Millisecond) {
		var snapshot backupSnapshot
		if err := core.backupOrder("snapshot", nil, &snapshot); err != nil {
			t.Fatal(err)
		}
		if snapshot.Runs[0].Status == backupFailed && snapshot.Heartbeat != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("nobody took the backup", snapshot.Runs[0].Status, snapshot.Heartbeat)
		}
	}

	w.setBackgroundBackups(false)
	settle()
	if b.enabled || !slices.Equal(*registered, []bool{true, true, false}) {
		t.Error(b.enabled, *registered)
	}
	select {
	case err := <-worker:
		if err != nil {
			t.Error(err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("the worker goes on")
	}

	// A system that will not start it leaves them off.
	setLoginItem = func(app.Autostart, bool) error { return errors.New("no room") }
	w.setBackgroundBackups(true)
	settle()
	if b.enabled {
		t.Error("they are on though nothing would start the worker")
	}
}
