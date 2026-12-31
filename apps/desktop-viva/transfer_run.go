package main

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// transferProgress is the core's TransferProgress.
type transferProgress struct {
	Table       string `json:"table"`
	TableIndex  int    `json:"tableIndex"` // from zero
	TotalTables int    `json:"totalTables"`
	Rows        int    `json:"rowsTransferred"`
	TotalRows   *int   `json:"totalRows"`
	Status      string `json:"status"`
	Error       string `json:"error"`
	Terminal    bool   `json:"terminal"`
}

type logLine struct {
	at   time.Time
	text string
	tint *gfx.Color // of the theme, which can change
}

type tableFailure struct{ table, text string }

// transferRun is a transfer that runs, or did, with the dialog about it
// (DataTransferProgressDialog.vue).
type transferRun struct {
	task     *backgroundTask
	job      transferJob
	open     bool
	folded   bool // the log
	table    string
	whole    int // how many tables have all of their rows
	progress transferProgress
	log      []logLine
	failures []tableFailure
	listed   bool // the failures are shown in the list of tasks
	failed   ui.TextSelectionState
}

func (d *dataTransfer) run(w *workspace, job transferJob) {
	q := &job.Request
	run := &transferRun{job: job, open: !d.closes, progress: transferProgress{TotalTables: len(q.Tables)}}
	run.task = &backgroundTask{icon: lucide.ArrowRightLeft, title: fmt.Sprintf("Data transfer: %s → %s", q.SourceDatabase, q.TargetDatabase)}
	run.task.show = func() { run.open = true }
	run.task.detail = run.declareFailures
	d.runs = append(d.runs, run)
	d.open = false
	runTask(w, run.task, "transfer.run", job, run.hear, func() {
		run.finish()
		if q.CreateTable {
			w.tablesChanged(target{ConnectionID: q.TargetConnection, Database: q.TargetDatabase, Schema: q.TargetSchema})
		}
	})
	if run.open {
		return
	}
	w.toaster.Show("Transfer started in the background. View progress in Background Tasks.", "", ui.ToastDefault)
}

func (r *transferRun) note(tint *gfx.Color, format string, args ...any) {
	r.log = append(r.log, logLine{time.Now(), fmt.Sprintf(format, args...), tint})
}

func (r *transferRun) hear(progress transferProgress) {
	if progress.Terminal {
		// It has no table, and the counts of the last one.
		r.progress.TableIndex, r.progress.TotalTables = progress.TableIndex, progress.TotalTables
		if progress.Rows > 0 {
			r.progress.Rows, r.progress.TotalRows = progress.Rows, progress.TotalRows
		}
		return
	}
	if progress.Table != r.table {
		r.table = progress.Table
		r.note(&ink, "Transferring table %s (%d/%d)", progress.Table, progress.TableIndex+1, progress.TotalTables)
	} else if progress.TotalRows == nil {
		progress.TotalRows = r.progress.TotalRows
	}
	if progress.Status == "tableDone" {
		r.whole++
	}
	if progress.Status == "error" {
		r.failures = append(r.failures, tableFailure{progress.Table, errorMarker.ReplaceAllString(progress.Error, "")})
	}
	r.progress = progress
	if progress.TotalTables > 0 && slices.Contains(r.job.Request.Tables, progress.Table) {
		done := float32(progress.TableIndex)
		switch {
		case progress.Status == "tableDone":
			done++
		case progress.TotalRows != nil && *progress.TotalRows > 0:
			done += min(float32(progress.Rows)/float32(*progress.TotalRows), 1)
		}
		r.task.share = min(done/float32(progress.TotalTables), 0.99)
	}
	r.task.counts = r.counts()
}

func (r *transferRun) counts() string {
	parts := []string{r.tables()}
	if r.table != "" {
		parts = append(parts, r.table, r.rows())
	}
	return strings.Join(parts, " · ") + " ·"
}

// tables is how many tables the transfer has come to.
func (r *transferRun) tables() string {
	at, total := r.progress.TableIndex, r.progress.TotalTables
	if r.table != "" {
		at++
	}
	if r.task.state == taskDone {
		at = total
	}
	return fmt.Sprintf("%d / %d tables", min(at, total), total)
}

