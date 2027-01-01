package main

import (
	"fmt"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// scriptProgress is the core's SqlFileProgress.
type scriptProgress struct {
	Status    string `json:"status"`
	Statement int    `json:"statementIndex"`
	Succeeded int    `json:"successCount"`
	Failed    int    `json:"failureCount"`
	Affected  int    `json:"affectedRows"`
	Summary   string `json:"statementSummary"`
	Error     string `json:"error"`
	Read      int64  `json:"bytesRead"`
	Total     int64  `json:"totalBytes"`
	Phase     string `json:"phase"`
}

// share is how much of the file has been read. It is not all of it before the end, as
// what was read last still has to run.
func (p scriptProgress) share() float32 {
	if p.Total <= 0 {
		return -1
	}
	return min(float32(float64(p.Read)/float64(p.Total)), 0.99)
}

type scriptFailure struct {
	statement     int
	summary, text string
}

// shownFailures is how many statements that failed are kept.
const shownFailures = 500

// scriptRun is an SQL file that runs, or did.
type scriptRun struct {
	task     *backgroundTask
	name     string
	progress scriptProgress
	failures []scriptFailure
	picked   []bool // the failures to copy
	folded   bool   // the failures
	failed   ui.TextSelectionState
}

func (r *scriptRun) hear(progress scriptProgress) {
	if progress.Total == 0 {
		progress.Read, progress.Total = r.progress.Read, r.progress.Total
	}
	if progress.Status == "statementFailed" && len(r.failures) < shownFailures {
		r.failures = append(r.failures, scriptFailure{progress.Statement, progress.Summary, progress.Error})
		r.picked = append(r.picked, false)
	}
	r.progress = progress
	r.task.share, r.task.object = progress.share(), progress.Summary
	r.task.counts = trf("%d succeeded, %d failed", progress.Succeeded, progress.Failed)
}

func (r *scriptRun) finish(w *workspace) {
	r.task.object = ""
	if r.task.state != taskDone {
		return
	}
	message := "SQL file executed successfully"
	if p := r.progress; p.Failed > 0 {
		message = trf("Execution completed: %d succeeded, %d failed", p.Succeeded, p.Failed)
	}
	w.toaster.Show(tr(message), "", ui.ToastDefault)
}

func (r *scriptRun) declare() {
	p, task := r.progress, r.task
	ui.Column().FillWidth().Gap(12).Children(func() {
		ui.Row().FillWidth().Height(16).Gap(6).Items(ui.Center).Children(func() {
			state, tint := "Running", primaryInk
			var icon *gfx.Icon
			switch {
			case task.state == taskDone:
				state, tint, icon = "Done", exportedInk, &lucide.Check
			case task.state == taskFailed:
				state, tint, icon = "Error", danger, &lucide.CircleX
			case task.state == taskCancelled:
				state, tint, icon = "Cancelled", stoppedInk, &lucide.CircleAlert
			case p.Status == "started":
				state = trIn("sqlFile.status.started", "Started")
			}
			if icon == nil {
				turning(14, tint)
			} else {
				ui.Icon(*icon).Size(14, 14).Color(tint)
			}
			ui.Text(tr(state)).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(tint)
			ui.Spacer()
			smallText(taskTime(task.took()))
		})
		r.declareRead()
		ui.Row().FillWidth().Gap(8).Children(func() {
			count := func(name string, value int, tint gfx.Color) {
				ui.Column().Basis(0).Grow(1).Height(46).PadX(8).PadY(6).Radius(6).Border(1, hairline).Children(func() {
					smallText(tr(name))
					ui.Text(grouped(value)).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(tint)
				})
			}
			count("Statement", p.Statement, ink)
			count("Succeeded", p.Succeeded, exportedInk)
			failed := ink
			if p.Failed > 0 {
				failed = danger
			}
			count("Failed", p.Failed, failed)
			count("Affected rows", p.Affected, ink)
		})
		if task.running() && p.Summary != "" {
			ui.Column().FillWidth().Pad(8).Radius(6).Border(1, hairline).Gap(4).Children(func() {
				smallText(tr("Current statement"))
				ui.Text(firstLine(p.Summary)).FontSize(12).LineHeight(16).Mono().Color(ink).Ellipsis()
			})
		}
		if len(r.failures) > 0 {
			r.declareFailures()
		}
		if last := len(r.failures) - 1; task.state == taskFailed && (last < 0 || r.failures[last].text != task.failure) {
			failureLine(task.failure, &r.failed)
		}
	})
	if task.running() {
		ui.Canvas().RequestFrameIn(100 * time.Millisecond)
	}
}

// declareRead shows how much of the file has been read.
func (r *scriptRun) declareRead() {
	p, task := r.progress, r.task
	label, share, fill := "Executing SQL", p.share(), primaryInk
	switch p.Phase {
	case "preparing":
		label = "Preparing SQL file"
	case "reading":
		label = "Reading SQL file"
	}
	if !task.running() {
		label = "File progress"
	}
	switch task.state {
	case taskDone:
		share, fill = 1, doneFill
	case taskFailed:
		fill = danger
	case taskCancelled:
		fill = cancelledFill
	}
	ui.Column().FillWidth().Gap(6).Children(func() {
		ui.Row().FillWidth().Children(func() {
			smallText(tr(label))
			ui.Spacer()
			if share >= 0 {
				smallText(fmt.Sprintf("%d%%", int(share*100)))
			}
		})
		progressBar(share, fill, 6)
		smallText(trf("Read %s / %s", fileSize(p.Read), fileSize(p.Total)))
	})
}

func (r *scriptRun) declareFailures() {
	ui.Column().FillWidth().Gap(6).Children(func() {
		ui.Row().FillWidth().Height(24).Gap(8).Items(ui.Center).Children(func() {
			label, icon := "Hide failure details", lucide.ChevronDown
			if r.folded {
				label, icon = trf("Failure details (%d)", r.progress.Failed), lucide.ChevronRight
			}
			fold := ui.ButtonBase(tr(label)).Height(16).Gap(4).Items(ui.Center).Focus(focusLook())
			fold.Children(func() {
				ui.Icon(icon).Size(14, 14).Color(ink)
				fieldLabel(tr(label))
			})
			if fold.Clicked() {
				r.folded = !r.folded
			}
			ui.Spacer()
			var texts []string
			for i, failure := range r.failures {
				if r.picked[i] {
					texts = append(texts, failure.String())
				}
			}
			all := len(texts) == len(r.failures)
			if smallCheck(&all, "Select all").Gap(4).Changed() {
				for i := range r.picked {
					r.picked[i] = all
				}
			}
			if enabled(workButton("Copy selected", outlineButton, nil).Height(24).PadX(8), len(texts) > 0).Clicked() {
				_ = app.SetClipboardText(strings.Join(texts, "\n\n"))
			}
		})
		if r.folded {
			return
		}
		ui.Scroll().FillWidth().MaxHeight(min(ui.PageBounds().Height*0.3, 280)).Radius(6).Border(1, danger.WithAlpha(0.2)).Background(danger.WithAlpha(0.05)).Lazy().Children(func() {
			for i, failure := range r.failures {
				ui.KeyInt(i)
				r.declareFailure(i, failure)
			}
			if omitted := r.progress.Failed - len(r.failures); omitted > 0 {
				smallText(trf("%d additional failure detail(s) not shown", omitted)).Margin(10)
			}
		})
	})
}

func (f scriptFailure) String() string {
	return fmt.Sprintf("#%d\n%s\n%s", f.statement, f.summary, f.text)
}

func (r *scriptRun) declareFailure(i int, failure scriptFailure) {
	if i > 0 {
		ui.Slot().FillWidth().Height(1).Shrink(0).Background(danger.WithAlpha(0.15))
	}
	ui.Column().FillWidth().Pad(10).Gap(4).Shrink(0).Children(func() {
		ui.Row().FillWidth().Height(20).Items(ui.Center).Children(func() {
			smallCheck(&r.picked[i], fmt.Sprintf("#%d", failure.statement))
			ui.Spacer()
			if (toolButton{icon: &lucide.Copy, label: "Copy failure details", tip: "Copy failure details", color: mutedInk, hover: muted}).clicked() {
				_ = app.SetClipboardText(failure.String())
			}
		})
		ui.Wrap(failure.summary).FontSize(12).LineHeight(16).Mono().Color(ink).FillWidth()
		ui.Wrap(failure.text).FontSize(12).LineHeight(16).Color(danger).FillWidth()
	})
}
