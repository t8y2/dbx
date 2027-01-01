package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// importRun is an import that runs, or did.
type importRun struct {
	workspace *workspace
	task      *backgroundTask
	path      string
	create    bool
	progress  importProgress
	failure   ui.TextSelectionState
}

// start begins the import once the user has agreed to what there is to agree to.
func (d *tableImport) start(w *workspace) {
	request := d.importRequest(w)
	request.Prepared = d.file.prepared()
	w.gate.ask(w, d.at, "Table import", "", func() {
		run := &importRun{workspace: w, path: d.file.Path, create: d.create, progress: importProgress{Phase: "preparing", Total: d.file.Total, Exact: d.file.Exact}}
		run.task = &backgroundTask{icon: lucide.FileUp, title: trf("Import: %s", request.Table)}
		d.run, d.step = run, runStep
		at := d.at
		runTask(w, run.task, "import.run", request, run.hear, func() {
			w.tablesChanged(at)
			w.rowsImported(at, request.Table)
			run.finish(w)
		})
	})
}

// rowsImported reads the rows of a table again in the tabs that show them, also after an
// import that failed: some of its rows may be there. Tabs with changes that are not saved
// or not applied keep what they show.
func (w *workspace) rowsImported(at target, table string) {
	for _, tab := range w.queryTabs() {
		page, pane := tab.table, &tab.results
		if page == nil || page.waiting || page.structure != nil || page.object.Name != table || page.object.target != at {
			continue
		}
		result := pane.current()
		if result != nil {
			if _, editing := result.grid.grid.Editing(); editing || pane.pending() > 0 || pane.saving || pane.typing() {
				continue
			}
			result.counted = false // there are more now
		}
		rows := page.firstPage()
		if result != nil {
			rows = result.page
		}
		page.read(page.query, rows, true, nil)
	}
}

func (r *importRun) hear(progress importProgress) {
	r.progress = progress
	r.task.share = progress.share()
	r.task.counts = r.rows()
	r.task.object = trf("Current file %s", filepath.Base(r.path))
}

func (r *importRun) finish(w *workspace) {
	r.task.object, r.task.counts = "", r.rows()
	if r.progress.Failed > 0 {
		r.task.counts += trf(" · %d failed", r.progress.Failed)
	}
	if r.task.state != taskDone {
		return
	}
	message := trf("Imported %d rows", r.progress.Rows)
	if r.progress.Failed > 0 {
		message += trf(", %d failed", r.progress.Failed)
	}
	w.toaster.Show(message, "", ui.ToastDefault)
}

func (r *importRun) rows() string {
	if p := r.progress; p.Exact && p.Total > 0 {
		return fmt.Sprintf("%d / %d", p.Rows, p.Total)
	}
	return trf("%d rows imported", r.progress.Rows)
}

// state is how the import is going in words.
func (r *importRun) state() string {
	switch r.task.state {
	case taskDone:
		return "Import complete"
	case taskFailed:
		return "Import failed"
	case taskCancelled:
		return "Import cancelled"
	}
	return map[string]string{
		"preparing": "Preparing import", "detectingEncoding": "Detecting text encoding", "reading": "Reading source file",
		"finalizing": "Finalizing import",
	}[r.progress.Phase]
}

