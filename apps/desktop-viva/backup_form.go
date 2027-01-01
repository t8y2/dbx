package main

import (
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// backupForm is the dialog about what to back up, and where to.
type backupForm struct {
	open, waits bool // waits: for the end of what it started
	batch       *backupBatch
	config      backupConfig
	schedule    *scheduleTimes // when it is to run, unless it is once and now

	// The connections to back up, each in a run of its own. What of a connection is to be
	// backed up can only be chosen for one.
	connections []string
	picking     bool // the list of connections is open
	search      string

	every     bool // all databases
	databases pickList
	onlyOn    bool // the list has only the ticked ones
	failure   string
	loads     int
	loading   bool

	patterns     string
	tables       pickList
	targets      []backupTable // of the names in tables
	missing      []backupTable // were chosen and are not there now
	tablesOf     string        // the databases those are of
	tableFailure string
	tableLoads   int
	tableLoading bool
}

// backUpNow opens the dialog for a backup on a connection, or the first that can have one.
func (w *workspace) backUpNow(connectionID string) {
	f := &w.backups.form
	if f.open && f.waits {
		return
	}
	at := slices.IndexFunc(w.connections, func(c connection) bool { return c.backsUp() && (connectionID == "" || c.ID == connectionID) })
	if at < 0 {
		return
	}
	f.start(w, w.connections[at].ID)
}

func (f *backupForm) start(w *workspace, connectionID string) {
	*f = backupForm{
		open: true, every: true, connections: []string{connectionID}, loads: f.loads + 1, tableLoads: f.tableLoads + 1,
		config: backupConfig{
			Scope: everyTable, Directory: w.lastBackupDirectory(), Structure: true, Data: true, Objects: true,
			Format: sqlBackup, FileName: defaultFileName,
		},
	}
}

func (f *backupForm) several() bool { return len(f.connections) > 1 }

// toggle adds a connection or takes it out, but never the last one.
func (f *backupForm) toggle(w *workspace, id string) {
	chosen := slices.Clone(f.connections)
	if at := slices.Index(chosen, id); at >= 0 {
		chosen = slices.Delete(chosen, at, at+1)
	} else {
		chosen = append(chosen, id)
	}
	if len(chosen) == 0 {
		return
	}
	// In the order of the sidebar.
	place := func(id string) int {
		return slices.IndexFunc(w.connections, func(c connection) bool { return c.ID == id })
	}
	slices.SortFunc(chosen, func(a, b string) int { return place(a) - place(b) })
	if f.connections = chosen; f.every {
		return
	}
	f.forgetScope()
}

// forgetScope goes back to all databases and tables, as others are to be backed up.
func (f *backupForm) forgetScope() {
	f.every, f.loading, f.failure = true, false, ""
	f.loads++
	f.databases = pickList{}
	f.tables, f.targets, f.missing, f.tablesOf = pickList{}, nil, nil, ""
	f.config.Tables = nil
	if f.config.Scope == chosenTables {
		f.config.Scope = everyTable
	}
}

// loadDatabases fills the list of databases to choose from.
func (f *backupForm) loadDatabases(w *workspace) {
	f.loads++
	f.loading, f.failure = true, ""
	load, id := f.loads, f.connections[0]
	w.background.run(func() func() {
		names, err := w.core.databases(target{ConnectionID: id})
		return func() {
			if f.loads != load {
				return
			}
			f.loading = false
			if err != nil {
				name := id
				if c := w.connection(id); c != nil {
					name = c.Name
				}
				f.failure = trf("Unable to load databases for %s. Check this connection or choose another one.", name)
				return
			}
			kept := slices.Concat(f.databases.chosen(), f.config.Databases)
			f.databases.set(names, func(name string) bool { return slices.Contains(kept, name) })
			f.config.Databases = nil
		}
	})
}

// loadTables fills the list of tables with those of the chosen databases.
func (f *backupForm) loadTables(w *workspace) {
	databases := f.databases.chosen()
	f.tableLoads++
	f.tableLoading, f.tableFailure, f.tablesOf = true, "", strings.Join(databases, "\x00")
	load, id := f.tableLoads, f.connections[0]
	kept := slices.DeleteFunc(slices.Concat(f.chosenTargets(), f.config.Tables, f.missing), func(t backupTable) bool { return !slices.Contains(databases, t.Database) })
	w.background.run(func() func() {
		targets, err := w.core.backupTables(id, databases)
		return func() {
			if f.tableLoads != load {
				return
			}
			if f.tableLoading = false; err != nil {
				f.tableFailure = tr("Could not load the table list. Refresh to retry.")
				return
			}
			names := make([]string, len(targets))
			ticked := map[string]bool{}
			for i, target := range targets {
				names[i] = target.label()
				ticked[names[i]] = slices.Contains(kept, target)
			}
			f.targets, f.config.Tables = targets, nil
			f.missing = slices.DeleteFunc(slices.Clone(kept), func(t backupTable) bool { return slices.Contains(targets, t) })
			f.tables.set(names, func(name string) bool { return ticked[name] })
		}
	})
}

// label is the name of a table with its place. That of MySQL has no schema besides its
// database.
func (t backupTable) label() string {
	if t.Schema == t.Database {
		return t.Database + "." + t.Table
	}
	return t.Database + "." + t.Schema + "." + t.Table
}

func (core *coreSession) backupTables(connectionID string, databases []string) ([]backupTable, error) {
	var targets []backupTable
	for _, database := range databases {
		at := target{ConnectionID: connectionID, Database: database}
		var profile treeProfile
		if err := core.call("tree.profile", at, &profile); err != nil {
			return nil, err
		}
		schemas := []string{database}
		if profile.Schemas {
			all, err := core.schemas(at)
			if err != nil {
				return nil, err
			}
			schemas = slices.DeleteFunc(all, func(schema string) bool { return schema == "information_schema" || strings.HasPrefix(schema, "pg_") })
		}
		for _, schema := range schemas {
			at.Schema = schema
			tables, err := core.exportableTables(at)
			if err != nil {
				return nil, err
			}
			for _, table := range tables {
				targets = append(targets, backupTable{database, schema, table.Name})
			}
		}
	}
	return targets, nil
}

func (f *backupForm) chosenTargets() []backupTable {
	var chosen []backupTable
	for i, on := range f.tables.picked {
		if on {
			chosen = append(chosen, f.targets[i])
		}
	}
	return chosen
}

// needsRunID reports that backups of several connections would have the same file.
func (f *backupForm) needsRunID() bool {
	return f.several() && strings.TrimSpace(f.config.FileName) != "" && !strings.Contains(f.config.FileName, runVariable)
}

// navicat reports whether the chosen connections can be written in that format.
func (f *backupForm) navicat(w *workspace) bool {
	return !slices.ContainsFunc(f.connections, func(id string) bool {
		c := w.connection(id)
		return c == nil || c.DatabaseType != "mysql" && c.DatabaseType != "postgres"
	})
}

// ready reports whether the core would take what is chosen.
func (f *backupForm) ready(w *workspace) bool {
	c := &f.config
	switch {
	case f.waits || f.loading || len(f.connections) == 0 || c.Directory == "" || !validBackupName(c.FileName) || f.needsRunID(),
		!c.Structure && !c.Data && !c.Objects, c.Format == navicatBackup && !f.navicat(w),
		!f.every && len(f.databases.chosen()) == 0, c.Scope.matches() && len(tablePatterns(f.patterns)) == 0:
		return false
	case c.Scope == chosenTables:
		return !f.every && !f.tableLoading && f.tableFailure == "" && len(f.missing) == 0 && len(f.chosenTargets()) > 0
	}
	return true
}

// request is what the core is to do for one of the connections.
func (f *backupForm) request(connectionID string) backupConfig {
	config := f.config
	config.ConnectionID, config.Databases, config.Patterns, config.Tables = connectionID, nil, nil, nil
	if strings.TrimSpace(config.FileName) == "" {
		config.FileName = defaultFileName
	}
	if !f.every {
		config.Databases = f.databases.chosen()
	}
	if config.Scope.matches() {
		config.Patterns = tablePatterns(f.patterns)
	}
	if config.Scope == chosenTables {
		config.Tables = f.chosenTargets()
	}
	return config
}

// run starts a backup of each connection. The core takes them one after the other.
func (f *backupForm) run(w *workspace) {
	f.waits = true
	directory := f.config.Directory
	w.keepLayout(func(l *layout) { l.BackupDirectory = directory })
	var configs []backupConfig
	for _, id := range f.connections {
		configs = append(configs, f.request(id))
	}
	name := tr("One-time backup")
	w.background.run(func() func() {
		batch := &backupBatch{}
		zones, err := w.core.timeZones()
		for _, config := range configs {
			var run backupRun
			if err == nil {
				err = w.core.backupOrder("run", map[string]any{"request": map[string]any{"config": config, "displayName": name, "timeZone": zones.Local}}, &run)
			}
			if err != nil {
				batch.failed++
				batch.failure = err.Error()
				err = nil
				continue
			}
			batch.waiting = append(batch.waiting, run.ID)
		}
		return func() {
			if f.batch = batch; len(batch.waiting) == 0 {
				f.waits = false // to put it right and try again
				batch.tell(w)
			} else {
				w.backups.batches = append(w.backups.batches, batch)
			}
			w.readBackups()
		}
	})
}

func (w *workspace) declareBackupForm() {
	f := &w.backups.form
	if !f.open {
		return
	}
	if f.schedule != nil {
		f.declareSchedule(w)
		return
	}
	cancelID := dialogPart("backup", "cancel")
	cancel, start, stop := false, false, false
	_, closed := dialog{name: "backup", title: tr("Back up now"), width: 720, stays: true, focus: cancelID}.declare(func() {
		ui.Column().FillWidth().PadY(4).Gap(20).Children(func() {
			ui.Wrap(tr("Run a one-time database backup. It will appear in backup history when complete.")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			f.declareFields(w, true)
		})
	}, func() {
		ui.Spacer()
		label := "Cancel"
		if f.waits {
			label = "Close"
		}
		cancel = textButton(label, outlineButton, nil).Hit(cancelID, tr(label)).Clicked()
		if !f.waits {
			start = enabled(textButton("Start backup", primaryButton, nil), f.ready(w)).Clicked()
			return
		}
		stopping := f.batch != nil && !slices.ContainsFunc(f.batch.waiting, func(id string) bool { return !w.backups.cancelling[id] })
		label = "Cancel backup"
		if stopping {
			label = "Cancelling…"
		}
		stop = enabled(textButton(label, dangerButton, &lucide.Square), f.batch != nil && !stopping).Clicked()
	})
	switch {
	case start:
		ui.After(func() { f.run(w) })
	case stop:
		for _, id := range slices.Clone(f.batch.waiting) {
			w.cancelBackup(id)
		}
	case cancel || closed:
		f.open = false
	}
}

// declareSchedule is the form of a schedule.
func (f *backupForm) declareSchedule(w *workspace) {
	t := f.schedule
	title := "Add schedule"
	if t.known {
		title = "Edit schedule"
	}
	cancel, save := false, false
	_, closed := dialog{name: "backup schedule", title: tr(title), width: 720, stays: true, fills: true}.declare(func() {
		ui.Column().FillWidth().PadY(4).Gap(20).Children(func() {
			backupPart("Schedule name", func() {
				ui.TextField(&t.Name, tr("Schedule name"), "").FillWidth().Height(32).FontSize(14).AutoFocus()
			})
			f.declareFields(w, false)
			t.declareTimes()
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		save = enabled(textButton("Save", primaryButton, nil), f.ready(w) && t.ready()).Clicked()
	})
	f.foreseeRun(w)
	switch {
	case save:
		ui.After(func() { f.save(w) })
	case cancel || closed:
		f.open = false
	}
}

// backupLabel is the name of a part of the form.
func backupLabel(label string) ui.Box {
	return ui.Text(tr(label)).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink)
}

// backupCheck is an option with a box to tick before it.
func backupCheck(value *bool, label string) ui.Box {
	line := ui.ToggleBase(value, label).Row().Gap(8).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
	return line.Children(func() {
		tickBox(*value)
		ui.Text(tr(label)).FontSize(14).LineHeight(20).Color(ink)
	})
}

func backupNote(text string) {
	ui.Wrap(tr(text)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
}

func backupProblem(text string) {
	ui.Wrap(tr(text)).FontSize(12).LineHeight(16).Color(danger).FillWidth()
}

// backupPart is a part of the form under its name.
func backupPart(label string, content func()) {
	ui.Column().FillWidth().Gap(8).Children(func() {
		backupLabel(label)
		content()
	})
}

// declareFields are what a single backup and a schedule have in common
// (DatabaseBackupConfigFields.vue).
func (f *backupForm) declareFields(w *workspace, several bool) {
	c := &f.config
	backupPart("Connection", func() { f.declareConnections(w, several) })
	backupPart("Destination directory", func() {
		ui.Row().FillWidth().Gap(8).Children(func() {
			ui.Row().Basis(0).Grow(1).MinWidth(0).Height(32).PadX(10).Radius(6).Border(1, hairline).Items(ui.Center).Children(func() {
				ui.Text(c.Directory).FontSize(14).Color(ink).Ellipsis().EllipsisTooltip(true)
			})
			if squareButton(tr("Select backup directory"), lucide.FolderOpen).Size(32, 32).Clicked() {
				ui.After(func() { f.chooseDirectory(w) })
			}
		})
	})
	f.declareNames()
	f.declareFormat(w)
	if f.several() {
		ui.Column().FillWidth().PadX(12).PadY(8).Radius(6).Border(1, hairline.WithAlpha(hairline.Alpha*0.7)).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
			backupNote("Multiple connections are backed up in turn. Each one backs up all of its databases; choosing specific databases or exact tables is only available for a single connection.")
		})
	} else {
		f.declareDatabases(w)
	}
	f.declareScope(w)
	ui.Column().FillWidth().Gap(12).Children(func() {
		backupLabel("Backup contents")
		ui.Grid(240).FillWidth().Gap(8).Children(func() {
			backupCheck(&c.Structure, "Table structure (DDL)")
			backupCheck(&c.Data, "Table data (INSERT)")
			backupCheck(&c.Objects, "Views / Procedures / Functions / Sequences")
			backupCheck(&c.DropTable, "Add DROP TABLE IF EXISTS before DDL")
		})
		if first := w.connection(f.connections[0]); first != nil && first.DatabaseType == "postgres" && c.Structure && c.DropTable && !c.Objects {
			backupNote("Restore stops and preserves existing objects if a dependent view in the target is missing from the export.")
		}
	})
}

func (f *backupForm) declareConnections(w *workspace, several bool) {
	label := ""
	if c := w.connection(f.connections[0]); c != nil {
		label = c.Name
	}
	if f.several() {
		label = trf("%d connections selected", len(f.connections))
	}
	button := ui.ButtonBase(tr("Connection")).FillWidth().Height(32).PadX(10).Gap(8).Items(ui.Center).Justify(ui.Between).Radius(6).Border(1, hairline).
		Background(raised).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	button.Children(func() {
		ui.Text(label).FontSize(14).Color(ink).Ellipsis()
		ui.Icon(lucide.ChevronDown).Size(16, 16).Shrink(0).Color(ink.WithAlpha(0.5))
	})
	if button.Clicked() {
		f.picking, f.search = !f.picking, ""
	}
	ui.Popover(button, &f.picking, ui.PopoverSpec{Align: ui.Start, Width: 684, Padding: 4, KeepOpenOnAnchor: true}, func() {
		ui.TextField(&f.search, tr("Search connections…"), tr("Search connections…")).Icon(lucide.Search).FillWidth().Height(36).AutoFocus()
		typed, found := strings.ToLower(strings.TrimSpace(f.search)), false
		ui.Scroll().FillWidth().MaxHeight(240).Children(func() {
			ui.Column().FillWidth().PadY(4).Children(func() {
				for i := range w.connections {
					c := &w.connections[i]
					if !c.backsUp() || !strings.Contains(strings.ToLower(c.Name), typed) {
						continue
					}
					found = true
					ui.Key(c.ID)
					if f.declareConnection(c, several).Clicked() {
						if several {
							ui.After(func() { f.toggle(w, c.ID) })
							continue
						}
						f.picking = false
						if f.connections[0] != c.ID {
							f.connections = []string{c.ID}
							f.forgetScope()
						}
					}
				}
			})
		})
		if !found {
			ui.Text(trIn("databaseBackup.noMatchingConnections", "No matching connections")).FontSize(14).Color(mutedInk).PadX(8).PadY(8)
		}
	})
}

func (f *backupForm) declareConnection(c *connection, several bool) ui.Box {
	on := slices.Contains(f.connections, c.ID)
	row := ui.ButtonBase(c.Name).FillWidth().Height(32).Shrink(0).PadX(8).Gap(8).Items(ui.Center).Justify(ui.Start).Radius(4).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	return row.Children(func() {
		switch {
		case several:
			tickBox(on)
		case on:
			ui.Icon(lucide.Check).Size(16, 16).Shrink(0).Color(ink)
		default:
			ui.Slot().Size(16, 16).Shrink(0)
		}
		brandImage(c.brand(), 14)
		ui.Text(c.Name).FontSize(14).Color(ink).Ellipsis().MinWidth(0)
	})
}

func (f *backupForm) chooseDirectory(w *workspace) {
	directory, err := app.OpenDirectory(app.OpenDirectoryOptions{Title: tr("Select backup directory"), InitialDirectory: f.config.Directory})
	if err != nil {
		w.reportPicker(err)
		return
	}
	if directory != "" {
		f.config.Directory = filepath.Clean(directory)
		w.keepLayout(func(l *layout) { l.BackupDirectory = f.config.Directory })
	}
}

// backupVariables are what a name can have in it, for the question mark beside it. That of a
// directory has no database.
func backupVariables(database bool) string {
	lines := []string{
		tr("Available variables"),
		"{schedule}  " + tr("Backup schedule name"),
		"{date}  " + tr("Backup date in YYYYMMDD format"),
		"{timestamp}  " + tr("Timestamp used in the backup output path"),
	}
	if database {
		lines = append(lines, "{database}  "+tr("Current database backup target name"))
	}
	return strings.Join(append(lines, "{runId}  "+tr("First 8 characters of this backup run ID")), "\n")
}

// declarePattern is a field for a name with variables in it.
func declarePattern(label string, value *string, variables, about string) {
	ui.Row().Gap(6).Items(ui.Center).Children(func() {
		ui.Text(tr(label)).FontSize(14).LineHeight(20).Color(ink)
		mark := ui.ButtonBase(tr("View available variable descriptions")).Size(14, 14).Shrink(0).Radius(7).Tooltip(variables).Focus(focusLook())
		mark.Children(func() { ui.Icon(lucide.CircleQuestionMark).Size(14, 14).Color(mutedInk) })
	})
	ui.TextField(value, tr(label), "").FillWidth().Height(32).FontSize(14)
	backupNote(about)
}

func (f *backupForm) declareNames() {
	c := &f.config
	ui.Column().FillWidth().Gap(16).Children(func() {
		backupLabel("Output path template")
		if t := f.schedule; t != nil {
			ui.Column().FillWidth().Gap(8).Children(func() {
				declarePattern("Run directory template", &t.RunDirectory, backupVariables(false),
					"A relative path under the destination. Use {schedule}, {date}, {timestamp}, and {runId}. The default includes {runId} for extra isolation. Example: {schedule}/{date}/{timestamp}-{runId}")
				if !validRunDirectory(t.RunDirectory) {
					backupProblem("Use a relative path without . or .. segments.")
				}
			})
		}
		ui.Column().FillWidth().Gap(8).Children(func() {
			declarePattern("File name template", &c.FileName, backupVariables(true),
				"Use {schedule}, {date}, {timestamp}, {database}, and {runId}. DBX adds a missing {database} value and adds the extension automatically.")
			if !validBackupName(c.FileName) {
				backupProblem("Use a file name without path separators, reserved characters, or a trailing dot or space.")
			}
			if f.needsRunID() {
				backupProblem("With multiple connections, the file name template must include {runId} so backup files do not overwrite each other.")
			}
		})
		switch {
		case c.Directory == "" || !validBackupName(c.FileName):
		case f.schedule != nil:
			if t := f.schedule; validRunDirectory(t.RunDirectory) && !t.coming.IsZero() {
				declareBackupPath(t.examplePath(c))
			}
		default:
			declareBackupPath(backupPath(c.Directory, c.FileName, tr("One-time backup"), c.Format, time.Now()))
		}
	})
}

// declareBackupPath shows an example of the file.
func declareBackupPath(path string) {
	ui.Column().FillWidth().PadX(12).PadY(8).Gap(4).Radius(6).Border(1, hairline.WithAlpha(hairline.Alpha*0.7)).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
		ui.Text(tr("Output path preview")).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk)
		ui.Wrap(path).FontSize(12).LineHeight(16).Mono().Color(ink).FillWidth()
	})
}

