package main

import (
	"maps"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// backupHistory is what of the history shows, and what of it is ticked.
type backupHistory struct {
	connection string // its ID, or all of them
	method     backupMethod
	status     backupStatus
	ticked     map[string]bool
	opened     map[string]bool // with their files below them
	failures   map[string]*ui.TextSelectionState
}

// forget drops what is known of runs that are no longer there.
func (h *backupHistory) forget(known map[string]bool) {
	gone := func(id string, _ bool) bool { return !known[id] }
	maps.DeleteFunc(h.ticked, gone)
	maps.DeleteFunc(h.opened, gone)
}

func (h *backupHistory) narrowed() bool {
	return h.connection != "" || h.method != "" || h.status != ""
}

func (h *backupHistory) shows(run *backupRun) bool {
	return (h.connection == "" || h.connection == run.ConnectionID) && (h.method == "" || h.method == run.method()) &&
		(h.status == "" || h.status == run.Status)
}

// openBackups shows the page of the settings.
func (w *workspace) openBackups() {
	w.settings.section = backupSettings
	w.openSettings()
}

// declareBackupSettings is the page (ScheduledDatabaseBackupSettings.vue).
func (w *workspace) declareBackupSettings() {
	b := &w.backups
	switch age := time.Since(b.read); {
	case b.reading || len(b.tasks) > 0:
	case age >= backupStale:
		w.readBackups()
	default:
		ui.Canvas().RequestFrameIn(backupStale - age) // another client may add to it
	}
	ui.Column().FillWidth().Gap(24).Children(func() {
		usable := slices.ContainsFunc(w.connections, func(c connection) bool { return c.backsUp() })
		w.declareBackupHead(usable)
		if b.failure != "" {
			ui.Wrap(b.failure).FontSize(14).LineHeight(20).Color(danger).FillWidth()
		}
		b.declareSchedules(w, usable)
		b.declareHistory(w)
	})
}

// backupHeading is the title of a part of the page.
func backupHeading(title string) {
	ui.Text(tr(title)).FontSize(16).LineHeight(24).Weight(gfx.WeightSemibold).Color(ink)
}

func (w *workspace) declareBackupHead(usable bool) {
	ui.Column().FillWidth().Gap(8).Children(func() {
		ui.Flow().FillWidth().Gap(12).Justify(ui.Between).Children(func() {
			backupHeading("Backup schedules")
			ui.Flow().Gap(8).Children(func() {
				if workButton("Restore from file", outlineButton, &lucide.RotateCcw).Tooltip(tr("Restore a .sql, .sql.gz or .nb3 backup file from anywhere")).Clicked() {
					ui.After(w.restoreBackupFile)
				}
				if workButton("Import backup", outlineButton, &lucide.FileInput).Tooltip(tr("Add backup files created outside DBX, such as Navicat .nb3 archives, to the backup history")).Clicked() {
					ui.After(w.importBackups)
				}
				w.declareBackupStarts(usable)
			})
		})
		ui.Wrap(tr("Schedules run only while DBX is open. A run that was missed starts the next time DBX opens.")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
		if !usable {
			smallText(tr("Create a MySQL or PostgreSQL connection before adding a backup schedule."))
		}
	})
}

func (b *backups) declareHistory(w *workspace) {
	h := &b.history
	var shown []*backupRun
	for i := range b.runs {
		if h.shows(&b.runs[i]) {
			shown = append(shown, &b.runs[i])
		}
	}
	ui.Column().FillWidth().Gap(12).Children(func() {
		ui.Flow().FillWidth().Gap(12).Justify(ui.Between).Children(func() {
			backupHeading("Backup history")
			b.declareFilters(w)
		})
		b.declareTicks(shown)
		frame := ui.Column().FillWidth().Radius(6).Border(1, hairline.WithAlpha(hairline.Alpha*0.7)).Clip()
		frame.Children(func() {
			if len(shown) == 0 {
				nothing := "No backups yet"
				if h.narrowed() {
					nothing = "No matching backup records"
				}
				ui.Text(tr(nothing)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth().TextCenter().PadY(32)
			}
			for i, run := range shown {
				ui.Key(run.ID)
				if i > 0 {
					rule()
				}
				b.declareRun(w, run)
			}
		})
	})
}

func (b *backups) declareFilters(w *workspace) {
	h := &b.history
	names := map[string]string{"": tr("All connections")}
	for _, run := range b.runs {
		if run.ConnectionID != "" && names[run.ConnectionID] == "" {
			names[run.ConnectionID] = run.from(w)
		}
	}
	ids := slices.SortedFunc(maps.Keys(names), func(x, y string) int {
		if x == "" || y == "" {
			return strings.Compare(x, y)
		}
		return strings.Compare(strings.ToLower(names[x]), strings.ToLower(names[y]))
	})
	if names[h.connection] == "" {
		h.connection = ""
	}
	ui.Flow().Gap(8).Children(func() {
		ui.Column().Width(208).Children(func() {
			choice("Connection", "", &h.connection, ids, func(id string) string { return names[id] })
		})
		ui.Column().Width(144).Children(func() {
			choice("Backup method", "", &h.method, []backupMethod{"", byHand, onSchedule, oneTime, imported}, func(method backupMethod) string {
				if method == "" {
					return tr("All methods")
				}
				return tr(method.label())
			})
		})
		ui.Column().Width(128).Children(func() {
			choice("Backup status", "", &h.status, []backupStatus{"", backupQueued, backupRunning, backupDone, backupFailed, backupCancelled}, func(status backupStatus) string {
				if status == "" {
					return tr("All statuses")
				}
				return tr(status.label())
			})
		})
	})
}

// tickedRuns are the ticked runs that can be deleted.
func (b *backups) tickedRuns() []string {
	var ids []string
	for _, run := range b.runs {
		if b.history.ticked[run.ID] && !run.active() {
			ids = append(ids, run.ID)
		}
	}
	return ids
}

func (b *backups) declareTicks(shown []*backupRun) {
	h := &b.history
	usable := slices.DeleteFunc(slices.Clone(shown), (*backupRun).active)
	if len(usable) == 0 {
		return
	}
	all := !slices.ContainsFunc(usable, func(run *backupRun) bool { return !h.ticked[run.ID] })
	ui.Row().FillWidth().MinHeight(44).PadX(12).PadY(8).Gap(12).Items(ui.Center).Radius(6).Border(1, hairline.WithAlpha(hairline.Alpha*0.7)).
		Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		if backupCheck(&all, "Select all filtered").Changed() {
			for _, run := range usable {
				h.tick(run.ID, all)
			}
		}
		ticked := b.tickedRuns()
		if len(ticked) == 0 {
			return
		}
		ui.Text(trf("%d selected", len(ticked))).FontSize(14).Color(mutedInk)
		if workButton("Delete selected", dangerButton, &lucide.Trash2).Clicked() {
			b.gone = ticked
		}
	})
}

func (h *backupHistory) tick(id string, on bool) {
	if h.ticked == nil {
		h.ticked = map[string]bool{}
	}
	h.ticked[id] = on
}

// backupIcon is a button of a row.
func backupIcon(label string, icon gfx.Icon, size float32, usable bool) ui.Box {
	button := ui.ButtonBase(tr(label)).Size(size, size).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(label))
	return enabled(button, usable).Children(func() { ui.Icon(icon).Size(size/2, size/2).Color(ink) })
}

