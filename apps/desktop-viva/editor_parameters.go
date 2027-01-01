package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// sqlParameter is a placeholder of a statement; see sqlParameters.ts.
type sqlParameter struct {
	Key        string `json:"key"`
	Name       string `json:"name"`
	Syntax     string `json:"syntax"`
	Collection bool   `json:"collection"` // a list, in a foreach of MyBatis
}

type parameterKind string

const (
	stringParameter  parameterKind = "string"
	numberParameter  parameterKind = "number"
	booleanParameter parameterKind = "boolean"
	nullParameter    parameterKind = "null"
	rawParameter     parameterKind = "raw"
)

var parameterKinds = []parameterKind{stringParameter, numberParameter, booleanParameter, nullParameter, rawParameter}

func (kind parameterKind) label() string {
	return tr(map[parameterKind]string{
		stringParameter: "String", numberParameter: "Number", booleanParameter: "Boolean", nullParameter: "NULL", rawParameter: "Raw SQL",
	}[kind])
}

type parameterValue struct {
	Kind  parameterKind `json:"kind"`
	Value string        `json:"value"`
}

type parameterRequest struct {
	target
	SQL            string                    `json:"sql"`
	Values         map[string]parameterValue `json:"values"`
	PreserveQuoted bool                      `json:"preserveQuoted"`
	Task           uint64                    `json:"task"`
	Settings       scriptSettings            `json:"settings"`
}

type parameterReply struct {
	Parameters []sqlParameter `json:"parameters"`
	Quoted     bool           `json:"quoted"` // some are inside of strings
	SQL        string         `json:"sql"`    // with the values in it
}

// prepareReply also has the SQL with the variables that the script declares, when it can
// have any.
type prepareReply struct {
	parameterReply
	Source *string `json:"source"`
}

func (core *coreSession) prepare(request parameterRequest, script string) (prepareReply, error) {
	var reply prepareReply
	err := core.call("editor.prepare", struct {
		parameterRequest
		Script string `json:"script"`
	}{request, script}, &reply)
	return reply, err
}

func (core *coreSession) parameters(request parameterRequest) (parameterReply, error) {
	var reply parameterReply
	err := core.call("editor.parameters", request, &reply)
	return reply, err
}

// parameterDialog asks for the values of the placeholders in SQL before it runs.
type parameterDialog struct {
	asking  bool
	open    bool
	tab     *queryTab
	request parameterRequest
	proceed func(sql string)

	parameters []sqlParameter
	values     map[string]*parameterValue
	quoted     bool
	preview    sqlPreview
	filled     string
	asked      parameterRequest // what filled was made from, or is being made from
	call       scriptCall
	executing  bool // as soon as the SQL has the last values
	history    map[string]*bool
}

// ask calls proceed with sql once its variables and placeholders have values, and at once
// when it has none. The script declares the variables, up to the end of sql.
func (d *parameterDialog) ask(tab *queryTab, at target, sql, script string, proceed func(sql string)) {
	*d = parameterDialog{asking: true, tab: tab, request: parameterRequest{target: at, SQL: sql, Settings: prefs.script()}, proceed: proceed}
	d.request.Task = d.call.start()
	w, request := tab.workspace, d.request
	w.background.run(func() func() {
		reply, err := w.core.prepare(request, script)
		return func() {
			if !d.call.finish(request.Task) {
				return
			}
			if err != nil {
				d.asking = false
				w.report(err)
				return
			}
			if reply.Source != nil {
				d.request.SQL = *reply.Source
			}
			switch {
			case strings.TrimSpace(d.request.SQL) == "":
				d.asking = false
				w.toaster.Show(tr("There is no executable statement at the cursor."), "", ui.ToastDefault)
			case len(reply.Parameters) == 0:
				d.asking = false
				proceed(d.request.SQL)
			default:
				d.show(reply.parameterReply)
			}
		}
	})
}

// cancel gives up what is being asked, and reports whether there was anything.
func (d *parameterDialog) cancel() bool {
	if !d.asking {
		return false
	}
	d.call.cancel(d.tab.workspace)
	d.close()
	return true
}

func (d *parameterDialog) show(reply parameterReply) {
	d.open = true
	d.parameters, d.quoted = reply.Parameters, reply.Quoted
	d.values, d.history = make(map[string]*parameterValue), make(map[string]*bool)
	for _, parameter := range d.parameters {
		value := parameterValue{Kind: stringParameter}
		if past := d.tab.workspace.parameters.of(parameter.Key); len(past) > 0 {
			value = past[0]
		}
		d.values[parameter.Key] = &value
		d.history[parameter.Key] = new(bool)
	}
	d.fill()
}

