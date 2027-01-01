package main

import (
	"crypto/rand"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// backupSchedule is BackupSchedule of the core: what to back up again and again.
type backupSchedule struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Enabled bool   `json:"enabled"`
	backupConfig
	Frequency    backupFrequency `json:"frequency"`
	Interval     int             `json:"intervalHours"`
	TimeOfDay    string          `json:"timeOfDay"`
	Weekday      int             `json:"weekday"` // from Sunday on
	Retention    int             `json:"retentionCount"`
	RunDirectory string          `json:"runDirectoryPattern,omitempty"`
	TimeZone     string          `json:"timeZone"`
	Created      string          `json:"createdAt"`
	Updated      string          `json:"updatedAt"` // the core refuses to save over what another client changed
	Next         string          `json:"nextRunAt"`
	LastRun      string          `json:"lastRunAt,omitempty"`
	LastStatus   string          `json:"lastRunStatus,omitempty"`
}

type backupFrequency string

const (
	everyHours backupFrequency = "hourly"
	everyDay   backupFrequency = "daily"
	everyWeek  backupFrequency = "weekly"
)

const defaultRunDirectory = "dbx-backup__{schedule}__{timestamp}__{runId}"

var weekdays = []string{"Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"}

// when tells how often the schedule runs.
func (s *backupSchedule) when() string {
	switch s.Frequency {
	case everyHours:
		return trf("Every %d hours", s.Interval)
	case everyDay:
		return trf("Daily at %s", s.TimeOfDay)
	}
	return trf("%s at %s", tr(weekdays[s.Weekday%len(weekdays)]), s.TimeOfDay)
}

// what tells which databases and tables it takes.
func (s *backupSchedule) what() []string {
	scope := trf("%d databases", len(s.Databases))
	switch len(s.Databases) {
	case 0:
		scope = tr("All databases")
	case 1:
		scope = s.Databases[0]
	}
	switch s.Scope {
	case onlyMatches:
		return []string{scope, trf("%d include rules", len(s.Patterns))}
	case butMatches:
		return []string{scope, trf("%d exclude rules", len(s.Patterns))}
	}
	return []string{scope}
}

func (s *backupSchedule) next() string {
	at, _ := time.Parse(time.RFC3339, s.Next)
	return shownMoment(at)
}

// running is the run of a schedule that is not over.
func (b *backups) running(schedule string) *backupRun {
	at := slices.IndexFunc(b.runs, func(run backupRun) bool { return run.ScheduleID == schedule && run.active() })
	if at < 0 {
		return nil
	}
	return &b.runs[at]
}

// scheduleTimes are the fields of the form a schedule has besides those of a single backup.
type scheduleTimes struct {
	backupSchedule
	known               bool // it is there already
	interval, retention string
	forever             bool // no run is deleted for newer ones

	// The next run, as the core works it out from what asked has.
	asked   scheduleTiming
	asks    int
	coming  time.Time
	failure string
	saving  bool
}

type scheduleTiming struct {
	frequency          backupFrequency
	interval, at, zone string
	weekday            int
}

func (t *scheduleTimes) timing() scheduleTiming {
	return scheduleTiming{t.Frequency, t.interval, t.TimeOfDay, t.TimeZone, t.Weekday}
}

// newSchedule opens the form for a schedule.
func (w *workspace) newSchedule() {
	at := slices.IndexFunc(w.connections, func(c connection) bool { return c.backsUp() })
	f := &w.backups.form
	if at < 0 || f.open && f.waits {
		return
	}
	f.start(w, w.connections[at].ID)
	now := time.Now().UTC().Format(time.RFC3339)
	f.schedule = &scheduleTimes{
		backupSchedule: backupSchedule{
			ID: rand.Text(), Name: tr("Database backup"), Enabled: true, Frequency: everyDay, Interval: 6, TimeOfDay: "02:00", Weekday: 1,
			Retention: 10, RunDirectory: defaultRunDirectory, Created: now, Updated: now,
		},
		interval: "6", retention: "10",
	}
	times := f.schedule
	w.background.run(func() func() {
		zones, err := w.core.timeZones()
		return func() {
			w.report(err)
			if times.TimeZone == "" {
				times.TimeZone = zones.Local
			}
		}
	})
}