func (b *backups) declareRun(w *workspace, run *backupRun) {
	h, active := &b.history, run.active()
	ui.Row().FillWidth().PadX(12).PadY(12).Gap(8).Items(ui.Center).Children(func() {
		on := h.ticked[run.ID]
		tick := ui.ToggleBase(&on, trf("Select %s", run.title())).Size(16, 16).Shrink(0).Center().Focus(focusLook())
		if enabled(tick, !active).Children(func() { tickBox(on) }).Changed() {
			h.tick(run.ID, on)
		}
		mark := lucide.ChevronRight
		if h.opened[run.ID] {
			mark = lucide.ChevronDown
		}
		if backupIcon("Show backup files", mark, 28, len(run.Files) > 0).Clicked() {
			if h.opened == nil {
				h.opened = map[string]bool{}
			}
			h.opened[run.ID] = !h.opened[run.ID]
		}
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() { b.declareFacts(w, run) })
		switch {
		case active && run.method() == oneTime && !b.cancelling[run.ID]:
			if backupIcon("Cancel backup", lucide.Square, 32, true).Clicked() {
				w.cancelBackup(run.ID)
			}
		case active:
			ui.Row().Size(32, 32).Shrink(0).Center().Children(func() { ui.Spinner().Size(16, 16) })
		}
		if backupIcon("Rename backup", lucide.Pencil, 32, !active).Clicked() {
			b.naming = backupNaming{open: true, id: run.ID, name: run.title()}
		}
		if len(run.Files) > 0 && backupIcon("Show in file manager", lucide.FolderOpen, 32, true).Clicked() {
			w.reveal(run.Files[0].Path)
		}
		if backupIcon("Delete backup", lucide.Trash2, 32, !active).Clicked() {
			b.gone = []string{run.ID}
		}
	})
	if h.opened[run.ID] && len(run.Files) > 0 {
		rule()
		w.declareBackupFiles(run)
	}
}

