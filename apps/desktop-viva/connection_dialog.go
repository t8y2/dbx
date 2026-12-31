package main

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// connectionDialog adds and edits connections of the types this client knows.
type connectionDialog struct {
	open    bool
	editing bool // a saved connection, whose type is given
	picking bool // the type of a new one is being chosen
	kind    *connectionKind
	draft   connectionDraft
	port    string
	reveal  bool // the password is shown

	task    int // tells the reply of the last test or save from one it replaced
	testing bool
	saving  bool
	passed  string // what the last test said
	failure string // the last error
	explain bool   // the error is shown in full

	deleting *connection // asked about
}

// newConnection opens the dialog on the choice of a type.
func (w *workspace) newConnection() {
	w.dialog = connectionDialog{open: true, picking: true, task: w.dialog.task + 1}
	w.dialog.choose(&connectionKinds[0])
}

// editConnection opens the dialog on a saved connection.
func (w *workspace) editConnection(id string) {
	task := w.dialog.task + 1
	w.background.run(func() func() {
		draft, err := w.core.connectionDraft(id)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			kind := kindOf(draft.DatabaseType)
			if kind == nil {
				w.toaster.Show("This client cannot edit "+draft.DatabaseType+" connections", "", ui.ToastWarning)
				return
			}
			w.dialog = connectionDialog{open: true, editing: true, kind: kind, draft: draft, port: strconv.Itoa(draft.Port), task: task}
		}
	})
}

// deleteConnection asks before it deletes a connection and closes its tabs.
func (w *workspace) deleteConnection(id string) {
	if c := w.connection(id); c != nil {
		asked := *c
		w.dialog.deleting = &asked
	}
}

func (d *connectionDialog) choose(kind *connectionKind) {
	if d.kind != kind {
		d.kind, d.draft = kind, newDraft(kind)
		d.port = strconv.Itoa(kind.port)
		d.forgetTest()
	}
}

func (d *connectionDialog) forgetTest() {
	d.task++
	d.testing, d.passed, d.failure = false, "", ""
}

// entered is the draft with the port as a number.
func (d *connectionDialog) entered() (connectionDraft, error) {
	draft := d.draft
	if !d.kind.isFile() {
		port, err := strconv.ParseUint(strings.TrimSpace(d.port), 10, 16)
		if err != nil {
			return draft, fmt.Errorf("the port must be a number from 0 to 65535")
		}
		draft.Port = int(port)
	}
	return draft.named(), nil
}

func (d *connectionDialog) fail(err error) {
	d.failure, d.explain = err.Error(), true
}

// attempt runs work with the draft and hands its result to done, unless the dialog has
// gone on to something else by then.
func (w *workspace) attempt(work func(connectionDraft) func()) {
	d := &w.dialog
	draft, err := d.entered()
	if err != nil {
		d.fail(err)
		return
	}
	d.forgetTest()
	task := d.task
	w.background.run(func() func() {
		apply := work(draft)
		return func() {
			if d.task == task {
				apply()
			}
		}
	})
}

func (w *workspace) testConnection() {
	d := &w.dialog
	w.attempt(func(draft connectionDraft) func() {
		message, err := w.core.testConnection(draft)
		return func() {
			d.testing = false
			if err != nil {
				d.fail(err)
				return
			}
			d.passed = message
		}
	})
	d.testing = d.failure == ""
}

func (w *workspace) saveConnection() {
	d := &w.dialog
	connect := !d.editing
	w.attempt(func(draft connectionDraft) func() {
		saved, err := w.core.saveConnection(draft)
		return func() {
			d.saving = false
			if err != nil {
				d.fail(err)
				return
			}
			w.putConnection(saved)
			w.dialog = connectionDialog{task: d.task + 1}
			if connect {
				w.connect(saved.ID)
			}
		}
	})
	d.saving = d.failure == ""
}

func (w *workspace) declareConnectionDialog() {
	d := &w.dialog
	if d.deleting != nil {
		w.declareDeleteQuestion()
	}
	if !d.open {
		return
	}
	ui.Key("connection dialog")
	dismissed, closed := false, false
	if d.picking {
		dismissed, closed = d.declarePicker()
	} else {
		dismissed, closed = w.declareConnectionForm()
	}
	switch {
	case closed, dismissed && (d.picking || d.editing):
		w.dialog = connectionDialog{task: d.task + 1}
	case dismissed:
		d.picking = true
		d.forgetTest()
	}
}

func (d *connectionDialog) declarePicker() (dismissed, closed bool) {
	return dialog{title: "New Connection", width: 428}.declare(func() {
		ui.Row().Gap(8).Children(func() {
			for i := range connectionKinds {
				d.declareKind(&connectionKinds[i])
			}
		})
	}, func() {
		brandImage(d.kind.databaseType, 16)
		ui.Text("Selected: " + d.kind.label).FontSize(14).Color(mutedInk)
		ui.Spacer()
		next := textButton("Next", primaryButton, nil)
		next.Children(func() { ui.Icon(lucide.ChevronRight).Size(16, 16).Color(onPrimary) })
		if next.Clicked() {
			d.picking = false
		}
	})
}