func (w *workspace) editSchedule(schedule backupSchedule) {
	f := &w.backups.form
	if f.open && f.waits {
		return
	}
	f.start(w, schedule.ConnectionID)
	f.config, f.every, f.patterns = schedule.backupConfig, len(schedule.Databases) == 0, strings.Join(schedule.Patterns, ", ")
	if f.config.FileName == "" {
		f.config.FileName = defaultFileName
	}
	if schedule.RunDirectory == "" {
		schedule.RunDirectory = defaultRunDirectory
	}
	f.schedule = &scheduleTimes{
		backupSchedule: schedule, known: true, interval: strconv.Itoa(schedule.Interval),
		retention: strconv.Itoa(schedule.Retention), forever: schedule.Retention == 0,
	}
	if f.schedule.forever {
		f.schedule.retention = "10"
	}
	if !f.every {
		f.loadDatabases(w)
	}
}

func (w *workspace) scheduleChanged(schedule backupSchedule, done func(err error)) {
	w.background.run(func() func() {
		err := w.core.backupOrder("save", map[string]any{"schedule": schedule}, new(any))
		return func() {
			done(err)
			w.readBackups()
		}
	})
}

// foreseeRun asks the core when the schedule would run next.
func (f *backupForm) foreseeRun(w *workspace) {
	t := f.schedule
	if t.asked == t.timing() || t.TimeZone == "" {
		return
	}
	t.asked = t.timing()
	t.asks++
	ask, schedule := t.asks, t.made(f)
	w.background.run(func() func() {
		var coming time.Time
		err := w.core.backupOrder("preview", map[string]any{"schedule": schedule}, &coming)
		return func() {
			if t.asks != ask {
				return
			}
			if t.coming, t.failure = coming, ""; err != nil {
				t.failure = err.Error()
			}
		}
	})
}

// made is the schedule with what is in the form.
func (t *scheduleTimes) made(f *backupForm) backupSchedule {
	schedule := t.backupSchedule
	schedule.backupConfig = f.request(f.connections[0])
	schedule.Name, schedule.TimeOfDay, schedule.TimeZone = strings.TrimSpace(t.Name), strings.TrimSpace(t.TimeOfDay), strings.TrimSpace(t.TimeZone)
	schedule.Interval = typedNumber(t.interval, 1, 168, 6)
	schedule.Retention = typedNumber(t.retention, 1, 1000, 10)
	if t.forever {
		schedule.Retention = 0
	}
	if strings.TrimSpace(schedule.RunDirectory) == "" {
		schedule.RunDirectory = defaultRunDirectory
	}
	return schedule
}

func (t *scheduleTimes) ready() bool {
	return !t.saving && strings.TrimSpace(t.Name) != "" && validRunDirectory(t.RunDirectory) && t.TimeZone != "" && t.failure == "" && t.asked == t.timing()
}

func (f *backupForm) save(w *workspace) {
	t := f.schedule
	t.saving = true
	directory := f.config.Directory
	w.keepLayout(func(l *layout) { l.BackupDirectory = directory })
	w.scheduleChanged(t.made(f), func(err error) {
		if t.saving = false; err != nil {
			w.report(err)
			return
		}
		message := "Backup schedule created"
		if t.known {
			message = "Backup schedule updated"
		}
		w.toaster.Show(tr(message), "", ui.ToastSuccess)
		if f.schedule == t {
			f.open = false
		}
	})
}

var drivePrefix = regexp.MustCompile(`^[A-Za-z]:`)

