package main

import (
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// routineParameter is a parameter of a procedure with what the user gives for it.
type routineParameter struct {
	Name       string `json:"name"`
	Type       string `json:"dataType"`
	Mode       string `json:"mode"` // IN, OUT or INOUT
	HasDefault bool   `json:"hasDefault"`
	Value      string `json:"value"`
	Null       bool   `json:"useNull"`
	Default    bool   `json:"useDefault"`
}

func (p *routineParameter) takesValue() bool { return p.Mode != "OUT" }

// routineDialog asks for the parameters of a procedure before it runs. It follows
// ProcedureExecutionDialog.vue.
type routineDialog struct {
	open       bool
	object     objectRequest
	loading    bool
	failure    string
	loads      int // tells the reply of the last load from one it replaced
	parameters []routineParameter
	written    []routineParameter // what sql was made of
	generated  string
	sql        string // as the user may have changed it
}

// callsRoutines reports whether the core writes the call of a procedure for the type.
func callsRoutines(databaseType string) bool {
	return slices.Contains([]string{"postgres", "kingbase", "highgo", "uxdb", "vastbase", "mysql", "sqlserver", "oracle", "oceanbase-oracle", "dameng"}, databaseType)
}

func (w *workspace) executeRoutine(object objectRequest) {
	d := &w.routine
	*d = routineDialog{open: true, object: object, loading: true, loads: d.loads + 1}
	load := d.loads
	d.write(w)
	w.background.run(func() func() {
		var parameters []routineParameter
		err := w.core.call("routine.parameters", object, &parameters)
		return func() {
			if d.loads != load {
				return
			}
			d.loading = false
			if err != nil {
				d.failure = err.Error()
				return
			}
			for i := range parameters {
				parameters[i].Default = parameters[i].HasDefault
			}
			d.parameters = parameters
			d.write(w)
		}
	})
}

// write makes the call of what was filled in. SQL the user has changed stays.
func (d *routineDialog) write(w *workspace) {
	var sql string
	d.written = slices.Clone(d.parameters)
	err := w.core.call("routine.call", struct { // reads nothing from the server
		objectRequest
		Parameters []routineParameter `json:"parameters"`
	}{d.object, append([]routineParameter{}, d.parameters...)}, &sql)
	if err != nil {
		w.report(err)
		return
	}
	if d.sql == d.generated {
		d.sql = sql
	}
	d.generated = sql
}

func (d *routineDialog) declare(w *workspace) {
	if !d.open {
		return
	}
	if !slices.Equal(d.parameters, d.written) {
		d.write(w)
	}
	cancelID := dialogPart("routine", "cancel")
	cancel, edit, execute := false, false, false
	focus := cancelID
	dismissed, closed := dialog{title: tr("Execute Procedure"), width: 780, focus: focus}.declare(func() {
		ui.Scroll().FillWidth().MaxHeight(520).Children(func() {
			ui.Column().FillWidth().Gap(16).PadRight(4).Children(func() {
				d.declareSubject()
				switch {
				case d.loading:
					routineNote("Loading parameters...", true)
				case d.failure != "":
					ui.Column().FillWidth().PadX(12).PadY(8).Gap(4).Radius(8).Border(1, warning.WithAlpha(0.4)).Background(warning.WithAlpha(0.1)).Children(func() {
						ui.Wrap(tr("Could not load parameter metadata. You can still edit the SQL below and execute it.")).FontSize(14).LineHeight(20).Color(ink).FillWidth()
						ui.Wrap(d.failure).FontSize(12).Mono().Color(ink).FillWidth()
					})
				case len(d.parameters) == 0:
					routineNote("No parameters were found. The current SQL will be executed as shown.", false)
				default:
					d.declareParameters()
				}
				ui.Column().FillWidth().Gap(8).Children(func() {
					ui.Row().FillWidth().Height(16).Items(ui.Center).Children(func() {
						ui.Text(tr("SQL Preview")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
						ui.Spacer()
						if d.sql != d.generated && sourceButton("Reset SQL", true).Clicked() {
							d.sql = d.generated
						}
					})
					ui.TextArea(&d.sql, tr("SQL Preview"), "").FillWidth().Height(112).FontSize(12).Mono().Radius(8)
				})
			})
		})
	}, func() {
		ready := d.sql != "" && !d.loading
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		edit = enabled(textButton(tr("Open in Editor"), outlineButton, nil), ready).Clicked()
		execute = enabled(textButton(tr("Execute Procedure"), primaryButton, nil), ready).Clicked()
	})
	if cancel || edit || execute || dismissed || closed {
		d.open = false
	}
	if edit || execute {
		object, sql := d.object, d.sql
		ui.After(func() {
			tab := w.openQuery(trf("Execute - %s", object.Name), object.target, sql)
			if execute {
				tab.editor.safety.ask(tab, tab.at, sql, func() { tab.execute(sql) })
			}
		})
	}
}

func routineNote(text string, busy bool) {
	ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Radius(8).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Items(ui.Center).Children(func() {
		if busy {
			ui.Spinner().Size(16, 16)
		}
		ui.Text(tr(text)).FontSize(14).LineHeight(20).Color(mutedInk)
	})
}

func (d *routineDialog) declareSubject() {
	ui.Row().FillWidth().Gap(8).Items(ui.Start).Children(func() {
		ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
			ui.Text(trf("Execute procedure %q? You can fill or adjust parameter values first.", d.object.Name)).FontSize(14).LineHeight(20).Color(mutedInk).Ellipsis()
			ui.Text(d.object.name()).FontSize(12).LineHeight(16).Mono().Color(mutedInk).Ellipsis()
		})
		in, out := 0, 0
		for i := range d.parameters {
			if d.parameters[i].takesValue() {
				in++
			} else {
				out++
			}
		}
		if in > 0 {
			outlineBadge(trf("%d input parameters", in))
		}
		if out > 0 {
			outlineBadge(trf("%d output parameters", out))
		}
	})
}

