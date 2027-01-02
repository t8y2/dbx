package main

import (
	"cmp"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// adminForms are the dialogs that create and change databases and what is in them besides
// tables.
type adminForms struct {
	name       nameForm
	comment    commentForm
	database   databaseForm
	plan       planDialog
	extensions extensionDialog
	details    detailsDialog
	sequence   sequenceDialog
	role       roleForm
	password   passwordForm
	grants     grantsForm
	limits     limitsForm
	encoding   encodingForm
}

func (f *adminForms) declare(w *workspace) {
	f.name.declare()
	f.comment.declare(w)
	f.database.declare(w)
	f.extensions.declare(w)
	f.details.declare()
	f.sequence.declare(w)
	f.role.declare(w)
	f.password.declare(w)
	f.grants.declare(w)
	f.limits.declare(w)
	f.encoding.declare(w)
	f.plan.declare(w) // over the form it is for
}

// nameForm asks for one name.
type nameForm struct {
	open                bool
	title, hint, action string
	width               float32
	subject             string // what is named, after the title
	about               string // what the name is for
	optional            bool   // it can be empty
	before              string // the name it has now
	value               string
	failure             string
	submit              func(name string)
}

func (f *nameForm) declare() {
	if !f.open {
		return
	}
	ui.Key("name form")
	cancel, agreed := false, false
	name := strings.TrimSpace(f.value)
	title := tr(f.title)
	if f.subject != "" {
		title += " · " + f.subject
	}
	ready := f.optional || name != "" && name != f.before
	dismissed, closed := dialog{title: title, width: f.width, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			agreed = ui.TextField(&f.value, tr(f.hint), tr(f.hint), ui.SelectAllOnFocus()).FillWidth().Height(32).AutoFocus().Submitted()
			if f.about != "" {
				ui.Wrap(tr(f.about)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
			}
			if f.failure != "" {
				ui.Wrap(f.failure).FontSize(14).LineHeight(20).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		agreed = enabled(textButton(tr(f.action), primaryButton, nil), ready).Clicked() || agreed
	})
	switch {
	case agreed && ready:
		ui.After(func() { f.submit(name) })
	case cancel || dismissed || closed:
		f.open = false
	}
}

// commentForm edits the comment of a database or a schema and shows the statement.
type commentForm struct {
	open         bool
	title, label string
	hint         string
	width        float32
	at           target
	change       adminChange
	name         string
	value        string
	written      string // the comment sql is for
	writes       int
	sql          string
	preview      sqlPreview
	message      string
	saved        func()
}

func (f *commentForm) show(w *workspace, form commentForm) {
	form.open, form.writes = true, f.writes
	*f = form
	f.write(w)
}

func (f *commentForm) write(w *workspace) {
	f.writes++
	write, value := f.writes, f.value
	f.written = value
	w.background.run(func() func() {
		sql, err := w.core.adminStatement(f.at, f.change, f.name, value)
		return func() {
			if f.writes != write {
				return
			}
			if err != nil {
				w.report(err)
				return
			}
			f.sql = sql
			f.preview.show(dialectFor(w.databaseType(f.at)), sql)
		}
	})
}

func (f *commentForm) declare(w *workspace) {
	if !f.open {
		return
	}
	if f.value != f.written {
		f.write(w)
	}
	ui.Key("comment form")
	cancel, agreed := false, false
	dismissed, closed := dialog{title: f.title, width: f.width, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Column().FillWidth().Gap(6).Children(func() {
				if f.label != "" {
					formLabel(f.label)
				}
				ui.TextArea(&f.value, f.title, tr(f.hint)).FillWidth().Height(112).FontSize(14).Radius(6).AutoFocus()
			})
			if f.sql != "" {
				f.preview.declareText(true, 112)
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		agreed = enabled(textButton(tr("Execute"), primaryButton, nil), f.sql != "" && f.value == f.written).Clicked()
	})
	switch {
	case agreed:
		ui.After(func() {
			w.runChange(changeQuestion{at: f.at, source: fromSidebar, subject: f.name, statements: []string{f.sql}, done: w.changed(f.message, func() {
				f.open = false
				f.saved()
			})})
		})
	case cancel || dismissed || closed:
		f.open = false
	}
}

func formLabel(text string) {
	ui.Text(tr(text)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
}

// databaseForm asks what a new database is like. Its statements are shown before they run.
type databaseForm struct {
	open      bool
	at        target // the connection
	name      string
	encoding  string
	charsets  tableChoices // of the MySQL family
	collation string
	loading   bool
	loads     int
	roles     []roleID
	chosen    map[roleID]bool
}

// takesCharset reports whether a new database of a connection can be told how it stores
// text, as supportsCreateDatabaseCharset has it.
func takesCharset(c *connection) bool {
	return slices.Contains([]string{"mysql", "doris", "starrocks", "goldendb"}, c.DatabaseType) ||
		slices.Contains([]string{"mysql", "mariadb", "tidb", "oceanbase", "doris", "starrocks", "custom_mysql"}, strings.ToLower(c.DriverProfile))
}

// createDatabase asks for a new database on a connection.
func (w *workspace) createDatabase(connectionID string) {
	f := &w.admin.database
	*f = databaseForm{open: true, at: target{ConnectionID: connectionID}, loads: f.loads + 1, chosen: map[roleID]bool{}}
	load := f.loads
	connection := w.connection(connectionID)
	if connection == nil {
		return
	}
	if takesCharset(connection) {
		f.encoding, f.collation = "utf8mb4", "utf8mb4_unicode_ci"
		f.loadCharsets(w)
	}
	if !hasUserEntry(w.effectiveType(f.at)) {
		return // its users are not managed here
	}
	f.loading = true
	w.background.run(func() func() {
		roles, err := w.core.roles(connectionID)
		return func() {
			if f.loads != load {
				return
			}
			f.loading = false
			if err != nil {
				w.toaster.Show(trf("Could not load users: %s", err.Error()), "", ui.ToastError)
			}
			for _, role := range roles {
				f.roles = append(f.roles, role.roleID)
			}
		}
	})
}

// loadCharsets reads what the server can write text in.
func (f *databaseForm) loadCharsets(w *workspace) {
	load, at := f.loads, f.at
	w.background.run(func() func() {
		var choices tableChoices
		err := w.core.call("admin.charsets", at, &choices)
		return func() {
			if f.loads != load {
				return
			}
			if err != nil {
				w.reportOperation(err)
				return
			}
			f.charsets = choices
			if names := choices.charsets(); len(names) > 0 && !slices.Contains(names, f.encoding) {
				f.chooseCharset(names[0])
			}
		}
	})
}

// chooseCharset keeps the collation if the character set has it, and else takes its default.
func (f *databaseForm) chooseCharset(name string) {
	f.encoding = name
	if collations := f.charsets.collations(name); !slices.Contains(collations, f.collation) {
		f.collation = ""
		if len(collations) > 0 {
			f.collation = collations[0]
		}
	}
}

func (f *databaseForm) declareCharsets() {
	ui.Column().FillWidth().Gap(8).Children(func() {
		ui.Column().FillWidth().Gap(6).Children(func() {
			formLabel("Character set")
			chosen := f.encoding
			names := f.charsets.charsets()
			if len(names) == 0 { // they are still being read
				names = []string{chosen}
			}
			ui.Select(&chosen, names, func(name string) string { return name }).Label(tr("Character set")).FillWidth().Height(36)
			if chosen != f.encoding {
				f.chooseCharset(chosen)
			}
		})
		collations := f.charsets.collations(f.encoding)
		if len(collations) == 0 {
			return
		}
		// A server can lack the one that is chosen at first, which stays as the web client has it.
		if f.collation != "" && !slices.Contains(collations, f.collation) {
			collations = append([]string{f.collation}, collations...)
		}
		ui.Column().FillWidth().Gap(6).Children(func() {
			formLabel("Collation")
			ui.Select(&f.collation, collations, func(name string) string { return name }).Label(tr("Collation")).FillWidth().Height(36)
		})
	})
}

func (f *databaseForm) declare(w *workspace) {
	if !f.open {
		return
	}
	ui.Key("database form")
	cancel, agreed := false, false
	name := strings.TrimSpace(f.name)
	dismissed, closed := dialog{title: tr("Create Database"), width: 400, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			agreed = ui.TextField(&f.name, tr("Database name"), tr("Database name")).FillWidth().Height(32).AutoFocus().Submitted()
			if w.databaseType(f.at) == "postgres" {
				ui.Column().FillWidth().Gap(6).Children(func() {
					formLabel("Character set")
					ui.Select(&f.encoding, databaseEncodings, func(encoding string) string {
						if encoding == "" {
							return tr("Default")
						}
						return encoding
					}).Label(tr("Character set")).FillWidth().Height(36)
					ui.Wrap(tr("An explicit encoding uses template0 and must be compatible with its locale.")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
				})
			}
			if c := w.connection(f.at.ConnectionID); c != nil && takesCharset(c) {
				f.declareCharsets()
			}
			if f.loading || len(f.roles) > 0 {
				f.declareRoles()
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		agreed = enabled(textButton(tr("Preview SQL"), primaryButton, nil), name != "").Clicked() || agreed
	})
	switch {
	case agreed && name != "":
		ui.After(func() { f.preview(w, name) })
	case cancel || dismissed || closed:
		f.open = false
	}
}

func (f *databaseForm) declareRoles() {
	ui.Column().FillWidth().Gap(8).Children(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
				formLabel("Grant access to users")
				ui.Wrap(tr("Selected users receive full native access after the database is created.")).FontSize(11).LineHeight(16).Color(mutedInk).FillWidth()
			})
			ui.Text(trf("%d selected", len(f.selected()))).FontSize(11).Color(mutedInk)
		})
		ui.Column().FillWidth().Radius(6).Border(1, hairline).Clip().Children(func() {
			if f.loading {
				ui.Row().FillWidth().Pad(12).Gap(8).Items(ui.Center).Children(func() {
					ui.Spinner().Size(14, 14)
					ui.Text(tr("Loading users...")).FontSize(12).Color(mutedInk)
				})
				return
			}
			ui.Scroll().FillWidth().MaxHeight(158).Children(func() {
				for i, role := range f.roles {
					ui.Key(role.label())
					row := ui.ButtonBase(role.label()).FillWidth().Height(33).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Justify(ui.Start).
						Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.5)))
					if i < len(f.roles)-1 {
						row.DrawOver(drawLowerEdge)
					}
					row.Children(func() {
						userMark(f.chosen[role])
						ui.Text(role.label()).FontSize(12).Color(ink).Ellipsis()
					})
					if row.Clicked() {
						f.chosen[role] = !f.chosen[role]
					}
				}
			})
		})
	})
}