func (f *backupForm) declareFormat(w *workspace) {
	c := &f.config
	formats := []backupFormat{sqlBackup, gzipBackup}
	navicat := f.navicat(w)
	if navicat || c.Format == navicatBackup {
		formats = append(formats, navicatBackup)
	}
	backupPart("Backup format", func() {
		ui.Column().Width(260).Children(func() {
			choice("Backup format", "", &c.Format, formats, func(format backupFormat) string {
				return tr(map[backupFormat]string{sqlBackup: "SQL (.sql)", gzipBackup: "Gzip (.sql.gz)", navicatBackup: "Navicat backup (.nb3)"}[format])
			}).FontSize(14)
		})
		switch {
		case c.Format == navicatBackup && !navicat:
			backupProblem("Navicat .nb3 backups support MySQL and PostgreSQL connections only. Choose SQL or Gzip.")
		case c.Format == navicatBackup:
			backupNote("Navicat backup format for MySQL and PostgreSQL. DBX restores it like any SQL backup.")
		}
	})
}

func (f *backupForm) declareDatabases(w *workspace) {
	ui.Column().FillWidth().Gap(12).Children(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			backupLabel("Databases")
			if !f.every && !f.loading && f.failure == "" {
				searchBadge(trf("%d/%d selected", len(f.databases.chosen()), len(f.databases.names)), true)
			}
			ui.Spacer()
			if backupCheck(&f.every, "All databases").Changed() {
				if f.every {
					f.forgetScope()
				} else {
					ui.After(func() { f.loadDatabases(w) })
				}
			}
		})
		if f.every {
			return
		}
		f.declareChosen()
		f.declareDatabaseList()
		if f.failure != "" {
			backupProblem(f.failure)
		}
	})
}