func outlineBadge(text string) {
	ui.Row().Height(20).Shrink(0).PadX(8).Radius(10).Border(1, hairline).Items(ui.Center).Children(func() {
		ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
	})
}

func (d *routineDialog) declareParameters() {
	// The columns of the web client's grid at the width of the dialog.
	widths := []float32{147, 123, 72, 184, 64, 86}
	line := func(cells ...func()) ui.Box {
		return ui.Row().FillWidth().PadX(12).Gap(8).Items(ui.Center).Children(func() {
			for i, cell := range cells {
				ui.KeyInt(i)
				ui.Row().Width(widths[i]).Shrink(0).Items(ui.Center).Children(cell)
			}
		})
	}
	text := func(value string, size, weight float32, color gfx.Color) func() {
		return func() { ui.Text(value).FontSize(size).Weight(weight).Color(color).Ellipsis().EllipsisTooltip(true) }
	}
	heading := func(value string) func() { return text(tr(value), 12, gfx.WeightMedium, mutedInk) }
	ui.Column().FillWidth().Radius(8).Border(1, hairline).Background(paper).PadBottom(1).Clip().Children(func() {
		line(heading("Name"), heading("Type"), heading("Mode"), heading("Value"), heading("NULL"), func() {
			heading("DEFAULT")()
			ui.Icon(lucide.CircleQuestionMark).Size(14, 14).Color(mutedInk).MarginLeft(4).
				Hit(ui.ID(), tr("DEFAULT")).Tooltip(tr("When DEFAULT is checked, DBX omits that argument so the database uses the procedure default."))
		}).Height(33).Background(muted)
		for i := range d.parameters {
			p := &d.parameters[i]
			ui.KeyInt(i)
			row := line(text(p.Name, 14, gfx.WeightMedium, ink), text(p.Type, 14, 0, mutedInk), text(p.Mode, 12, 0, mutedInk), func() {
				hint := "Enter value"
				if !p.takesValue() {
					hint = "Output only"
				}
				ui.TextField(&p.Value, p.Name, tr(hint)).FillWidth().Height(32).Mono().Disabled(!p.takesValue() || p.Null || p.Default)
			}, func() {
				ui.Checkbox(&p.Null, "").Label(trf("NULL for %s", p.Name)).Size(16, 16).Disabled(!p.takesValue() || p.Default)
			}, func() {
				ui.Checkbox(&p.Default, "").Label(trf("DEFAULT for %s", p.Name)).Size(16, 16).Disabled(!p.takesValue() || !p.HasDefault || p.Null)
			})
			row.Height(49)
			row.Draw(func(d *ui.DrawContext) {
				d.Canvas.Fill(gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: d.Rect.Width, Height: 1}, hairline)
			})
		}
	})
}