// fill puts the values into the SQL when they changed.
func (d *parameterDialog) fill() {
	d.request.Values = make(map[string]parameterValue, len(d.values))
	for key, value := range d.values {
		d.request.Values[key] = *value
	}
	same := d.asked.PreserveQuoted == d.request.PreserveQuoted && maps.Equal(d.asked.Values, d.request.Values)
	if d.call.running() || same && d.asked.Values != nil {
		return
	}
	d.request.Task = d.call.start()
	d.asked = d.request
	w, request := d.tab.workspace, d.request
	w.background.run(func() func() {
		reply, err := w.core.parameters(request)
		return func() {
			if !d.call.finish(request.Task) {
				return
			}
			if err != nil {
				d.executing = false
				w.report(err)
				return
			}
			d.parameters, d.filled = reply.Parameters, reply.SQL
			d.preview.show(dialectFor(d.tab.databaseType()), reply.SQL)
			d.fill()
			if d.executing && !d.call.running() {
				d.execute()
			}
		}
	})
}

// execute runs the SQL with the values that are entered, which are remembered.
func (d *parameterDialog) execute() {
	if d.fill(); d.call.running() {
		d.executing = true
		return
	}
	for _, parameter := range d.parameters {
		d.tab.workspace.parameters.remember(parameter.Key, *d.values[parameter.Key])
	}
	d.tab.workspace.saveParameters()
	d.close()
	d.proceed(d.filled)
}

func (d *parameterDialog) close() {
	d.asking, d.open = false, false
	d.tab.editor.focus = true
}

var placeholderSyntax = map[string]string{
	"positional": "?", "named": ":name", "shell": "${name}", "bracketed-shell": "[${name}]", "mybatis": "#{name}", "sqlserver": "@name", "substitution": "&name",
}

func (d *parameterDialog) declare() {
	if !d.open {
		return
	}
	ui.Key("sql parameters")
	ui.Part("first value")
	first := ui.ID()
	var ignored, cancelled, executed bool
	dismissed, closed := dialog{title: tr("SQL Parameters"), icon: &EditorBraces, calm: true, width: 720, focus: first}.declare(func() {
		ui.Column().FillWidth().Gap(16).PadBottom(16).Children(func() {
			d.declareActions()
			if d.quoted {
				ui.Checkbox(&d.request.PreserveQuoted, tr("Keep template placeholders inside SQL strings")).FontSize(12)
			}
			if len(d.parameters) > 0 {
				executed = d.declareTable(first)
			}
			ui.Column().FillWidth().Gap(8).Children(func() {
				ui.Text(tr("SQL Preview")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
				if d.preview.view != nil {
					d.preview.declareText(false, 192)
				}
			})
		})
	}, func() {
		ui.Spacer()
		ignored = textButton(tr("Ignore"), outlineButton, nil).Clicked()
		cancelled = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		if textButton(tr("Copy"), outlineButton, &lucide.Copy).Clicked() {
			if err := app.SetClipboardText(d.filled); err != nil {
				d.tab.workspace.toaster.Show(trf("Copy failed: %s", err.Error()), "", ui.ToastError)
			} else {
				d.tab.workspace.toaster.Show(tr("Copied"), "", ui.ToastDefault)
			}
		}
		executed = textButton(tr("Execute"), primaryButton, nil).Clicked() || executed
	})
	switch {
	case ignored:
		d.cancel()
		d.proceed(d.request.SQL)
	case cancelled || dismissed || closed:
		d.cancel()
	case executed:
		d.execute()
	default:
		d.fill()
	}
}

func (d *parameterDialog) declareActions() {
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		ui.Wrap(tr("Fill values for SQL template placeholders. DBX replaces them before executing the SQL.")).
			FontSize(14).LineHeight(20).Color(mutedInk).Basis(0).Grow(1)
		small := func(label string) bool {
			button := ui.ButtonBase(tr(label)).Height(28).PadX(10).Shrink(0).Radius(6).Border(1, hairline).Background(raised).Center().
				Hover(ui.Look{}.Background(muted)).Focus(focusLook())
			button.Children(func() { ui.Text(tr(label)).FontSize(13).Weight(gfx.WeightMedium).Color(ink) })
			return button.Clicked()
		}
		if small("Clear Values") {
			for _, parameter := range d.parameters {
				d.values[parameter.Key].Value = ""
			}
		}
		if small("Clear History") {
			d.tab.workspace.parameters = parameterHistory{}
			d.tab.workspace.saveParameters()
		}
		if small("Use Raw SQL for All") {
			for _, parameter := range d.parameters {
				d.values[parameter.Key].Kind = rawParameter
			}
		}
	})
}