// declareChosen are the chosen databases, each with a button that takes it out.
func (f *backupForm) declareChosen() {
	chosen := f.databases.chosen()
	if len(chosen) == 0 || f.loading {
		return
	}
	ui.Column().FillWidth().Pad(10).Gap(6).Radius(6).Border(1, hairline.WithAlpha(hairline.Alpha*0.7)).Background(muted.WithAlpha(muted.Alpha * 0.2)).Children(func() {
		ui.Row().FillWidth().Items(ui.Center).Children(func() {
			ui.Text(trIn("databaseBackup.selectedDatabasesList", "Selected databases")).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk)
			ui.Spacer()
			if linkText(trIn("databaseBackup.clearSelection", "Clear selection")).Clicked() {
				clear(f.databases.picked)
			}
		})
		ui.Scroll().FillWidth().MaxHeight(96).Children(func() {
			ui.Flow().FillWidth().Gap(6).Children(func() {
				for _, name := range chosen {
					ui.Key(name)
					ui.Row().Height(22).MaxWidth(200).PadSides(0, 4, 0, 8).Gap(4).Radius(11).Background(muted).Items(ui.Center).Children(func() {
						ui.Text(name).FontSize(12).Color(ink).Ellipsis().MinWidth(0)
						remove := ui.ButtonBase(trf("Remove %s", name)).Size(14, 14).Shrink(0).Radius(3).Center().Hover(ui.Look{}.Background(hairline)).Focus(focusLook())
						remove.Children(func() { ui.Icon(lucide.X).Size(12, 12).Color(mutedInk) })
						if remove.Clicked() {
							f.databases.picked[slices.Index(f.databases.names, name)] = false
						}
					})
				}
			})
		})
	})
}

