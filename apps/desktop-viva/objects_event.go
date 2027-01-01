package main

import (
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mysqlEvent is an event of MySQL as the core reads it and writes its statement.
type mysqlEvent struct {
	Name      string `json:"name"`
	Once      bool   `json:"once"` // it runs one time at ExecuteAt, and otherwise every Interval
	ExecuteAt string `json:"executeAt"`
	Interval  string `json:"interval"`
	Unit      string `json:"unit"`
	Starts    string `json:"starts"`
	Ends      string `json:"ends"`
	Preserve  bool   `json:"preserve"` // it stays after it has run for the last time
	Enabled   bool   `json:"enabled"`
	Comment   string `json:"comment"`
	Body      string `json:"body"`
}

type eventTab uint8

const (
	eventDefinition eventTab = iota
	eventSchedule
	eventComment
	eventStatement
)

var (
	eventTabs  = []eventTab{eventDefinition, eventSchedule, eventComment, eventStatement}
	eventUnits = []string{"SECOND", "MINUTE", "HOUR", "DAY", "WEEK", "MONTH", "QUARTER", "YEAR"}
)

// eventEditor makes and changes an event of MySQL. It takes the place of the list of the
// object browser. It follows MySqlEventEditor.vue.
type eventEditor struct {
	page     *objectsPage
	open     bool
	name     string // the event it is about, or "" for a new one
	readOnly bool
	tab      eventTab
	stored   mysqlEvent
	draft    mysqlEvent
	at       [3]mqMoment // when it runs, starts and ends, as the pickers have it
	loading  bool
	saving   bool
	failure  string // why it could not be read, or saved
	loads    int    // tells the reply of the last load from one it replaced

	written mysqlEvent // what sql is for
	writes  int
	sql     string
	refused string // why there is no statement
	preview sqlPreview
	discard resultDialog // before changes are lost
}

// openEvent shows an event of a database in the object browser, or a new one without a name.
func (w *workspace) openEvent(at target, name string, readOnly bool) {
	page := w.openObjects(at, eventKind)
	if page.event.changed() {
		page.event.leave(func() { page.event.show(name, readOnly) })
		return
	}
	page.event.show(name, readOnly)
}

func (e *eventEditor) show(name string, readOnly bool) {
	*e = eventEditor{page: e.page, open: true, name: name, readOnly: readOnly, loads: e.loads + 1, writes: e.writes + 1}
	for i := range e.at {
		e.at[i] = newMqMoment()
	}
	if name == "" {
		e.take(mysqlEvent{Interval: "1", Unit: "DAY", Preserve: true, Enabled: true})
		return
	}
	e.load()
}

func (e *eventEditor) load() {
	e.loads++
	e.loading, e.failure = true, ""
	load, w, request := e.loads, e.page.workspace, objectRequest{target: e.page.at, Name: e.name, Kind: eventKind}
	w.background.run(func() func() {
		var event mysqlEvent
		err := w.core.call("events.read", request, &event)
		return func() {
			if e.loads != load {
				return
			}
			e.loading = false
			if err != nil {
				e.failure = err.Error()
				return
			}
			e.take(event)
		}
	})
}

func (e *eventEditor) take(event mysqlEvent) {
	e.stored, e.draft = event, event
	for i, text := range []string{event.ExecuteAt, event.Starts, event.Ends} {
		e.at[i].clear()
		if at, err := time.ParseInLocation(time.DateTime, text, time.Local); err == nil {
			e.at[i].set(at)
		}
	}
}

func (e *eventEditor) changed() bool {
	return e.open && !e.readOnly && e.draft != e.stored
}

// takeMoments takes up what the pickers have.
func (e *eventEditor) takeMoments() {
	for i, text := range []*string{&e.draft.ExecuteAt, &e.draft.Starts, &e.draft.Ends} {
		ms, set := e.at[i].value()
		switch before, err := time.ParseInLocation(time.DateTime, *text, time.Local); {
		case !set:
			*text = ""
		case err != nil || before.UnixMilli() != ms: // what the server wrote stays otherwise
			*text = time.UnixMilli(ms).Format(time.DateTime)
		}
	}
}

// follow writes the statement again after a change.
func (e *eventEditor) follow() {
	e.takeMoments()
	if e.written == e.draft {
		return
	}
	e.writes++
	e.written = e.draft
	write, event, w := e.writes, e.draft, e.page.workspace
	w.background.run(func() func() {
		var sql string
		err := w.core.call("events.statement", struct {
			Event  mysqlEvent `json:"event"`
			Create bool       `json:"create"`
		}{event, e.name == ""}, &sql)
		return func() {
			if e.writes != write {
				return
			}
			e.sql, e.refused = sql, ""
			if err != nil {
				e.refused = err.Error()
			}
			e.preview.show(dialectFor("mysql"), sql)
		}
	})
}

// save runs the statement, and shows the event as it is then.
func (e *eventEditor) save(done func(saved bool)) {
	if e.saving || e.sql == "" || e.written != e.draft {
		if done != nil {
			done(false)
		}
		return
	}
	w, page, event, load := e.page.workspace, e.page, e.draft, e.loads
	e.failure = ""
	w.runChange(changeQuestion{at: page.at, source: fromEvents, subject: event.Name, statements: []string{e.sql}, done: func(outcome []error) {
		err := outcome[0]
		if err == nil {
			w.toast(tr("Source saved"))
			page.load()
			w.sidebar.schemaChanged(page.at)
		}
		if e.loads == load {
			if err != nil {
				e.failure = err.Error()
			} else {
				e.name, e.stored = event.Name, event
				e.written = mysqlEvent{} // it is changed from now on
			}
		}
		if done != nil {
			done(err == nil)
		}
	}})
}

// leave closes the editor and calls then, asking first when that loses changes.
func (e *eventEditor) leave(then func()) {
	closes := func() {
		*e = eventEditor{page: e.page, loads: e.loads + 1, writes: e.writes + 1}
		if then != nil {
			then()
		}
	}
	if !e.changed() {
		closes()
		return
	}
	e.discard = resultDialog{
		open: true, title: "Unsaved changes", action: "Discard", proceed: closes,
		message: trf("\"%s\" has unsaved changes that will be lost.", e.draft.Name),
	}
}

func (e *eventEditor) declare() {
	ui.Key("event editor")
	if !e.loading {
		e.follow()
	}
	ui.Column().Fill().Pad(16).Gap(12).Children(func() {
		ui.Row().FillWidth().Height(32).Shrink(0).PadBottom(8).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
			ui.Icon(lucide.Clock).Size(16, 16).Color(orange400)
			ui.Text(tr("MySQL Event")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
			ui.Spacer()
			if browserButton("Cancel", lucide.X, ink).Clicked() {
				ui.After(func() { e.leave(nil) })
			}
		})
		if e.loading {
			declareNotice(tr("Loading..."), mutedInk, true)
			return
		}
		if e.stored == (mysqlEvent{}) { // it could not be read
			declareNotice(e.failure, danger, false)
			return
		}
		e.declareTabs()
		ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
			ui.Column().FillWidth().PadX(2).PadY(2).Gap(12).Children(func() {
				ui.KeyInt(int(e.tab))
				switch e.tab {
				case eventDefinition:
					e.declareDefinition()
				case eventSchedule:
					e.declareSchedule()
				case eventComment:
					e.field("Comment", func() {
						ui.TextField(&e.draft.Comment, tr("Comment"), tr("Optional comment")).FillWidth().Height(32).FontSize(12).Disabled(e.readOnly)
					})
				default:
					e.field("SQL preview", func() {
						if e.sql != "" {
							e.preview.declareText(true, max(e.page.workspace.height-360, 160))
						}
					})
				}
			})
		})
		for _, text := range []string{e.failure, e.refused} {
			if text != "" {
				ui.Wrap(text).FontSize(12).LineHeight(16).Color(danger).FillWidth()
			}
		}
		ui.Row().FillWidth().Shrink(0).Gap(8).Children(func() {
			ui.Spacer()
			if textButton(tr("Cancel"), outlineButton, nil).Clicked() {
				ui.After(func() { e.leave(nil) })
			}
			ready := e.sql != "" && e.written == e.draft && (e.name == "" || e.changed())
			if !e.readOnly && enabled(textButton(tr("Save"), primaryButton, &lucide.Check), ready).Clicked() {
				ui.After(func() { e.save(nil) })
			}
		})
	})
	e.discard.declare()
}