func (f *databaseForm) selected() []roleID {
	return slices.DeleteFunc(slices.Clone(f.roles), func(role roleID) bool { return !f.chosen[role] })
}

func (f *databaseForm) preview(w *workspace, name string) {
	form, chosen := *f, f.selected()
	roles := make([]string, len(chosen)) // PostgreSQL has no hosts
	for i, role := range chosen {
		roles[i] = role.Name
	}
	w.background.run(func() func() {
		var plan statementPlan
		err := w.core.call("admin.planDatabase", struct {
			target
			Name      string   `json:"name"`
			Encoding  string   `json:"encoding"`
			Collation string   `json:"collation,omitempty"`
			Roles     []string `json:"roles"`
			Accounts  []roleID `json:"accounts,omitempty"`
		}{form.at, name, form.encoding, form.collation, roles, chosen}, &plan)
		return func() {
			if err != nil {
				w.reportOperation(err)
				return
			}
			f.open = false
			w.admin.plan.show(w, planDialog{
				at: form.at, source: fromSidebar, title: "Create Database SQL Preview", action: "Create and Grant", fixed: 0.48, plan: plan, subject: name,
				done: func(results []stepResult) {
					message, kind := trf(`Database "%s" created`, name), ui.ToastDefault
					switch created, failed := planOutcome(results); {
					case !created:
						message, kind = trf(`Database "%s" could not be created`, name), ui.ToastError
					case failed:
						message, kind = trf(`Database "%s" was created, but some grants failed`, name), ui.ToastWarning
					}
					w.toaster.Show(message, "", kind)
					w.databasesChanged(form.at.ConnectionID)
				},
			})
		}
	})
}