func (b *backups) declareStatus(run *backupRun) {
	label, fill, color := run.Status.label(), gfx.Color{}, ink
	switch {
	case b.cancelling[run.ID]:
		label = "Cancelling…"
	case run.Status == backupDone:
		fill, color = primaryInk, onPrimary
	case run.Status == backupFailed:
		fill, color = danger.WithAlpha(0.1), danger
	case run.Status == backupRunning:
		fill = muted
	}
	backupChip(tr(label), fill, color)
}

// backupChip is a word beside the name of something, in a frame when it has no fill.
func backupChip(text string, fill, color gfx.Color) {
	chip := ui.Row().Height(20).MaxWidth(200).Shrink(0).PadX(8).Radius(10).Background(fill).Items(ui.Center)
	if fill == (gfx.Color{}) {
		chip.Border(1, hairline)
	}
	chip.Children(func() { ui.Text(text).FontSize(12).Color(color).Ellipsis() })
}

func (b *backups) declareFacts(w *workspace, run *backupRun) {
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		ui.Text(run.title()).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis().MinWidth(0)
		b.declareStatus(run)
		backupChip(tr(run.method().label()), gfx.Color{}, ink)
	})
	ui.Flow().FillWidth().Gap(16).Children(func() {
		from := run.from(w)
		if run.method() == imported {
			from = tr("External file")
		}
		if from != "" {
			smallText(from)
		}
		smallText(shownMoment(run.Started))
		smallText(trf("%d files", len(run.Files)))
	})
	if run.Error != "" {
		h := &b.history
		if h.failures == nil {
			h.failures = map[string]*ui.TextSelectionState{}
		}
		if h.failures[run.ID] == nil {
			h.failures[run.ID] = &ui.TextSelectionState{}
		}
		ui.TextSelectionArea(h.failures[run.ID]).FillWidth().Children(func() {
			ui.Wrap(run.Error).FontSize(12).LineHeight(16).Color(danger).FillWidth()
		})
	}
	if run.Status == backupRunning {
		ui.Row().FillWidth().MarginTop(4).Gap(8).Items(ui.Center).Children(func() {
			ui.Row().Basis(0).Grow(1).Children(func() { progressBar(float32(run.Percent/100), primaryInk, 6) })
			ui.Text(trf("%d%%", int(run.Percent+0.5))).FontSize(12).Width(36).TextEnd().Color(mutedInk)
		})
	}
}

func (w *workspace) declareBackupFiles(run *backupRun) {
	ui.Column().FillWidth().PadX(16).PadY(8).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		for i, file := range run.Files {
			ui.KeyInt(i)
			if i > 0 {
				ui.Slot().FillWidth().Height(1).Background(hairline.WithAlpha(hairline.Alpha * 0.5))
			}
			ui.Row().FillWidth().PadY(8).Gap(8).Items(ui.Center).Children(func() {
				ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
					ui.Text(file.Name).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
					ui.Text(file.Path).FontSize(12).LineHeight(16).Color(mutedInk).Ellipsis().EllipsisTooltip(true)
				})
				if backupIcon("Show in file manager", lucide.FolderOpen, 28, true).Clicked() {
					w.reveal(file.Path)
				}
				if enabled(workButton(trIn("databaseBackup.restore", "Restore"), outlineButton, &lucide.RotateCcw), run.Status == backupDone).Clicked() {
					at := target{ConnectionID: run.ConnectionID, Database: file.Database}
					ui.After(func() { w.restoreBackup(run.ID, i, at) })
				}
			})
		}
	})
}

// restoreBackup opens the dialog for SQL files on a file of the history, when the core finds
// it where it was.
func (w *workspace) restoreBackup(run string, file int, at target) {
	w.background.run(func() func() {
		var path string
		err := w.core.backupOrder("file", map[string]any{"id": run, "index": file}, &path)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			if w.connection(at.ConnectionID) == nil {
				at = target{}
			}
			w.runSQLFile(at, path)
		}
	})
}

var backupFiles = []app.FileFilter{{Name: "Database backup", Pattern: "*.sql;*.gz;*.nb3"}}

// restoreBackupFile restores a file from anywhere, which does not get into the history.
func (w *workspace) restoreBackupFile() {
	paths, err := app.OpenFiles(app.OpenFileOptions{Title: tr("Restore from file"), Filters: backupFiles})
	if err != nil {
		w.reportPicker(err)
	} else if len(paths) > 0 {
		w.runSQLFile(target{}, paths[0])
	}
}