// linkText is a small button that looks like text.
func linkText(label string) ui.Box { return plainLink(tr(label)) }

func plainLink(text string) ui.Box {
	button := ui.ButtonBase(text).Height(16).Shrink(0).Radius(3).Focus(focusLook())
	return button.Children(func() {
		color := mutedInk
		if button.State().Hovered {
			color = ink
		}
		ui.Text(text).FontSize(12).LineHeight(16).Color(color)
	})
}

func (f *backupForm) declareDatabaseList() {
	p := &f.databases
	typed := strings.ToLower(strings.TrimSpace(p.filter))
	var shown []int
	on := 0
	for i, name := range p.names {
		if (!f.onlyOn || p.picked[i]) && strings.Contains(strings.ToLower(name), typed) {
			if shown = append(shown, i); p.picked[i] {
				on++
			}
		}
	}
	ui.Row().FillWidth().Gap(8).Children(func() {
		ui.TextField(&p.filter, tr("Search databases…"), tr("Search databases…")).Icon(lucide.Search).Basis(0).Grow(1).Height(36).FontSize(12)
		only := ui.ButtonBase(tr("Selected only")).Height(36).Shrink(0).PadX(10).Gap(6).Items(ui.Center).Radius(6).Border(1, hairline).Background(raised).
			Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr("Show only selected databases in the list"))
		if f.onlyOn {
			only.Border(1, primaryInk).Background(primaryInk.WithAlpha(0.1))
		}
		only.Children(func() {
			ui.Icon(lucide.Funnel).Size(14, 14).Color(ink)
			ui.Text(tr("Selected only")).FontSize(12).Color(ink)
		})
		if only.Clicked() {
			f.onlyOn = !f.onlyOn
		}
	})
	if len(p.names) > 0 && !f.loading {
		ui.Row().FillWidth().PadX(2).Gap(12).Items(ui.Center).Children(func() {
			smallText(trf("%d databases available", len(shown)))
			ui.Spacer()
			set := func(on bool) {
				for _, i := range shown {
					p.picked[i] = on
				}
			}
			if on < len(shown) && linkText("Select all").Clicked() {
				set(true)
			}
			if on > 0 && linkText("Deselect all").Clicked() {
				set(false)
			}
		})
	}
	ui.Scroll().FillWidth().MaxHeight(160).Radius(6).Border(1, hairline.WithAlpha(hairline.Alpha*0.7)).Lazy().Children(func() {
		if f.loading {
			ui.Row().FillWidth().PadY(20).Gap(8).Center().Children(func() {
				ui.Spinner().Size(16, 16)
				ui.Text(tr("Loading...")).FontSize(14).Color(mutedInk)
			})
			return
		}
		if len(shown) == 0 {
			nothing := trIn("databaseBackup.noMatchingDatabases", "No matching databases")
			if f.onlyOn {
				nothing = "No selected databases match the current filter"
			}
			ui.Text(tr(nothing)).FontSize(14).Color(mutedInk).Pad(16)
		}
		for _, i := range shown {
			ui.Key(p.names[i])
			row := ui.ToggleBase(&p.picked[i], p.names[i]).Row().FillWidth().Height(32).Shrink(0).PadX(16).Gap(8).Items(ui.Center).Justify(ui.Start).
				Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.6))).Focus(focusLook())
			row.Children(func() {
				tickBox(p.picked[i])
				ui.Text(p.names[i]).FontSize(14).Color(ink).Ellipsis()
			})
		}
	})
}

