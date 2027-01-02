package main

import (
	"encoding/json"
	"fmt"
	"hash/fnv"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// Backups go on after the window is closed once the user turns that on, as in the desktop
// client: a process of this program without a window runs them. The window starts it, and the
// system does at every login. The core decides which process takes a backup; see backups.rs.

// backupWorkerFlag makes this program that process.
const backupWorkerFlag = "backup-worker"

type backgroundBackups struct {
	args     []string // of the process, set as the program starts; none in most tests
	enabled  bool
	changing bool // the switch waits for its answer
}

// backupWorkerArgs are what that process is started with.
func backupWorkerArgs(stateDir, library string) []string {
	args := []string{"-" + backupWorkerFlag, "-state-dir", stateDir}
	if library != "" {
		if path, err := filepath.Abs(library); err == nil {
			args = append(args, "-library", path)
		}
	}
	return args
}

// loginEntry starts the process when the user logs in. Each directory of data has its own.
func loginEntry(args []string) app.Autostart {
	name := fnv.New64a()
	name.Write([]byte(args[2]))
	return app.Autostart{ID: fmt.Sprintf("com.dbx.viva.backups.%x", name.Sum64()), Name: "DBX database backups", Args: args, Restart: true}
}

// Tests replace these, which change what the system starts.
var (
	setLoginItem      = app.SetAutostart
	startBackupWorker = startDetached
)

// startDetached starts this program again in a process that outlives this one. One that finds
// another at work ends at once.
func startDetached(args []string) error {
	program, err := app.ExecutablePath()
	if err != nil {
		return err
	}
	command := exec.Command(program, args...)
	command.SysProcAttr = detachedProcess()
	if err := command.Start(); err != nil {
		return fmt.Errorf("start the backup worker: %w", err)
	}
	go command.Wait() // which frees what the system keeps of a process that ended
	return nil
}

// runBackupWorker is this program without a window, until backups are no longer to go on in
// the background, or the system ends the session.
func runBackupWorker(library, stateDir string) error {
	// A login item that outlives its data must not make it anew.
	if _, err := os.Stat(filepath.Join(stateDir, "dbx.db")); err != nil {
		return fmt.Errorf("the backup worker needs an existing DBX data directory: %w", err)
	}
	own, err := ownDirectory()
	if err != nil {
		own = stateDir
	}
	core, err := openCore(library, sessionOptions{StateDir: stateDir, OwnDir: own, Connections: []json.RawMessage{}, Windowless: true})
	if err != nil {
		return err
	}
	defer core.close()
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	done, ended := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(ended)
		select {
		case <-signals:
			_ = core.call("backups.dismiss", struct{}{}, new(any))
		case <-done:
		}
	}()
	err = core.call("backups.work", struct{}{}, new(any))
	signal.Stop(signals)
	close(done)
	<-ended // the library is about to be closed
	return err
}

// askBackground asks the core whether backups go on in the background, after changing that
// when enable is given.
func (core *coreSession) askBackground(enable *bool) (bool, error) {
	var status struct {
		Enabled bool `json:"enabled"`
	}
	err := core.call("backups.background", map[string]any{"enabled": enable}, &status)
	return status.Enabled, err
}

// register has the system run the worker, or no longer.
func (b *backgroundBackups) register(enabled bool) error {
	if len(b.args) == 0 {
		return nil
	}
	err := setLoginItem(loginEntry(b.args), enabled)
	if err == nil && enabled {
		err = startBackupWorker(b.args)
	}
	return err
}

// resumeBackgroundBackups starts the worker again, should it not run, and records where the
// program is now, which an update may have changed.
func (w *workspace) resumeBackgroundBackups() {
	b := &w.backups.background
	w.background.run(func() func() {
		enabled, err := w.core.askBackground(nil)
		if err == nil && enabled {
			err = b.register(true)
		}
		return func() {
			b.enabled = enabled
			w.report(err)
			if enabled {
				w.readBackups() // what the worker did is among the background tasks
			}
		}
	})
}

func (w *workspace) setBackgroundBackups(enabled bool) {
	b := &w.backups.background
	b.changing = true
	w.background.run(func() func() {
		now, err := w.core.askBackground(&enabled)
		if err == nil {
			if err = b.register(enabled); err != nil && enabled {
				// Nothing would start it: it stays off.
				off := false
				now, _ = w.core.askBackground(&off)
			}
		}
		return func() {
			b.enabled, b.changing = now, false
			w.report(err)
			w.readBackups()
		}
	})
}

// declareBackgroundRow says who runs the backups, and has the switch for going on after the
// window is closed.
func (w *workspace) declareBackgroundRow() {
	b := &w.backups
	ui.Column().FillWidth().Gap(16).Children(func() {
		ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
			ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
				ui.Text(tr("Background backups after closing DBX")).FontSize(14).LineHeight(14).Weight(gfx.WeightMedium).Color(ink)
				switch {
				case b.runsInWindow():
					ui.Wrap(tr("DBX Desktop is running this backup. Keep DBX open until it finishes. Quitting cancels the backup.")).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).FillWidth()
				case b.heartbeat.IsZero():
					ui.Text(tr("Waiting for backup worker")).FontSize(12).LineHeight(16).Color(mutedInk)
				default:
					ui.Text(trf("Last worker heartbeat: %s", shownMoment(b.heartbeat))).FontSize(12).LineHeight(16).Color(mutedInk)
				}
			})
			on := b.background.enabled
			toggle := switchFor(tr("Background backups after closing DBX"), &on, 32, 18)
			if enabled(toggle, !b.background.changing).Changed() {
				w.setBackgroundBackups(on)
			}
		})
		rule()
	})
}

// runsInWindow reports a backup that a window stands in for, which must stay open.
func (b *backups) runsInWindow() bool {
	for _, run := range b.runs {
		if run.active() && run.InWindow {
			return true
		}
	}
	return false
}

// beat is the time of the last sign of life of who takes the backups.
func beat(at *time.Time) time.Time {
	if at == nil {
		return time.Time{}
	}
	return *at
}