func (d *connectionDialog) declareKind(kind *connectionKind) {
	ui.Key(kind.databaseType)
	card := ui.ButtonBase(kind.label).Size(126, 106).Shrink(0).Column().Gap(12).Radius(6).Background(raised).Border(1, hairline).
		Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	if d.kind == kind {
		card.Background(primaryInk.WithAlpha(0.1)).Border(1, primaryInk)
	}
	card.Children(func() {
		ui.Stack().Size(40, 40).Radius(6).Background(muted.WithAlpha(muted.Alpha * 0.6)).Items(ui.Center).Justify(ui.Center).
			Children(func() { brandImage(kind.databaseType, 24) })
		ui.Text(kind.label).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
	})
	if card.Clicked() {
		again := card.DoubleClicked()
		d.choose(kind)
		if again {
			d.picking = false
		}
	}
}

// The colors a connection can have, by the names and values the web client stores, and
// how it shows them.
var connectionColors = []struct {
	name, value string
	shown       gfx.Color
}{
	{"No color", "", gfx.Color{}},
	{"Green", "#22c55e", gfx.RGB(0, 201, 80)},
	{"Yellow", "#eab308", gfx.RGB(240, 177, 0)},
	{"Orange", "#f97316", gfx.RGB(255, 105, 0)},
	{"Red", "#ef4444", gfx.RGB(251, 44, 54)},
	{"Blue", "#3b82f6", gfx.RGB(43, 127, 255)},
	{"Purple", "#a855f7", gfx.RGB(173, 70, 255)},
}

func (w *workspace) declareConnectionForm() (dismissed, closed bool) {
	d := &w.dialog
	title := "New Connection"
	if d.editing {
		title = "Edit Connection"
	}
	return dialog{title: title, width: 660}.declare(func() {
		before := d.draft
		beforePort := d.port
		ui.Column().FillWidth().PadY(8).Gap(16).Children(func() { d.declareFields() })
		if d.draft != before || d.port != beforePort {
			d.forgetTest()
		}
		if d.explain {
			d.declareFailure()
		}
	}, func() {
		if !d.editing && textButton("Previous", outlineButton, &lucide.ArrowLeft).Clicked() {
			d.picking = true
			d.forgetTest()
		}
		result, tint := d.passed, success
		if d.failure != "" {
			result, tint = d.failure, danger
		}
		ui.Row().Basis(0).Grow(1).Children(func() {
			ui.Text(result).FontSize(12).Color(tint).Ellipsis()
		})
		label := "Test"
		if d.testing {
			label = "Testing..."
		}
		incomplete := strings.TrimSpace(d.draft.Host) == ""
		if enabled(textButton(label, outlineButton, nil), !d.testing && !d.saving && !incomplete).Clicked() {
			w.testConnection()
		}
		label = "Save & Connect"
		if d.editing {
			label = "Save"
		}
		if d.saving {
			label = "Loading..."
		}
		if enabled(textButton(label, primaryButton, nil), !d.saving && !incomplete).Clicked() {
			w.saveConnection()
		}
	})
}

// formRow is a label with what it names in the other three quarters of the row.
func formRow(label string, content func()) {
	ui.Row().FillWidth().Gap(16).Items(ui.Center).Children(func() {
		ui.Wrap(label).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Width(103.5).Shrink(0)
		ui.Column().Basis(0).Grow(1).Children(content)
	})
}