func (f *backupForm) declareScope(w *workspace) {
	c := &f.config
	scopes := []backupScope{everyTable, onlyMatches, butMatches}
	if !f.several() {
		scopes = append(scopes, chosenTables)
	}
	ui.Column().FillWidth().Gap(12).Children(func() {
		ui.Row().FillWidth().Gap(16).Children(func() {
			ui.Column().Width(200).Gap(8).Children(func() {
				backupLabel("Table scope")
				choice("Table scope", "", &c.Scope, scopes, func(scope backupScope) string {
					return tr(map[backupScope]string{
						everyTable: "All tables and views", onlyMatches: "Include matches only", butMatches: "Exclude matches", chosenTables: "Select specific tables",
					}[scope])
				}).FontSize(14)
			})
			if c.Scope.matches() {
				ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(8).Children(func() {
					backupLabel("Table name rules")
					ui.TextField(&f.patterns, tr("Table name rules"), tr("orders, audit_*, public.users")).FillWidth().Height(32).FontSize(14)
				})
			}
		})
		if c.Scope.matches() {
			backupNote("Separate rules with commas. * and ? wildcards and schema.table are supported.")
		}
		if c.Scope == chosenTables {
			f.declareTables(w)
		}
	})
}

func (f *backupForm) declareTables(w *workspace) {
	databases := f.databases.chosen()
	if f.loading {
		return
	}
	if f.every || len(databases) == 0 {
		backupNote("Turn off “All databases” and select the databases to back up, then choose individual tables.")
		return
	}
	if f.tablesOf != strings.Join(databases, "\x00") {
		f.loadTables(w)
	}
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		if enabled(workButton("Refresh", outlineButton, nil), !f.tableLoading).Clicked() {
			ui.After(func() { f.loadTables(w) })
		}
		ui.Spacer()
		smallText(trf("%d/%d selected", len(f.chosenTargets()), len(f.targets)))
	})
	switch {
	case f.tableLoading:
		smallText(tr("Loading..."))
	case f.tableFailure != "":
		backupProblem(f.tableFailure)
	default:
		f.tables.declare("Filter tables (comma-separated or /regex/)...", 160, objectIcons[tableKind].icon, objectIcons[tableKind].color)
	}
	if len(f.missing) == 0 {
		return
	}
	backupProblem("Some selected tables are missing or unavailable. Refresh or remove these selections.")
	for _, table := range f.missing {
		ui.Key(table.label())
		if plainLink(table.label() + " · " + tr("Remove")).Clicked() {
			ui.After(func() {
				f.missing = slices.DeleteFunc(f.missing, func(t backupTable) bool { return t == table })
			})
		}
	}
}
