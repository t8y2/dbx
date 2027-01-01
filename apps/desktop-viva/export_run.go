package main

import (
	"cmp"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// dumpRun is an export of databases that runs, or did.
type dumpRun struct {
	task     *backgroundTask
	name     string
	files    []string
	whole    bool
	progress dumpProgress

	rows, failed int // of the files before this one
	firstFailure string
}

func (d *databaseExport) export(w *workspace) {
	requests, path := d.requests(w)
	if len(requests) == 0 {
		return
	}
	name := d.place.Database
	if d.whole {
		name = trf("All databases (%d)", len(requests))
	}
	run := &dumpRun{name: name, whole: d.whole, progress: dumpProgress{Preparing: true}}
	run.task = &backgroundTask{icon: lucide.DatabaseBackup, title: trf("Database export: %s", name), path: path}
	for _, request := range requests {
		run.files = append(run.files, request.Path)
	}
	d.run = run
	runTask(w, run.task, "export.databases", requests, run.hear, func() { run.finish(w) })
}

func (r *dumpRun) hear(progress dumpProgress) {
	if progress.Total == 0 && !progress.Preparing {
		return // the end of one that was cancelled, which does not tell how far it was
	}
	if progress.File > r.progress.File {
		r.rows += r.progress.Rows
		r.failed += r.progress.ErrorCount
	}
	if r.firstFailure == "" {
		r.firstFailure = progress.ErrorSummary
	}
	r.progress = progress
	r.task.share, r.task.object = r.share(), r.status()
	switch {
	case r.whole:
		r.task.counts = trf("%d / %d objects", progress.File, len(r.files))
	case progress.Total > 0:
		r.task.counts = trf("%s / %s objects", grouped(progress.Index), grouped(progress.Total))
	default:
		r.task.counts = trf("%s rows exported", grouped(progress.Rows))
	}
}

func (r *dumpRun) preparing() bool { return r.progress.Preparing || r.progress.Total == 0 }

// share is how much is done, or a negative number while that is not known.
func (r *dumpRun) share() float32 {
	if r.preparing() && !r.whole {
		return -1
	}
	var share float32
	if !r.preparing() {
		share = float32(r.progress.Index) / float32(r.progress.Total)
	}
	return (float32(r.progress.File) + share) / float32(len(r.files))
}

func (r *dumpRun) status() string {
	p := r.progress
	switch {
	case r.preparing() && p.Object != "":
		return trf("Preparing: %s", p.Object)
	case r.preparing():
		return tr("Preparing export (reading tables and metadata)...")
	}
	return trf("Current: %s (%d/%d)", cmp.Or(p.Object, r.name), p.Index, p.Total)
}

func (r *dumpRun) finish(w *workspace) {
	r.failed += r.progress.ErrorCount
	r.rows += r.progress.Rows
	switch {
	case r.task.state != taskDone:
		// The dialog and the list tell it.
	case r.whole && r.failed > 0:
		w.tasks.say(w, trf("%d databases exported, but %d object(s) failed: %s… See the -- ERROR comments inside the exported files.", len(r.files), r.failed, r.firstFailure), r.files[0])
	case r.whole:
		w.tasks.say(w, trf("%d databases exported successfully", len(r.files)), r.files[0])
	case r.failed > 0:
		w.tasks.say(w, trf("Export finished with %d failed object(s): %s… See the -- ERROR comments inside the exported file for details.", r.failed, r.firstFailure), r.files[0])
	default:
		w.tasks.say(w, "Database exported successfully", r.files[0])
	}
	if r.whole && r.task.state == taskDone {
		r.task.counts = trf("%d / %d objects", len(r.files), len(r.files))
	}
	r.task.detail = r.declareRemains
}

// remains tells what an export that stopped early has left behind.
func (r *dumpRun) remains() string {
	if !r.whole {
		return "No file was written."
	}
	return trf("%d of %d files were written.", r.progress.File, len(r.files))
}

func (r *dumpRun) declareRemains() {
	if r.task.state != taskDone {
		smallText(tr(r.remains()))
	}
}

// declareProgress is the dialog's page once the export has started.
func (r *dumpRun) declareProgress() {
	task := r.task
	ui.Column().FillWidth().PadSides(20, 4, 20, 0).Gap(12).Children(func() {
		if r.whole {
			smallText(trf("Database %d/%d", min(r.progress.File+1, len(r.files)), len(r.files)))
		}
		ui.Column().FillWidth().Gap(8).Children(func() {
			if !r.whole || task.state != taskDone {
				ui.Row().Height(16).Gap(8).Items(ui.Center).Children(func() {
					if task.running() {
						turning(14, primaryInk)
					}
					status := r.status()
					if task.cancelling && task.running() {
						status = tr("Cancelling...")
					}
					smallText(tr(status)).Ellipsis()
				})
			}
			share, fill := r.share(), primaryInk
			switch task.state {
			case taskDone:
				share, fill = 1, doneFill
			case taskFailed:
				share, fill = max(share, 0), danger
			case taskCancelled:
				share, fill = max(share, 0), cancelledFill
			}
			progressBar(share, fill, 8)
			rows := r.progress.Rows
			if task.running() {
				rows += r.rows
			} else {
				rows = r.rows
			}
			if r.whole {
				smallText(trf("Total rows exported: %s", grouped(rows)))
			} else if !r.preparing() {
				smallText(trf("%d/%d objects processed, %s rows exported", r.progress.Index, r.progress.Total, grouped(rows)))
			}
			smallText(trf("Elapsed: %s", taskTime(task.took())))
		})
		result := func(text string, color gfx.Color) {
			ui.Wrap(text).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(color).FillWidth()
		}
		switch task.state {
		case taskDone:
			result(tr("Database exported successfully"), exportedInk)
			if r.firstFailure != "" {
				ui.Wrap(r.firstFailure).FontSize(12).LineHeight(16).Color(warnInk).FillWidth()
			}
		case taskFailed:
			result(trf("Export failed: %s", task.failure), danger)
			smallText(tr(r.remains()))
		case taskCancelled:
			result(trIn("databaseExport.exportCancelled", "Export cancelled"), stoppedInk)
			smallText(tr(r.remains()))
		}
	})
	if task.running() {
		ui.Canvas().RequestFrameIn(taskTick)
	}
}

// The colors of what a task came to: green-600, amber-600 or amber-400, and yellow-600.
var exportedInk, warnInk, stoppedInk gfx.Color

var _ = themed(func(pick shades) {
	exportedInk, stoppedInk = gfx.RGB(0, 166, 62), gfx.RGB(208, 135, 0)
	warnInk = pick(gfx.RGB(225, 113, 0), gfx.RGB(255, 185, 0))
})