func (r *transferRun) rows() string {
	if total := r.progress.TotalRows; total != nil && *total > 0 {
		return fmt.Sprintf("%s / %s rows", grouped(r.progress.Rows), grouped(*total))
	}
	return grouped(r.progress.Rows) + " rows"
}

func (r *transferRun) finish() {
	task, total := r.task, r.progress.TotalTables
	task.counts = r.counts()
	switch task.state {
	case taskDone:
		r.note(&exportedInk, "Transfer finished: %d table(s), %d failed", total, len(r.failures))
	case taskCancelled:
		r.note(&danger, "Transfer cancelled (stopped at table %d/%d)", min(r.progress.TableIndex+1, total), total)
	default:
		r.note(&danger, "Transfer failed: %s", task.failure)
	}
}

func (r *transferRun) declare(w *workspace) {
	if !r.open {
		return
	}
	task := r.task
	frame := dialog{title: task.title, icon: &lucide.ArrowRightLeft, width: 512, compact: true, foot: workFoot, stays: true, focus: dialogPart("transfer run", "cancel")}
	left, again := false, false
	_, closed := frame.declare(func() { r.declareProgress() }, func() {
		ui.Spacer()
		if task.running() {
			left = workButton("Minimize", quietButton, &lucide.Minimize2).Hit(frame.focus, "Minimize").Clicked()
			label := "Cancel"
			if task.cancelling {
				label = "Cancelling..."
			}
			if enabled(workButton(label, outlineButton, &lucide.X), !task.cancelling).Clicked() {
				task.cancel()
			}
			return
		}
		left = workButton("Close", outlineButton, nil).Hit(frame.focus, "Close").Clicked()
		again = workButton("Re-execute", primaryButton, &lucide.RotateCcw).Clicked()
	})
	if again {
		ui.After(func() { w.dataTransfer.repeat(w, r.job) })
	}
	r.open = !left && !closed && !again
	if r.open && task.running() {
		ui.Canvas().RequestFrameIn(100 * time.Millisecond)
	}
}

// repeat asks for the same transfer again. The dialog behind the question is on its
// places, so that the user can change it instead.
func (d *dataTransfer) repeat(w *workspace, job transferJob) {
	q := &job.Request
	w.transferFrom(target{ConnectionID: q.SourceConnection, Database: q.SourceDatabase, Schema: q.SourceSchema}, q.Tables...)
	d.to.at = target{ConnectionID: q.TargetConnection, Database: q.TargetDatabase, Schema: q.TargetSchema}
	q.Ownership, q.RebuildConfirmed = "preserve", false
	w.gate.ask(w, d.to.at, "Data transfer", "", func() { d.look(w, job) })
}

func (r *transferRun) declareProgress() {
	task, p := r.task, r.progress
	ui.Column().FillWidth().PadY(12).Gap(16).Children(func() {
		ui.Row().Height(20).Gap(8).Items(ui.Center).Children(func() {
			icon, tint := task.look()
			state := map[taskState]string{taskDone: "Done", taskFailed: "Error", taskCancelled: "Cancelled", taskRunning: "Running"}[task.state]
			if task.running() {
				turning(16, primaryInk)
			} else {
				ui.Icon(icon).Size(16, 16).Color(tint)
			}
			if task.running() && task.cancelling {
				state = "Cancelling..."
			}
			ui.Text(state).FontSize(14).LineHeight(20).Color(ink)
		})
		ui.Column().FillWidth().Gap(6).Children(func() {
			share, fill := task.share, primaryInk
			if task.state == taskDone {
				share, fill = 1, doneFill
			}
			if share >= 0 || task.running() {
				progressBar(share, fill, 8)
			}
			ui.Row().FillWidth().Gap(12).Children(func() {
				name := r.table
				if name == "" {
					name = r.job.Request.SourceDatabase + " → " + r.job.Request.TargetDatabase
				}
				smallText(name).Ellipsis().Basis(0).Grow(1)
				if p.TotalTables > 0 {
					smallText(r.tables()).Shrink(0)
				}
			})
			if r.table != "" {
				smallText(r.rows())
			}
			smallText("Elapsed: " + taskTime(task.took()))
		})
		if r.job.noSnapshot {
			warningBox(snapshotWarning)
		}
		if task.failure != "" && task.state == taskFailed {
			failureLine(r.whatFailed(), &r.failed)
		}
		if text := r.written(); text != "" {
			ui.Wrap(text).FontSize(12).LineHeight(16).Color(ink).FillWidth()
		}
		r.declareLog()
	})
}