func (w *workspace) importBackups() {
	paths, err := app.OpenFiles(app.OpenFileOptions{Title: tr("Import backup"), Filters: backupFiles, AllowMultiple: true})
	if err != nil {
		w.reportPicker(err)
		return
	}
	if len(paths) == 0 {
		return
	}
	w.orderBackups("import", map[string]any{"files": paths}, func() {
		w.toaster.Show(trf("Added %d backups to history", len(paths)), "", ui.ToastSuccess)
	})
}

// backupNaming is the dialog that gives a backup another name.
type backupNaming struct {
	open     bool
	id, name string
}

func (w *workspace) declareBackupNaming() {
	n := &w.backups.naming
	if !n.open {
		return
	}
	cancel, save := false, false
	dismissed, closed := dialog{title: tr("Rename backup"), width: 448, fills: true}.declare(func() {
		titled(tr("Backup name"), func() {
			save = ui.TextField(&n.name, tr("Backup name"), "").FillWidth().Height(32).AutoFocus().Submitted()
		}).FillWidth()
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		save = enabled(textButton("Save", primaryButton, nil), strings.TrimSpace(n.name) != "").Clicked() || save
	})
	switch {
	case save && strings.TrimSpace(n.name) != "":
		n.open = false
		w.orderBackups("rename", map[string]any{"id": n.id, "name": strings.TrimSpace(n.name)}, func() {
			w.toaster.Show(tr("Backup renamed"), "", ui.ToastSuccess)
		})
	case cancel || dismissed || closed:
		n.open = false
	}
}

// deletion tells what goes with the runs that are to be deleted. Files of other programs stay.
func (b *backups) deletion() string {
	own, foreign, files := 0, 0, 0
	for _, run := range b.runs {
		switch {
		case !slices.Contains(b.gone, run.ID):
		case run.method() == imported:
			foreign++
		default:
			own++
			files += len(run.Files)
		}
	}
	message := trf("Delete %d backups and their %d SQL files? This cannot be undone.", own+foreign, files)
	switch {
	case own == 0:
		return trf("Remove %d imported backups from the history? The files stay on disk.", foreign)
	case own+foreign == 1:
		message = trf("Delete this backup and its %d SQL files? This cannot be undone.", files)
	}
	if foreign > 0 {
		message += " " + tr("Imported backup files are only removed from the history and stay on disk.")
	}
	return message
}

func (w *workspace) declareBackupDeletion() {
	b := &w.backups
	if len(b.gone) == 0 {
		return
	}
	cancelID := dialogPart("delete backup", "cancel")
	cancel, agreed := false, false
	dismissed, closed := dialog{name: "delete backup", title: tr("Delete backup"), width: 448, focus: cancelID}.declare(func() {
		ui.Wrap(b.deletion()).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		agreed = textButton("Delete", dangerButton, nil).Clicked()
	})
	switch {
	case agreed:
		gone := b.gone
		b.gone = nil
		w.orderBackups("deleteRuns", map[string]any{"ids": gone}, func() {
			message := tr("Backup deleted")
			if len(gone) > 1 {
				message = trf("Deleted %d backups", len(gone))
			}
			w.toaster.Show(message, "", ui.ToastSuccess)
		})
	case cancel || dismissed || closed:
		b.gone = nil
	}
}

// declareBackupQuestion asks before the end of the window interrupts a backup.
func (w *workspace) declareBackupQuestion() {
	if !w.quit.asking {
		return
	}
	if !w.backups.busy { // it was faster than the answer
		w.quit = quitting{}
		return
	}
	stayID := dialogPart("backup question", "stay")
	stay, leave := false, false
	dismissed, closed := dialog{name: "backup question", title: tr("Database Backups"), icon: &lucide.TriangleAlert, width: 448, focus: stayID}.declare(func() {
		ui.Wrap(tr("DBX Desktop is running this backup. Keep DBX open until it finishes. Quitting cancels the backup.")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		stay = textButton("Cancel", outlineButton, nil).Hit(stayID, tr("Cancel")).Clicked()
		leave = textButton("Quit and interrupt", dangerButton, nil).Clicked()
	})
	switch {
	case leave:
		w.quit.asking, w.quit.interrupts = false, true
		ui.After(w.continueQuitting)
	case stay || dismissed || closed:
		w.quit = quitting{}
	}
}

// lastBackupDirectory is where a new backup goes unless the user chooses another place.
func (w *workspace) lastBackupDirectory() string {
	if directory := w.panes.layout.BackupDirectory; filepath.IsAbs(directory) {
		return directory
	}
	return ""
}