// planOutcome tells whether the first step was done, and whether any failed.
func planOutcome(results []stepResult) (first, failed bool) {
	return results[0].state == stepDone, slices.ContainsFunc(results, func(result stepResult) bool { return result.state != stepDone })
}

// planDialog shows statements that belong together, runs them and tells how each went.
type planDialog struct {
	open          bool
	at            target
	source        string
	title, action string
	subject       string // for the history
	secret        string // a password in the statements, which stay out of the history then
	plan          statementPlan
	note          string // above the statements
	danger        bool
	brief         bool // one short statement in a small dialog
	// The height of the SQL as a part of the window's, for a dialog of the web client that
	// does not follow its text.
	fixed   float32
	width   float32 // 720 when not told
	quiet   bool    // closes once a single statement was run instead of telling how it went
	preview sqlPreview
	busy    bool
	results []stepResult
	done    func(results []stepResult)
}

func (p *planDialog) show(w *workspace, dialog planDialog) {
	dialog.open = true
	*p = dialog
	p.preview.show(dialectFor(w.databaseType(p.at)), p.plan.SQL)
}

func (p *planDialog) run(w *workspace) {
	w.guardChange(p.at, p.source, p.plan.SQL, func() {
		p.busy = true
		plan, at, subject, secret := p.plan, p.at, p.subject, p.secret
		if secret != "" {
			subject = ""
		}
		w.background.run(func() func() {
			results := plan.run(func(step planStep) error {
				at.Database = step.Database
				return w.core.runStatement(at, step.SQL, subject)
			})
			for i := range results {
				results[i].message = withoutSecret(results[i].message, secret)
			}
			return func() {
				w.historyChanged()
				w.metadata.forget(at.ConnectionID)
				p.busy = false
				if p.quiet {
					p.open = results[0].state != stepDone // it can be tried again
				} else {
					p.results = results
				}
				p.done(results)
			}
		})
	})
}

