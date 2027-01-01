package main

import (
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// backupTable is a table that is to be backed up.
type backupTable struct {
	Database string `json:"database"`
	Schema   string `json:"schema"`
	Table    string `json:"table"`
}

// backupConfig is BackupConfig of the core: what of a connection goes where.
type backupConfig struct {
	ConnectionID string        `json:"connectionId"`
	Databases    []string      `json:"databases,omitempty"` // all but those of the system when there are none
	Scope        backupScope   `json:"tableFilterMode"`
	Patterns     []string      `json:"tablePatterns,omitempty"`
	Tables       []backupTable `json:"selectedTables,omitempty"`
	Directory    string        `json:"destinationDirectory"`
	Structure    bool          `json:"includeStructure"`
	Data         bool          `json:"includeData"`
	Objects      bool          `json:"includeObjects"`
	DropTable    bool          `json:"dropTableIfExists"`
	Format       backupFormat  `json:"outputCompression"`
	FileName     string        `json:"fileNamePattern,omitempty"` // that of the core when it is empty, which it does not take
}

// backupScope is which tables a backup has.
type backupScope string

const (
	everyTable   backupScope = "all"
	onlyMatches  backupScope = "include"
	butMatches   backupScope = "exclude"
	chosenTables backupScope = "selected"
)

func (s backupScope) matches() bool { return s == onlyMatches || s == butMatches }

type backupFormat string

const (
	sqlBackup     backupFormat = "none"
	gzipBackup    backupFormat = "gzip"
	navicatBackup backupFormat = "nb3"
)

// extension is what the core puts after the name of a file.
func (f backupFormat) extension() string {
	return map[backupFormat]string{gzipBackup: ".sql.gz", navicatBackup: ".nb3"}[f]
}

type backupFile struct {
	Name     string `json:"displayName"`
	Database string `json:"database"`
	Path     string `json:"filePath"`
}

// backupRun is a backup that waits, runs or is over.
type backupRun struct {
	ID             string       `json:"id"`
	ScheduleID     string       `json:"scheduleId"`
	ScheduleName   string       `json:"scheduleName"`
	DisplayName    string       `json:"displayName"`
	ConnectionID   string       `json:"connectionId"`
	ConnectionName string       `json:"connectionName"`
	Directory      string       `json:"destinationDirectory"`
	Trigger        string       `json:"trigger"`
	Source         string       `json:"source"`
	Status         backupStatus `json:"status"`
	Started        time.Time    `json:"startedAt"`
	Files          []backupFile `json:"files"`
	Percent        float64      `json:"progressPercent"`
	Error          string       `json:"error"`
	InWindow       bool         `json:"desktopFallback"` // a window stands in for the worker
}

type backupStatus string

const (
	backupQueued    backupStatus = "queued" // the core calls these running
	backupRunning   backupStatus = "running"
	backupDone      backupStatus = "success"
	backupFailed    backupStatus = "failed"
	backupCancelled backupStatus = "cancelled"
)

func (s backupStatus) label() string {
	return map[backupStatus]string{
		backupQueued: "Queued", backupRunning: "Running", backupDone: "Completed", backupFailed: "Failed", backupCancelled: "Cancelled",
	}[s]
}

// active reports that the backup is not over.
func (r *backupRun) active() bool { return r.Status == backupRunning || r.Status == backupQueued }

// title is the name the user gave the backup, or else that of its schedule.
func (r *backupRun) title() string {
	if r.DisplayName != "" {
		return r.DisplayName
	}
	return r.ScheduleName
}

// from is the name of the connection. The core does not tell it before the run starts.
func (r *backupRun) from(w *workspace) string {
	if c := w.connection(r.ConnectionID); r.ConnectionName == "" && c != nil {
		return c.Name
	}
	return r.ConnectionName
}

// backupMethod is how a backup came about.
type backupMethod string

const (
	byHand     backupMethod = "manual"
	onSchedule backupMethod = "scheduled"
	oneTime    backupMethod = "one-shot"
	imported   backupMethod = "imported"
)

func (m backupMethod) label() string {
	return map[backupMethod]string{byHand: trIn("databaseBackup.manualTrigger", "Manual"), onSchedule: "Scheduled", oneTime: "One-time", imported: "Imported"}[m]
}

func (r *backupRun) method() backupMethod {
	if source := backupMethod(r.Source); source == oneTime || source == imported {
		return source
	}
	return backupMethod(r.Trigger)
}

type backupSnapshot struct {
	Schedules []backupSchedule `json:"schedules"`
	Runs      []backupRun      `json:"runs"`
	Queued    []string         `json:"queuedRunIds"`
	Heartbeat *time.Time       `json:"heartbeat"`
}

// backupOrder runs a command of the core's backup service; see backups.rs.
func (core *coreSession) backupOrder(action string, params map[string]any, result any) error {
	order := map[string]any{"action": action}
	for name, value := range params {
		order[name] = value
	}
	return core.call("backups.command", order, result)
}

// backups is the history of backups and the dialogs about them. The core keeps and runs them.
type backups struct {
	runs      []backupRun // the last one first
	schedules []backupSchedule
	failure   string
	busy      bool // this process runs one, which closing the window would interrupt

	background backgroundBackups
	heartbeat  time.Time // the last sign of life of who takes the backups

	reading, again bool // once more after the reply that is on its way
	timed          bool
	read           time.Time

	tasks      map[string]*backgroundTask // of the runs that are not over
	cancelling map[string]bool
	batches    []*backupBatch // what this window started

	history backupHistory
	form    backupForm
	naming  backupNaming
	gone    []string // the runs that are to be deleted, once the user agrees

	dropped   *backupSchedule // the schedule that is to be deleted, likewise
	switching string          // the schedule that is turned on or off
}

// backupBatch is backups that were started together.
type backupBatch struct {
	waiting                 []string
	done, failed, cancelled int
	last                    backupRun
	failure                 string
}

const (
	backupPause = time.Second     // between two looks at a backup that runs
	backupStale = 2 * time.Second // the age of what the page shows
)

// readBackups takes in what the core has, and again until nothing runs any more.
func (w *workspace) readBackups() {
	b := &w.backups
	if b.reading {
		b.again = true
		return
	}
	b.reading, b.again = true, false
	w.background.run(func() func() {
		var snapshot backupSnapshot
		err := w.core.backupOrder("snapshot", nil, &snapshot)
		return func() {
			b.reading, b.read, b.failure = false, time.Now(), ""
			if err != nil {
				b.failure = err.Error()
			} else {
				b.take(w, snapshot)
			}
			switch {
			case b.again:
				w.readBackups()
			case (len(b.tasks) > 0 || b.background.enabled) && !b.timed:
				// Once more while something runs, and now and then while another
				// process may start something.
				b.timed = true
				pause := backupPause
				if len(b.tasks) == 0 {
					pause = backupStale
				}
				time.AfterFunc(pause, func() {
					w.background.post(func() {
						b.timed = false
						w.readBackups()
					})
				})
			}
		}
	})
}

// take compares the history with what was known of it: a run that is not over is among the
// background tasks.
func (b *backups) take(w *workspace, snapshot backupSnapshot) {
	b.runs, b.schedules, b.heartbeat = snapshot.Runs, snapshot.Schedules, beat(snapshot.Heartbeat)
	slices.SortStableFunc(b.runs, func(x, y backupRun) int { return y.Started.Compare(x.Started) })
	known := map[string]bool{}
	for i := range b.runs {
		run := &b.runs[i]
		if slices.Contains(snapshot.Queued, run.ID) {
			run.Status = backupQueued
		}
		if known[run.ID] = true; run.active() && b.tasks[run.ID] == nil {
			b.list(w, run)
		}
		if task := b.tasks[run.ID]; task != nil {
			b.follow(w, run, task)
		}
	}
	for id, task := range b.tasks { // another client deleted it
		if !known[id] {
			task.state, task.finished = taskCancelled, time.Now()
			delete(b.tasks, id)
		}
	}
	b.history.forget(known)
}

// list adds a run to the background tasks.
func (b *backups) list(w *workspace, run *backupRun) {
	if b.tasks == nil {
		b.tasks = map[string]*backgroundTask{}
	}
	id := run.ID
	task := &backgroundTask{
		icon: lucide.DatabaseBackup, title: trf("Database backup: %s", run.title()), path: run.Directory, state: taskRunning,
		started: run.Started, share: -1, stop: func() { w.cancelBackup(id) }, outlives: true,
	}
	b.tasks[id] = task
	w.tasks.add(task)
}

func (b *backups) follow(w *workspace, run *backupRun, task *backgroundTask) {
	task.object, task.counts, task.share = run.from(w), tr(run.Status.label()), float32(run.Percent/100)
	if run.Status == backupQueued || run.Percent == 0 {
		task.share = -1
	}
	if run.active() {
		return
	}
	delete(b.tasks, run.ID)
	delete(b.cancelling, run.ID)
	task.finished, task.failure, task.counts = time.Now(), run.Error, ""
	task.state = map[backupStatus]taskState{backupDone: taskDone, backupCancelled: taskCancelled}[run.Status]
	if task.state == "" {
		task.state = taskFailed
	}
	if run.Status == backupDone {
		task.counts = trf("%d files", len(run.Files))
		if len(run.Files) > 0 {
			task.path = run.Files[0].Path
		}
	}
	b.finish(w, run)
}

// finish tells the end of what this window started.
func (b *backups) finish(w *workspace, run *backupRun) {
	of := slices.IndexFunc(b.batches, func(batch *backupBatch) bool { return slices.Contains(batch.waiting, run.ID) })
	if of < 0 {
		return
	}
	batch := b.batches[of]
	at := slices.Index(batch.waiting, run.ID)
	batch.waiting = slices.Delete(batch.waiting, at, at+1)
	switch batch.last = *run; run.Status {
	case backupDone:
		batch.done++
	case backupCancelled:
		batch.cancelled++
	default:
		batch.failed++
	}
	if len(batch.waiting) > 0 {
		return
	}
	batch.tell(w)
	b.batches = slices.Delete(b.batches, of, of+1)
	if b.form.batch == batch {
		b.form = backupForm{loads: b.form.loads, tableLoads: b.form.tableLoads}
	}
}

func (batch *backupBatch) tell(w *workspace) {
	all := batch.done + batch.failed + batch.cancelled
	switch run := batch.last; {
	case all > 1:
		w.toaster.Show(trf("Backups finished: %d succeeded, %d failed, %d cancelled", batch.done, batch.failed, batch.cancelled), "", ui.ToastDefault)
	case batch.done == 1 && len(run.Files) > 0:
		w.tasks.say(w, trf("Backup completed with %d files", len(run.Files)), run.Files[0].Path)
	case batch.done == 1:
		w.toaster.Show(trf("Backup completed with %d files", len(run.Files)), "", ui.ToastSuccess)
	case batch.cancelled == 1:
		w.toaster.Show(tr("Backup cancelled"), "", ui.ToastDefault)
	default:
		failure := run.Error
		if failure == "" {
			failure = batch.failure
		}
		w.toaster.Show(trf("Backup failed: %s", failure), "", ui.ToastError)
	}
}

// orderBackups runs a command that changes the history, and then shows it as it is.
func (w *workspace) orderBackups(action string, params map[string]any, done func()) {
	w.background.run(func() func() {
		var reply any
		err := w.core.backupOrder(action, params, &reply)
		return func() {
			w.report(err)
			if err == nil && done != nil {
				done()
			}
			w.readBackups()
		}
	})
}

func (w *workspace) cancelBackup(id string) {
	b := &w.backups
	if b.cancelling[id] {
		return
	}
	if b.cancelling == nil {
		b.cancelling = map[string]bool{}
	}
	b.cancelling[id] = true
	if task := b.tasks[id]; task != nil {
		task.cancelling = true
	}
	w.orderBackups("cancel", map[string]any{"id": id}, func() {
		w.toaster.Show(tr("Cancellation requested. Stopping the current operation."), "", ui.ToastDefault)
	})
}

// backsUp reports whether the core can back a connection up.
func (c *connection) backsUp() bool {
	return slices.Contains([]string{"mysql", "postgres", "opengauss"}, c.DatabaseType)
}

// The names of files and directories have variables in them, which the core fills in.
const (
	runVariable     = "{runId}"
	defaultFileName = "dbx-backup__{schedule}__{timestamp}__{database}__{runId}"
)

func validBackupName(pattern string) bool {
	trimmed := strings.TrimSpace(pattern)
	return trimmed == "" || pattern == trimmed && !strings.ContainsAny(pattern, `\/:*?"<>|`) && !strings.HasSuffix(pattern, ".")
}

// backupPath is an example of the file a backup writes.
func backupPath(directory, pattern, schedule string, format backupFormat, now time.Time) string {
	if strings.TrimSpace(pattern) == "" {
		pattern = defaultFileName
	}
	if !strings.Contains(pattern, "{database}") {
		pattern += "__{database}"
	}
	extension := format.extension()
	if extension == "" {
		extension = ".sql"
	}
	return filepath.Join(directory, fillBackupName(pattern, schedule, now, "20060102-150405")+extension)
}

func fillBackupName(pattern, schedule string, now time.Time, timestamp string) string {
	return strings.NewReplacer(
		"{schedule}", safeFileName(schedule), "{date}", now.Format("20060102"), "{timestamp}", now.Format(timestamp),
		"{database}", "database", runVariable, "preview0",
	).Replace(pattern)
}

// tablePatterns are the rules for the names of tables in what was typed.
func tablePatterns(typed string) []string {
	var patterns []string
	for _, pattern := range strings.FieldsFunc(typed, func(r rune) bool { return r == ',' || r == ';' || r == '\n' }) {
		if pattern = strings.TrimFunc(pattern, unicode.IsSpace); pattern != "" && !slices.Contains(patterns, pattern) {
			patterns = append(patterns, pattern)
		}
	}
	return patterns
}

// shownMoment is a time as the web client shows it, in the zone of this computer.
func shownMoment(at time.Time) string {
	if at.IsZero() {
		return trIn("databaseBackup.never", "Never")
	}
	if language.Code() == "en" {
		return at.Local().Format("Jan 2, 2006, 3:04 PM")
	}
	return at.Local().Format("2006-01-02 15:04")
}