func (r *importRun) declare() {
	task, share := r.task, r.progress.share()
	if task.state == taskDone {
		share = 1
	}
	ui.Column().FillWidth().PadX(16).PadY(20).Radius(6).Border(1, hairline).Children(func() {
		ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
			switch {
			case task.state == taskDone:
				ui.Icon(lucide.CircleCheck).Size(20, 20).Color(emeraldInk)
			case task.state == taskFailed:
				ui.Icon(lucide.TriangleAlert).Size(20, 20).Color(danger)
			case task.cancelling:
				ui.Slot().Size(20, 20).Shrink(0).Children(func() {
					ui.Slot().Absolute().Left(2).Top(2).Size(16, 16).Radius(2).Background(danger)
				})
			default:
				turning(20, primaryInk)
			}
			ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
				state := r.state()
				if state == "" {
					state = "Writing data"
				}
				ui.Text(tr(state)).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
				ui.Row().Children(func() {
					smallText(trf("%s · %d%% · Elapsed %s", r.rows(), int(share*100+0.5), taskTime(task.took())))
					if r.progress.Failed > 0 {
						smallText(" · ")
						smallText(trf("%d failed", r.progress.Failed)).Color(warnInk)
					}
				})
			})
		})
		ui.Slot().Height(16)
		progressBar(share, primaryInk, 8)
		ui.Row().FillWidth().MarginTop(12).Gap(6).Items(ui.Center).Children(func() {
			ui.Icon(lucide.FileText).Size(14, 14).Shrink(0).Color(mutedInk)
			smallText(tr("Current file")).Shrink(0)
			smallText(r.path).Mono().Ellipsis()
		})
	})
	if task.running() {
		warningLine(tr("Rows may appear as they are written. Concurrent access to the target table may wait or fail because of database locks, transaction isolation, or constraints."))
		ui.Canvas().RequestFrameIn(100 * time.Millisecond)
		return
	}
	if task.failure != "" {
		failureLine(task.failure, &r.failure)
	}
	r.declareFailures()
}

func (f importFailure) String() string {
	line := trf("Data row %d: %s", f.Row, f.Error)
	if f.Table != "" {
		line = trf("Table %s · ", f.Table) + line
	}
	return line
}

func (r *importRun) declareFailures() {
	failures := r.progress.Failures
	if len(failures) == 0 {
		return
	}
	lines := make([]string, len(failures))
	for i, failure := range failures {
		lines[i] = failure.String()
	}
	ui.Column().FillWidth().Radius(6).Border(1, cancelledFill.WithAlpha(0.4)).Children(func() {
		ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Items(ui.Center).Children(func() {
			ui.Icon(lucide.TriangleAlert).Size(14, 14).Color(warnInk)
			fieldLabel(tr("Failed rows")).Basis(0).Grow(1)
			if workButton("Copy failed rows", outlineButton, nil).Clicked() {
				_ = app.SetClipboardText(strings.Join(lines, "\n"))
			}
			if workButton("Export JSON", outlineButton, nil).Clicked() {
				ui.After(r.exportFailures)
			}
		})
		ui.Scroll().FillWidth().MaxHeight(160).PadX(12).PadBottom(8).Gap(4).Lazy().Children(func() {
			for i, line := range lines {
				ui.KeyInt(i)
				ui.Wrap(line).FontSize(12).LineHeight(16).Color(ink).FillWidth()
			}
		})
		if r.progress.Truncated {
			noteText(trf("Showing the first %d failed rows.", len(failures))).PadX(12).PadBottom(8)
		}
	})
}

// report is what is known of an import that is over. The core lists only the first of many
// failures, which it says.
func (r *importRun) report() ([]byte, error) {
	status := "done"
	switch r.task.state {
	case taskFailed:
		status = "error"
	case taskCancelled:
		status = "cancelled"
	}
	return json.MarshalIndent(struct {
		Status    string          `json:"status"`
		Imported  int             `json:"rowsImported"`
		Failed    int             `json:"rowsFailed"`
		Truncated bool            `json:"failuresTruncated"`
		Failures  []importFailure `json:"failures"`
	}{status, r.progress.Rows, r.progress.Failed, r.progress.Truncated, r.progress.Failures}, "", "  ")
}

func (r *importRun) exportFailures() {
	w := r.workspace
	path, err := app.SaveFile(app.SaveFileOptions{
		SuggestedName: "import-failures-" + time.Now().Format("20060102-150405") + ".json", DefaultExtension: "json", Filters: []app.FileFilter{{Name: "JSON", Pattern: "*.json"}},
	})
	if errors.Is(err, app.ErrCanceled) {
		return
	}
	data := []byte(nil)
	if err == nil {
		data, err = r.report()
	}
	w.background.run(func() func() {
		if err == nil {
			err = os.WriteFile(path, data, 0o600)
		}
		return func() {
			if err != nil {
				w.toaster.Show(trf("Export failed: %s", err.Error()), "", ui.ToastError)
				return
			}
			w.toaster.Show(tr("Exported"), filepath.Base(path), ui.ToastSuccess)
		}
	})
}