func (e *eventEditor) declareTabs() {
	ui.Row().FillWidth().Height(33).Shrink(0).Gap(4).DrawOver(drawLowerEdge).Children(func() {
		for i, name := range []string{"Definition", "Schedule", "Comment", "SQL preview"} {
			ui.KeyInt(i)
			color, chosen := mutedInk, e.tab == eventTabs[i]
			if chosen {
				color = ink
			}
			tab := ui.TabBase(&e.tab, eventTabs[i], tr(name)).FillHeight().PadX(12).Center().Focus(focusLook())
			tab.Children(func() { ui.Text(tr(name)).FontSize(12).Color(color) })
			if chosen {
				tab.DrawOver(func(d *ui.DrawContext) {
					d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y + d.Rect.Height - 2, Width: d.Rect.Width, Height: 2}, primaryInk)
				})
			}
			_ = tab.Changed() // it is written when it is asked for
		}
	})
}

// field is a control with its name above it.
func (e *eventEditor) field(name string, control func()) ui.Box {
	return ui.Column().FillWidth().Gap(4).Children(func() {
		ui.Key(name)
		ui.Text(tr(name)).FontSize(12).LineHeight(16).Color(ink)
		control()
	})
}

func (e *eventEditor) declareDefinition() {
	e.field("Name", func() {
		name := ui.TextField(&e.draft.Name, tr("Name"), "").FillWidth().Height(32).FontSize(12).Disabled(e.readOnly || e.name != "")
		if e.name == "" {
			name.AutoFocus()
		}
	})
	ui.TextArea(&e.draft.Body, tr("Definition"), tr("Event body, e.g. CALL procedure();")).FillWidth().Height(max(e.page.workspace.height-400, 120)).FontSize(12).Mono().Radius(4).Disabled(e.readOnly)
}