// validRunDirectory reports whether the directory of a run stays below the chosen one.
func validRunDirectory(pattern string) bool {
	if strings.TrimSpace(pattern) == "" {
		return true
	}
	parts := strings.FieldsFunc(pattern, func(r rune) bool { return r == '/' || r == '\\' })
	return !strings.ContainsAny(pattern[:1]+pattern[len(pattern)-1:], `/\`) && !drivePrefix.MatchString(pattern) &&
		!slices.Contains(parts, ".") && !slices.Contains(parts, "..")
}

// examplePath is the file the next run would write.
func (t *scheduleTimes) examplePath(config *backupConfig) string {
	pattern, at := strings.TrimSpace(t.RunDirectory), t.coming
	if pattern == "" {
		pattern = defaultRunDirectory
	}
	if zone, err := time.LoadLocation(t.TimeZone); err == nil {
		at = at.In(zone)
	}
	directory := filepath.Join(config.Directory, filepath.FromSlash(fillBackupName(pattern, t.Name, at, "20060102150405")))
	return backupPath(directory, config.FileName, t.Name, config.Format, at)
}

// declareTimes are the fields for when a schedule runs and what stays of it.
func (t *scheduleTimes) declareTimes() {
	ui.Grid(200).FillWidth().Gap(16).Children(func() {
		ui.Column().Gap(8).Children(func() {
			backupLabel("Frequency")
			choice("Frequency", "", &t.Frequency, []backupFrequency{everyHours, everyDay, everyWeek}, func(frequency backupFrequency) string {
				return tr(map[backupFrequency]string{everyHours: "Every few hours", everyDay: "Daily", everyWeek: trIn("databaseBackup.frequencyWeekly", "Weekly")}[frequency])
			}).FontSize(14)
		})
		ui.Column().Gap(8).Children(func() {
			label, value := trIn("databaseBackup.time", "Time"), &t.TimeOfDay
			if t.Frequency == everyHours {
				label, value = "Interval (hours)", &t.interval
			}
			backupLabel(label)
			ui.Key(label)
			ui.TextField(value, tr(label), "").FillWidth().Height(32).FontSize(14)
		})
		if t.Frequency == everyWeek {
			ui.Column().Gap(8).Children(func() {
				backupLabel("Day of week")
				choice("Day of week", "", &t.Weekday, []int{0, 1, 2, 3, 4, 5, 6}, func(day int) string { return tr(weekdays[day]) }).FontSize(14)
			})
		}
		ui.Column().Gap(8).Children(func() {
			ui.Row().FillWidth().Items(ui.Center).Children(func() {
				backupLabel("Keep latest runs")
				ui.Spacer()
				smallCheck(&t.forever, "Keep forever")
			})
			if t.forever {
				shownValue(tr("Keep forever")).Background(muted)
				return
			}
			ui.TextField(&t.retention, tr("Keep latest runs"), "").FillWidth().Height(32).FontSize(14)
		})
	})
	backupPart("Time zone (IANA)", func() {
		ui.TextField(&t.TimeZone, tr("Time zone (IANA)"), "").FillWidth().Height(32).FontSize(14)
		if t.failure != "" {
			ui.Wrap(t.failure).FontSize(12).LineHeight(16).Color(danger).FillWidth()
		} else {
			backupNote(trf("Next run: %s", shownMoment(t.coming)))
		}
	})
	ui.Column().FillWidth().Gap(16).Children(func() {
		rule()
		ui.Row().FillWidth().Gap(16).Items(ui.Center).Children(func() {
			ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
				backupLabel("Schedule enabled")
				backupNote("The next run uses the schedule's saved time zone.")
			})
			settingSwitch("Schedule enabled", &t.Enabled, 32, 18)
		})
	})
}

// declareSchedules is the list of the schedules on the page.
func (b *backups) declareSchedules(w *workspace, usable bool) {
	ui.Column().FillWidth().Radius(6).Border(1, hairline.WithAlpha(hairline.Alpha*0.7)).Clip().Children(func() {
		if len(b.schedules) == 0 {
			b.declareNoSchedules(w, usable)
		}
		for i := range b.schedules {
			ui.Key(b.schedules[i].ID)
			if i > 0 {
				rule()
			}
			b.declareSchedule(w, b.schedules[i])
		}
	})
}

func (b *backups) declareNoSchedules(w *workspace, usable bool) {
	ui.Column().FillWidth().MinHeight(176).PadX(16).PadY(32).Gap(12).Center().Children(func() {
		ui.Icon(lucide.DatabaseBackup).Size(32, 32).Color(mutedInk.WithAlpha(0.6))
		ui.Column().FillWidth().Gap(4).Items(ui.Center).Children(func() {
			ui.Text(tr("No backup schedules")).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
			ui.Wrap(tr("Create a recurring backup schedule, or run a one-time backup now.")).FillWidth().FontSize(14).LineHeight(20).Color(mutedInk).TextCenter()
		})
		ui.Row().Gap(8).Children(func() { w.declareBackupStarts(usable) })
	})
}

// declareBackupStarts are the two ways to a backup.
func (w *workspace) declareBackupStarts(usable bool) {
	if enabled(workButton("Back up now", outlineButton, &lucide.Play), usable).Clicked() {
		ui.After(func() { w.backUpNow("") })
	}
	if enabled(workButton("Add schedule", primaryButton, &lucide.Plus), usable).Clicked() {
		ui.After(w.newSchedule)
	}
}

func (b *backups) declareSchedule(w *workspace, schedule backupSchedule) {
	run := b.running(schedule.ID)
	ui.Row().FillWidth().PadX(16).PadY(12).Gap(12).Items(ui.Center).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(schedule.Name).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Ellipsis().MinWidth(0)
				name := tr("Missing connection")
				if c := w.connection(schedule.ConnectionID); c != nil {
					name = c.Name
				}
				backupChip(name, gfx.Color{}, ink)
				if run != nil {
					b.declareStatus(run)
				}
			})
			ui.Flow().FillWidth().Gap(16).Children(func() {
				smallText(schedule.when())
				for _, part := range schedule.what() {
					smallText(part)
				}
				if schedule.Enabled {
					smallText(trf("Next: %s", schedule.next()))
				}
				if schedule.Retention == 0 {
					smallText(tr("Keep forever"))
				} else {
					smallText(trf("Keep %d", schedule.Retention))
				}
			})
		})
		b.declareScheduleButtons(w, schedule, run)
	})
}

func (b *backups) declareScheduleButtons(w *workspace, schedule backupSchedule, run *backupRun) {
	ui.Row().Shrink(0).Gap(4).Items(ui.Center).Children(func() {
		label, on := "Enable schedule", schedule.Enabled
		if on {
			label = "Disable schedule"
		}
		if enabled(settingSwitch(label, &on, 32, 18), run == nil && b.switching != schedule.ID).Tooltip(tr(label)).Changed() {
			b.switching = schedule.ID
			schedule.Enabled = on
			w.scheduleChanged(schedule, func(err error) {
				w.report(err)
				b.switching = ""
			})
		}
		switch {
		case run == nil:
			if backupIcon("Back up now", lucide.Play, 32, true).Clicked() {
				w.runSchedule(schedule.ID)
			}
		case b.cancelling[run.ID]:
			ui.Row().Size(32, 32).Center().Children(func() { ui.Spinner().Size(16, 16) })
		default:
			if backupIcon("Cancel backup", lucide.Square, 32, true).Clicked() {
				w.cancelBackup(run.ID)
			}
		}
		if backupIcon("Edit", lucide.Pencil, 32, run == nil).Clicked() {
			ui.After(func() { w.editSchedule(schedule) })
		}
		if backupIcon("Delete", lucide.Trash2, 32, run == nil).Clicked() {
			b.dropped = &schedule
		}
	})
}

// runSchedule runs a schedule now, besides its own times.
func (w *workspace) runSchedule(id string) {
	w.background.run(func() func() {
		var run backupRun
		err := w.core.backupOrder("run", map[string]any{"request": map[string]any{"scheduleId": id}}, &run)
		return func() {
			if w.report(err); err == nil {
				w.backups.batches = append(w.backups.batches, &backupBatch{waiting: []string{run.ID}})
			}
			w.readBackups()
		}
	})
}

func (w *workspace) declareScheduleDeletion() {
	b := &w.backups
	if b.dropped == nil {
		return
	}
	cancelID := dialogPart("delete schedule", "cancel")
	cancel, agreed := false, false
	dismissed, closed := dialog{name: "delete schedule", title: tr("Delete schedule"), width: 448, focus: cancelID}.declare(func() {
		ui.Wrap(trf("Delete schedule %q? Existing backup files will remain in history.", b.dropped.Name)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		agreed = textButton("Delete", dangerButton, nil).Clicked()
	})
	switch {
	case agreed:
		w.orderBackups("deleteSchedule", map[string]any{"id": b.dropped.ID}, nil)
		b.dropped = nil
	case cancel || dismissed || closed:
		b.dropped = nil
	}
}