// whatFailed is the failure of the run with that of each table.
func (r *transferRun) whatFailed() string {
	lines := []string{r.task.failure}
	for _, failure := range r.failures {
		lines = append(lines, failure.table+": "+failure.text)
	}
	return strings.Join(lines, "\n")
}

// written is what a transfer that did not come to its end has left on the target. The
// rows it counted are those it sent: the core may have written a table in one transaction,
// and that is gone when it is cancelled.
func (r *transferRun) written() string {
	if r.task.running() || r.task.state == taskDone {
		return ""
	}
	text := fmt.Sprintf("%d of %d %s transferred completely.", r.whole, r.progress.TotalTables, map[bool]string{true: "table was", false: "tables were"}[r.progress.TotalTables == 1])
	if r.task.state == taskCancelled && slices.Contains(r.job.Request.Tables, r.table) && r.progress.Status != "tableDone" {
		text += fmt.Sprintf(" %s may have some of its rows or none.", r.table)
	}
	return text
}

func (r *transferRun) declareLog() {
	if len(r.log) == 0 {
		return
	}
	ui.Column().FillWidth().Gap(6).Children(func() {
		icon := lucide.ChevronDown
		if r.folded {
			icon = lucide.ChevronRight
		}
		fold := ui.ButtonBase("Execution log").FillWidth().Height(16).Gap(6).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
		fold.Children(func() {
			ui.Icon(icon).Size(14, 14).Color(mutedInk)
			fieldLabel("Execution log").Color(mutedInk)
			ui.Spacer()
			fieldLabel(fmt.Sprint(len(r.log))).Color(mutedInk)
		})
		if fold.Clicked() {
			r.folded = !r.folded
		}
		if r.folded {
			return
		}
		ui.Scroll().FillWidth().MaxHeight(176).PadX(12).PadY(8).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Follow(true).Lazy().Children(func() {
			for i, line := range r.log {
				ui.KeyInt(i)
				ui.Row().FillWidth().Gap(8).Children(func() {
					ui.Text(line.at.Format(time.TimeOnly)).FontSize(12).LineHeight(19.5).Mono().Color(mutedInk).Shrink(0)
					ui.Wrap(line.text).FontSize(12).LineHeight(19.5).Mono().Color(*line.tint).Basis(0).Grow(1)
				})
			}
		})
	})
}

// declareFailures shows the tables that failed in the list of tasks.
func (r *transferRun) declareFailures() {
	if len(r.failures) == 0 {
		return
	}
	label, icon := fmt.Sprintf("Failure details (%d)", len(r.failures)), lucide.ChevronRight
	if r.listed {
		label, icon = "Hide failure details", lucide.ChevronDown
	}
	fold := ui.ButtonBase(label).Height(16).Gap(4).Items(ui.Center).Focus(focusLook())
	fold.Children(func() {
		ui.Icon(icon).Size(14, 14).Color(ink)
		fieldLabel(label)
	})
	if fold.Clicked() {
		r.listed = !r.listed
	}
	if !r.listed {
		return
	}
	ui.Scroll().FillWidth().MaxHeight(176).Radius(4).Border(1, danger.WithAlpha(0.2)).Background(danger.WithAlpha(0.05)).Children(func() {
		for i, failure := range r.failures {
			ui.KeyInt(i)
			ui.Column().FillWidth().PadX(10).PadY(8).Gap(4).Children(func() {
				fieldLabel(failure.table)
				ui.Wrap(failure.text).FontSize(12).LineHeight(16).Color(danger).FillWidth()
			})
		}
	})
}