// declareTable shows a row for every placeholder, and reports Enter in one of them.
func (d *parameterDialog) declareTable(first gfx.ID) (executed bool) {
	column := func(width, grow float32) ui.Box {
		return ui.Row().Basis(width).Grow(grow).Shrink(0).Items(ui.Center)
	}
	ui.Scroll().FillWidth().MaxHeight(302).Radius(6).Border(1, hairline).Children(func() {
		ui.Row().FillWidth().Height(33).Shrink(0).PadX(12).Items(ui.Center).Background(muted).Children(func() {
			for _, head := range []struct {
				name        string
				width, grow float32
			}{{"Parameter", 140, 1}, {"Syntax", 112, 0}, {"Type", 140, 0}, {"Value", 180, 1.5}} {
				column(head.width, head.grow).Children(func() {
					ui.Text(tr(head.name)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
				})
			}
		})
		for i, parameter := range d.parameters {
			ui.Key(parameter.Key)
			value := d.values[parameter.Key]
			ui.Row().FillWidth().Height(1).Shrink(0).Background(hairline)
			ui.Row().FillWidth().Height(48).Shrink(0).PadX(12).Items(ui.Center).Children(func() {
				column(140, 1).PadRight(8).Children(func() { ui.Text(parameter.Name).FontSize(12).Mono().Color(ink).Ellipsis() })
				syntax := placeholderSyntax[parameter.Syntax]
				if parameter.Collection {
					syntax = "<foreach>"
				}
				column(112, 0).Children(func() { ui.Text(tr(syntax)).FontSize(11).Mono().Color(mutedInk) })
				column(140, 0).PadRight(8).Children(func() {
					before := value.Kind
					ui.Select(&value.Kind, parameterKinds, parameterKind.label).Small().Width(100)
					if value.Kind != before {
						switch {
						case value.Kind == nullParameter:
							value.Value = "NULL"
						case before == nullParameter:
							value.Value = ""
						}
					}
				})
				column(180, 1.5).Gap(4).Children(func() {
					placeholder := "Enter value"
					if parameter.Collection {
						placeholder = "Enter a JSON array or comma-separated values"
					}
					options := []ui.Option{ui.SelectAllOnFocus()}
					if i == 0 {
						options = append(options, ui.WithID(first))
					}
					field := ui.TextField(&value.Value, trf("Value of %s", parameter.Name), tr(placeholder), options...).
						FontSize(12).Mono().Height(32).Basis(0).Grow(1).Disabled(value.Kind == nullParameter)
					executed = field.Submitted() || executed
					d.declareHistory(parameter.Key, value)
				})
			})
		}
	})
	return executed
}

// declareHistory offers the values that a parameter had before.
func (d *parameterDialog) declareHistory(key string, value *parameterValue) {
	past := d.tab.workspace.parameters.of(key)
	if len(past) == 0 {
		return
	}
	button := iconButton("Recent values", lucide.Clock3)
	if button.Clicked() {
		*d.history[key] = !*d.history[key]
	}
	ui.Menu(button, d.history[key], func(menu *ui.MenuItems) {
		smallMenu(menu)
		for _, entry := range past {
			label := entry.Value
			if entry.Kind != nullParameter {
				label += "  ·  " + entry.Kind.label()
			}
			if menu.Item(label).Clicked() {
				*value = entry
			}
		}
	})
}

// parameterHistory is the last values of parameters by their name in lower case, the
// latest first.
type parameterHistory map[string][]parameterValue

const maxParameterHistory = 8

func (h parameterHistory) of(key string) []parameterValue {
	return h[strings.ToLower(strings.TrimSpace(key))]
}

func (h parameterHistory) remember(key string, value parameterValue) {
	if value.Value = strings.TrimSpace(value.Value); value.Value == "" {
		return
	}
	key = strings.ToLower(strings.TrimSpace(key))
	others := slices.DeleteFunc(slices.Clone(h[key]), func(past parameterValue) bool { return past == value })
	h[key] = slices.Insert(others, 0, value)[:min(len(others)+1, maxParameterHistory)]
}

// parameterFile is where the history is kept. The web client has it in the browser's
// storage, so there is nothing of the core's to share.
func parameterFile(stateDir string) string { return filepath.Join(stateDir, "viva-parameters.json") }

func readParameters(stateDir string) (parameterHistory, error) {
	history := parameterHistory{}
	data, err := os.ReadFile(parameterFile(stateDir))
	if errors.Is(err, fs.ErrNotExist) {
		return history, nil
	}
	if err == nil {
		err = json.Unmarshal(data, &history)
	}
	return history, err
}

func (w *workspace) saveParameters() {
	data, err := json.Marshal(w.parameters)
	if err == nil {
		err = os.WriteFile(parameterFile(filepath.Dir(w.panes.file.path)), data, 0o600)
	}
	w.report(err)
}