func (e *eventEditor) declareSchedule() {
	d := &e.draft
	pair := func(left, right func()) {
		ui.Row().FillWidth().Gap(8).Items(ui.Start).Children(func() {
			for i, side := range []func(){left, right} {
				ui.KeyInt(i)
				ui.Column().Basis(0).Grow(1).MinWidth(0).Children(side)
			}
		})
	}
	choose := func(name string, value *bool, on, off string) { // words of the statement
		e.field(name, func() {
			word := off
			if *value {
				word = on
			}
			if ui.Select(&word, []string{on, off}, nil).Label(tr(name)).FillWidth().Height(32).FontSize(12).Disabled(e.readOnly).Changed() {
				*value = word == on
			}
		})
	}
	moment := func(i int, name string) {
		e.field(name, func() {
			ui.Row().Gap(6).Items(ui.Center).Children(func() {
				e.at[i].declare(name, e.readOnly)
				if !e.at[i].empty() && !e.readOnly && browserButton("Clear", lucide.X, mutedInk).Clicked() {
					e.at[i].clear()
				}
			})
		})
	}
	pair(func() {
		every := !d.Once
		choose("Schedule", &every, "EVERY", "AT")
		d.Once = !every
	}, func() {
		if !d.Once {
			e.field("Interval unit", func() {
				ui.Select(&d.Unit, withChoice(eventUnits, d.Unit), nil).Label(tr("Interval unit")).FillWidth().Height(32).FontSize(12).Disabled(e.readOnly)
			})
		}
	})
	if d.Once {
		moment(0, "Execute at")
	} else {
		e.field("Interval value", func() {
			ui.TextField(&d.Interval, tr("Interval value"), "1").FillWidth().Height(32).FontSize(12).Disabled(e.readOnly)
		})
		pair(func() { moment(1, "Starts") }, func() { moment(2, "Ends") })
	}
	pair(func() { choose("Completion", &d.Preserve, "PRESERVE", "NOT PRESERVE") }, func() { choose("Status", &d.Enabled, "ENABLE", "DISABLE") })
}