func (d *connectionDialog) declareFields() {
	draft, kind := &d.draft, d.kind
	formRow("Name", func() {
		ui.TextField(&draft.Name, "Name", "Connection name, auto-generated if empty").FillWidth().AutoFocus()
	})
	formRow("Type", func() {
		row := ui.Row()
		if !d.editing {
			row = ui.ButtonBase("Type").Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4))).Focus(focusLook())
		}
		row.FillWidth().Height(38).PadX(12).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).
			Children(func() {
				brandImage(kind.databaseType, 16)
				ui.Text(kind.label).FontSize(14).Color(ink)
				ui.Spacer()
				if !d.editing {
					ui.Icon(lucide.Pencil).Size(12, 12).Color(mutedInk)
				}
			})
		if !d.editing && row.Clicked() {
			d.picking = true
			d.forgetTest()
		}
	})
	formRow("Color", func() { d.declareColors() })
	if kind.isFile() {
		formRow("File Path", func() {
			ui.TextField(&draft.Host, "File Path", "/path/to/database.db or :memory:").FillWidth()
			ui.Text("Use :memory: to create an in-memory SQLite or DuckDB database.").FontSize(12).Color(mutedInk).MarginTop(6)
		})
	} else {
		formRow("Host", func() {
			ui.Row().FillWidth().Gap(16).Children(func() {
				ui.TextField(&draft.Host, "Host", "").Basis(0).Grow(2.11)
				ui.TextField(&d.port, "Port", "").Basis(0).Grow(1)
			})
		})
		formRow("User", func() { ui.TextField(&draft.Username, "User", "").FillWidth() })
	}
	label, placeholder := "Password", ""
	if kind.isFile() {
		label, placeholder = "SQLite Encryption Key", "Leave empty for unencrypted SQLite"
	}
	formRow(label, func() {
		field := ui.TextField(&draft.Password, label, placeholder).FillWidth()
		if d.reveal {
			field.Action(lucide.EyeOff, "Hide password")
		} else {
			field.Secure().Action(lucide.Eye, "Show password")
		}
		if field.ActionClicked() {
			d.reveal = !d.reveal
		}
	})
	formRow("", func() {
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			save := ui.Checkbox(&draft.SavePassword, "Save password").Size(16, 16)
			ui.Text("Save password").FontSize(14).Color(ink).LabelFor(save.N().ID)
			hint := "The password is saved, so you won't need to enter it again."
			if !draft.SavePassword {
				hint = "The password is kept only for this session and cleared when you quit the app."
			}
			ui.Row().Hit(ui.ID(), "About saving the password").Tooltip(hint).Children(func() {
				ui.Icon(lucide.CircleQuestionMark).Size(14, 14).Color(mutedInk)
			})
		})
	})
	if !kind.isFile() {
		placeholder = "Optional"
		if kind.defaultDatabase != "" {
			placeholder = "Optional, defaults to " + kind.defaultDatabase
		}
		formRow("Database", func() { ui.TextField(&draft.Database, "Database", placeholder).FillWidth() })
	}
	formRow("Notes", func() {
		ui.TextField(&draft.Note, "Notes", "Do not store passwords in plaintext in notes").FillWidth()
	})
}

func (d *connectionDialog) declareColors() {
	ui.Row().Gap(6).Children(func() {
		known := false
		swatch := func(name, value string, shown gfx.Color) {
			ui.Key(name)
			button := ui.ButtonBase(name).Size(24, 24).Radius(12).Background(shown).Border(1, hairline).Tooltip(name).Focus(focusLook())
			if strings.EqualFold(d.draft.Color, value) {
				known = true
				button.DrawOver(func(c *ui.DrawContext) {
					r := c.Rect
					c.Canvas.RoundedBorder(gfx.Rect{X: r.X - 4, Y: r.Y - 4, Width: r.Width + 8, Height: r.Height + 8}, 16, 2, ring, gfx.Color{})
				})
			}
			if button.Clicked() {
				d.draft.Color = value
			}
		}
		for _, color := range connectionColors {
			swatch(color.name, color.value, color.shown)
		}
		// A color picked in another client stays until one of these replaces it.
		if own, ok := parseColor(d.draft.Color); ok && !known {
			swatch("Custom color", d.draft.Color, own)
		}
	})
}

func (d *connectionDialog) declareFailure() {
	ui.Key("connection failure")
	done := false
	dismissed, closed := dialog{title: "Connection failed", width: 680}.declare(func() {
		ui.Text("Full error message").FontSize(14).Color(mutedInk)
		ui.Scroll().FillWidth().MaxHeight(288).MarginTop(8).Pad(12).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).
			Children(func() {
				ui.Wrap(d.failure).FontSize(12).LineHeight(20).Mono().Color(danger).FillWidth()
			})
	}, func() {
		ui.Spacer()
		if textButton("Copy error", outlineButton, &lucide.Copy).Clicked() {
			_ = ui.SetClipboardText(d.failure)
		}
		done = textButton("Close", primaryButton, nil).Clicked()
	})
	if done || dismissed || closed {
		d.explain = false
	}
}

func (w *workspace) declareDeleteQuestion() {
	asked := w.dialog.deleting
	ui.Key("delete connection")
	ui.Part("cancel")
	cancelID := ui.ID()
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: "Delete Connection", width: 400, focus: cancelID}.declare(func() {
		ui.Wrap(fmt.Sprintf("Are you sure you want to delete %q? This cannot be undone.", asked.Name)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Hit(cancelID, "Cancel").Clicked()
		confirmed = textButton("Delete Connection", dangerButton, nil).Clicked()
	})
	if !cancel && !confirmed && !dismissed && !closed {
		return
	}
	w.dialog.deleting = nil
	if !confirmed {
		return
	}
	w.background.run(func() func() {
		err := w.core.deleteConnection(asked.ID)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			w.forgetConnection(asked.ID)
		}
	})
}

// connectionMenu adds what the connection dialog does to the menu of a connection.
func (w *workspace) connectionMenu(menu *ui.MenuItems, id string) {
	if menu.Item("Edit Connection").Icon(lucide.Pencil).Clicked() {
		w.editConnection(id)
	}
	menu.Separator()
	if menu.Item("Delete Connection").Icon(lucide.Trash2).Destructive().Clicked() {
		w.deleteConnection(id)
	}
}