func (p *planDialog) declare(w *workspace) {
	if !p.open {
		return
	}
	cancelID := dialogPart("plan", "cancel")
	cancel, agreed := false, false
	height := w.height * cmp.Or(p.fixed, 0.48)
	if p.results != nil {
		height = (w.height*0.7 - 12) / 2
	}
	question := dialog{name: "plan", title: tr(p.title), width: cmp.Or(p.width, 720), focus: cancelID}
	if p.brief {
		question.width, height = 520, 96
	}
	action := primaryButton
	if p.danger {
		question.icon, question.tint, action = &lucide.TriangleAlert, danger, dangerButton
	}
	dismissed, closed := question.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			if p.note != "" {
				ui.Wrap(p.note).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			}
			if p.fixed > 0 {
				p.preview.declareBox(true, height)
			} else {
				p.preview.declareText(true, height)
			}
			if p.results != nil {
				p.declareResults(height)
			}
		})
	}, func() {
		ui.Spacer()
		if p.results != nil {
			cancel = textButton(tr("Close"), primaryButton, nil).Hit(cancelID, tr("Close")).Clicked()
			return
		}
		cancel = enabled(textButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")), !p.busy).Clicked()
		agreed = enabled(textButton(tr(p.action), action, nil), !p.busy).Clicked()
	})
	switch {
	case agreed:
		ui.After(func() { p.run(w) })
	case (cancel || dismissed || closed) && !p.busy:
		p.open = false
	}
}

func (p *planDialog) declareResults(height float32) {
	ui.Column().FillWidth().Height(height).Radius(6).Border(1, hairline).Clip().Children(func() {
		ui.Scroll().Fill().Children(func() {
			ui.Column().FillWidth().Pad(12).Gap(8).Children(func() {
				for i, result := range p.results {
					ui.KeyInt(i)
					ui.Row().FillWidth().Gap(8).Items(ui.Start).Children(func() {
						ui.Row().Size(14, 16).Shrink(0).Center().Children(func() {
							switch result.state {
							case stepDone:
								ui.Icon(lucide.Check).Size(14, 14).Color(succeededFill)
							case stepFailed:
								ui.Icon(lucide.TriangleAlert).Size(14, 14).Color(danger)
							default:
								ui.Row().Size(8, 8).Radius(4).Background(mutedInk)
							}
						})
						ui.Column().Basis(0).Grow(1).Gap(2).Children(func() {
							ui.Wrap(p.plan.Steps[i].label()).FontSize(12).LineHeight(16).Color(ink).FillWidth()
							if result.message != "" {
								ui.Wrap(result.message).FontSize(12).LineHeight(16).Color(danger).FillWidth()
							} else if result.state == stepSkipped {
								ui.Wrap(tr("Skipped because a required previous step failed.")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
							}
						})
					})
				}
			})
		})
	})
}

// fill shows the SQL alone in the space there is.
func (p *sqlPreview) fill(background gfx.Color, lineHeight float32) {
	p.style = codeStyle
	p.style.ScrollPastEnd, p.style.GutterBorder, p.style.CurrentLine, p.style.TextInset = false, ui.Color{}, ui.Color{}, 0
	p.style.LineHeight, p.style.Background = lineHeight, background
	ui.Column().FillWidth().Basis(0).Grow(1).Pad(12).Children(func() {
		codeeditor.View("SQL", p.view).Fill()
	})
}

// userMark ticks a user of the new database. The web client draws these itself, fainter and
// rounder than its check boxes.
func userMark(on bool) {
	box := ui.Row().Size(14, 14).Shrink(0).Radius(6).Border(1, hairline).Center()
	if on {
		box.Border(1, primaryInk).Background(primaryInk)
	}
	box.Children(func() {
		if on {
			ui.Icon(lucide.Check).Size(10, 10).Color(onPrimary)
		}
	})
}
