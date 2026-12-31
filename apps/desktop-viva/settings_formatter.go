package main

import (
	"encoding/json"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// rawSetting is a setting that is an object, as JSON: only what differs from the
// defaults, with the keys in order, so that equal settings are equal. It keeps what this
// client does not know.
type rawSetting string

func (r rawSetting) MarshalJSON() ([]byte, error) {
	if r == "" {
		return []byte("{}"), nil
	}
	return []byte(r), nil
}

func (r *rawSetting) UnmarshalJSON(data []byte) error {
	var fields map[string]any
	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}
	*r = rawOf(fields)
	return nil
}

func rawOf[T any](fields map[string]T) rawSetting {
	if len(fields) == 0 {
		return ""
	}
	data, _ := json.Marshal(fields) // it was read from JSON, or is as plain
	return rawSetting(data)
}

func (r rawSetting) fields() map[string]any {
	fields := map[string]any{}
	if r != "" {
		_ = json.Unmarshal([]byte(r), &fields)
	}
	return fields
}

// formatterDefaults are those of sqlFormatterConfig.ts.
var formatterDefaults = map[string]any{
	"keywordCase": "upper", "functionCase": "preserve", "dataTypeCase": "preserve", "identifierCase": "preserve",
	"useTabs": false, "tabWidth": 2.0, "indentStyle": "standard", "layoutStyle": "dbx",
	"logicalOperatorNewline": "before", "fromClauseLayout": "sameLine", "commaPosition": "after", "caseWhenLayout": "auto",
	"expressionWidth": 120.0, "linesBetweenQueries": 1.0,
	"preserveEmptyLines": false, "denseOperators": false, "newlineBeforeSemicolon": false,
	"autoCaseKeywordsOnSpace": false, "alignJoinsWithFrom": false, "paramTypes": nil,
	"customRulesEnabled": false, "listLayout": "fit", "selectListLayout": "vertical", "insertListLayout": "fit", "updateListLayout": "fit",
	"listItemAlignment": "firstItem", "emptyLineMode": "inherit",
	"selectCommaPosition": "inherit", "insertCommaPosition": "inherit", "updateCommaPosition": "inherit",
	"alignSelectAliases": true, "alignUpdateAssignments": false, "collapseShortStatements": true,
	"whereLogicalOperatorNewline": "inherit", "onLogicalOperatorNewline": "inherit", "expressionLogicalOperatorNewline": "inherit",
	"newlineBeforeJoinOn": false,
}

// sparse leaves out the options of the formatter that are as the defaults.
func (r rawSetting) sparse() rawSetting {
	fields := r.fields()
	for name, value := range fields {
		if standard, ok := formatterDefaults[name]; ok && reflect.DeepEqual(value, standard) {
			delete(fields, name)
		}
	}
	return rawOf(fields)
}

// option is one of the formatter's. A stored one that is not of its type is as none.
func (r rawSetting) option(name string) any {
	standard := formatterDefaults[name]
	if value := r.fields()[name]; reflect.TypeOf(value) == reflect.TypeOf(standard) {
		return value
	}
	return standard
}

func (r rawSetting) with(name string, value any) rawSetting {
	fields := r.fields()
	fields[name] = value
	return rawOf(fields).sparse()
}

func (p preferences) lowerCase() bool { return p.Formatter.option("keywordCase") == "lower" }

type settingChoice struct{ value, label string }

var (
	caseChoices   = []settingChoice{{"upper", "Uppercase"}, {"lower", "Lowercase"}, {"preserve", "Preserve"}}
	indentChoices = []settingChoice{{"standard", "Standard"}, {"tabularLeft", "Tabular left"}, {"tabularRight", "Tabular right"}, {"tabularRightFirstKeyword", "Tabular right (first keyword)"}}
	layoutChoices = []settingChoice{{"dbx", "DBX"}, {"classic", "Classic"}, {"clauseNewline", "Clause on own line"}}
	// Another client can have chosen this one, whose engine is not here.
	dataGripChoice = settingChoice{"datagrip", "DataGrip"}

	logicalChoices = []settingChoice{{"before", "Before operator"}, {"after", "After operator"}, {"none", "Keep on same line"}}
	fromChoices    = []settingChoice{{"newLine", "Table on next line"}, {"sameLine", "FROM with first table"}}
	commaChoices   = []settingChoice{{"after", "After item (trailing)"}, {"before", "Before item (leading)"}}
	caseChoice     = []settingChoice{{"auto", "Auto (follow layout)"}, {"inline", "Keep THEN/ELSE inline"}, {"newLine", "New line after THEN/ELSE"}}

	inherit          = settingChoice{"inherit", "Inherit"}
	listChoices      = []settingChoice{{"singleLine", "Single line"}, {"fit", "Single line when it fits"}, {"vertical", "One item per line"}, {"wrap", "Wrap to width"}}
	ownListChoices   = append([]settingChoice{inherit}, listChoices...)
	alignmentChoices = []settingChoice{{"firstItem", "Align to first item"}, {"indent", "Align to indentation"}}
	blankChoices     = []settingChoice{inherit, {"remove", "Remove"}, {"single", "Collapse to one blank line"}, {"preserve", "Preserve"}}
	ownCommaChoices  = append([]settingChoice{inherit}, commaChoices...)
	ownLogicChoices  = []settingChoice{inherit, {"before", "Newline before operator"}, {"after", "Newline after operator"}, {"none", "No forced newline"}}
	dialectChoices   = []settingChoice{{"oracle", "Oracle"}, {"postgres", "PostgreSQL"}, {"mysql", "MySQL"}, {"sqlite", "SQLite"}, {"sqlserver", "SQL Server"}}
)

// formatterForm is what the formatter's section keeps beside the draft.
type formatterForm struct {
	width                string // the expression width as typed
	writing, conditional bool   // the rules that are unfolded
	preview              formatterPreview
}

func (w *workspace) declareFormatterSettings() {
	p := &w.settings
	set, form := &p.draft.Formatter, &p.formatter
	ui.Row().Children(func() {
		if textButton(tr("Restore defaults"), outlineButton, &lucide.RotateCcw).Clicked() {
			p.reset()
		}
	})
	settingGrid(func() {
		set.choice("keywordCase", "Keyword case", caseChoices)
		set.choice("functionCase", "Function case", caseChoices)
		set.choice("dataTypeCase", "Data type case", caseChoices)
		set.choice("identifierCase", "Identifier case", caseChoices)
	})
	settingGrid(func() {
		settingField("Indent", func() {
			ui.Row().FillWidth().Gap(8).Children(func() {
				for _, choice := range []struct {
					label string
					tabs  bool
				}{{"Spaces", false}, {"Tabs", true}} {
					button := textButton(tr(choice.label), outlineButton, nil).Basis(0).Grow(1).Justify(ui.Center)
					if set.option("useTabs") == choice.tabs {
						button.Background(primaryInk.WithAlpha(0.1)).Border(1, primaryInk.WithAlpha(0.4))
					}
					if button.Clicked() {
						*set = set.with("useTabs", choice.tabs)
					}
				}
			})
		})
		set.number("tabWidth", "Tab width", []int{2, 4})
		set.choice("indentStyle", "Indent style", indentChoices)
		layouts := layoutChoices
		if set.option("layoutStyle") == dataGripChoice.value {
			layouts = append(slices.Clone(layouts), dataGripChoice)
		}
		set.choice("layoutStyle", "Layout style", layouts)
	})
	settingGrid(func() {
		set.choice("logicalOperatorNewline", "Logical operator newline", logicalChoices)
		set.choice("fromClauseLayout", "FROM clause layout", fromChoices)
		set.choice("commaPosition", "Comma position", commaChoices)
		set.choice("caseWhenLayout", "CASE WHEN layout", caseChoice)
	})
	settingRow(func() {
		settingField("Expression width", func() {
			ui.TextField(&form.width, tr("Expression width"), "").FillWidth().Height(32).FontSize(14)
			if width, err := strconv.Atoi(strings.TrimSpace(form.width)); err == nil && width >= 20 && width <= 500 {
				*set = set.with("expressionWidth", float64(width))
			}
		})
		set.number("linesBetweenQueries", "Lines between queries", []int{0, 1, 2})
	})
	ui.Column().FillWidth().Shrink(0).Gap(12).Children(func() {
		settingRow(func() {
			set.toggle("preserveEmptyLines", "Preserve empty lines")
			set.toggle("denseOperators", "Dense operators")
		}).Gap(12)
		settingRow(func() {
			set.toggle("newlineBeforeSemicolon", "Semicolon on new line")
			ui.Slot().Basis(0).Grow(1)
		}).Gap(12)
	})
	ui.Column().FillWidth().Shrink(0).Pad(12).Gap(12).Radius(6).Border(1, hairline).Background(barFill).Children(func() {
		p.declareFormatterRules()
		ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
		form.preview.declare(w, *set)
	})
}

func (p *settingsPage) declareFormatterRules() {
	set, form := &p.draft.Formatter, &p.formatter
	const label = "Custom SQL rules"
	ui.Row().FillWidth().Items(ui.Center).Children(func() {
		settingLabel(label)
		ui.Spacer()
		set.change("customRulesEnabled", label)
	})
	ui.Wrap(tr("Uses custom rule layout while enabled; disabling restores the selected base layout. Procedure blocks keep base formatting; select standalone SQL inside them to apply these rules.")).
		FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
	if set.option("customRulesEnabled") == false {
		return
	}
	settingGrid(func() {
		set.choice("listLayout", "General list layout", listChoices)
		set.choice("selectListLayout", "SELECT list", ownListChoices)
		set.choice("insertListLayout", "INSERT list", ownListChoices)
	}).Gap(12)
	settingGrid(func() {
		set.choice("updateListLayout", "UPDATE list", ownListChoices)
		set.choice("listItemAlignment", "List continuation alignment", alignmentChoices)
		set.choice("emptyLineMode", "Blank lines", blankChoices)
	}).Gap(12)
	if unfold("DML rules", &form.writing) {
		settingGrid(func() {
			set.choice("selectCommaPosition", "SELECT comma", ownCommaChoices)
			set.choice("insertCommaPosition", "INSERT comma", ownCommaChoices)
			set.choice("updateCommaPosition", "UPDATE comma", ownCommaChoices)
		}).Gap(12)
		settingRow(func() {
			set.toggle("alignSelectAliases", "Align SELECT aliases")
			set.toggle("alignUpdateAssignments", "Align UPDATE assignments")
			set.toggle("collapseShortStatements", "Collapse short statements")
		}).Gap(12)
	}
	if unfold("Condition rules", &form.conditional) {
		settingGrid(func() {
			set.choice("whereLogicalOperatorNewline", "WHERE logical operators", ownLogicChoices)
			set.choice("onLogicalOperatorNewline", "JOIN ON logical operators", ownLogicChoices)
		}).Gap(12)
		settingGrid(func() {
			set.choice("expressionLogicalOperatorNewline", "Other expression logical operators", ownLogicChoices)
			set.toggle("newlineBeforeJoinOn", "Newline before JOIN ON")
		}).Gap(12)
	}
}

// unfold is the heading of settings that are shown on demand.
func unfold(label string, open *bool) bool {
	icon := lucide.ChevronRight
	if *open {
		icon = lucide.ChevronDown
	}
	ui.DisclosureBase(open, label).Height(20).Gap(4).Items(ui.Center).Justify(ui.Start).Radius(4).Focus(focusLook()).Children(func() {
		ui.Icon(icon).Size(14, 14).Color(ink)
		ui.Text(tr(label)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
	})
	return *open
}

// settingField is a control under its label, as wide as those beside it.
func settingField(label string, control func()) {
	ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(8).Children(func() {
		settingLabel(label)
		control()
	})
}

func (r *rawSetting) choice(name, label string, choices []settingChoice) {
	value := r.option(name).(string)
	if !slices.ContainsFunc(choices, func(choice settingChoice) bool { return choice.value == value }) {
		value = formatterDefaults[name].(string)
	}
	ui.Key(name)
	settingField(label, func() {
		if selectChoice(label, &value, choices).FillWidth().Changed() {
			*r = r.with(name, value)
		}
	})
}

func selectChoice(label string, value *string, choices []settingChoice) ui.Box {
	values, names := make([]string, len(choices)), make(map[string]string, len(choices))
	for i, choice := range choices {
		values[i], names[choice.value] = choice.value, choice.label
	}
	return ui.Select(value, values, func(value string) string { return tr(names[value]) }).Label(tr(label)).Height(32).Shrink(0)
}

func (r *rawSetting) number(name, label string, choices []int) {
	value := int(r.option(name).(float64))
	ui.Key(name)
	settingField(label, func() {
		if ui.Select(&value, choices, strconv.Itoa).Label(tr(label)).Height(32).FillWidth().Changed() {
			*r = r.with(name, float64(value))
		}
	})
}

// toggle is an option that is on or off, in a card.
func (r *rawSetting) toggle(name, label string) {
	ui.Row().Basis(0).Grow(1).MinWidth(0).MinHeight(36).PadX(12).PadY(8).Gap(16).Items(ui.Center).Radius(6).Border(1, hairline).Background(barFill).Children(func() {
		settingLabel(label)
		ui.Spacer()
		r.change(name, label)
	})
}

// change is the switch of an option.
func (r *rawSetting) change(name, label string) {
	on := r.option(name).(bool)
	ui.Key(name)
	if settingSwitch(label, &on, 32, 18).Changed() {
		*r = r.with(name, on)
	}
}

// formatterPreview shows what the options do to some SQL.
type formatterPreview struct {
	asked    formatterSample // what result is of, or will be
	sample   formatterSample
	call     scriptCall
	result   sqlPreview
	fallback bool
	problem  string
}

type formatterSample struct {
	sql, dialect string
	formatter    rawSetting
}

const sampleSQL = "SELECT id, name, CASE WHEN score >= 95 THEN '1' WHEN score >= 90 THEN '2' ELSE '5' END AS grade FROM users WHERE active = 1 AND role = 'admin';\n\nINSERT INTO users (id, name) VALUES (1, 'Ada');\n\nUPDATE users SET name = 'Ada', active = 1 WHERE id = 1;"

func (p *formatterPreview) declare(w *workspace, formatter rawSetting) {
	if p.sample.dialect == "" {
		p.sample = formatterSample{sql: sampleSQL, dialect: "oracle"}
	}
	p.sample.formatter = formatter
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		ui.Text(tr("Formatting preview")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		ui.Spacer()
		settingLabel("Dialect")
		selectChoice("Dialect", &p.sample.dialect, dialectChoices).Width(144)
	})
	ui.TextArea(&p.sample.sql, tr("Preview SQL"), "").FillWidth().Height(148).FontSize(14).Mono()
	note := func(text string, color ui.Color) {
		ui.Wrap(tr(text)).FontSize(14).LineHeight(20).Color(color).FillWidth()
	}
	if p.problem != "" {
		note(trf("Could not format preview: %s", p.problem), danger)
		if p.result.view != nil {
			note(tr("Showing the last successful result. Fix the SQL to refresh the preview."), warning)
		}
	}
	if p.fallback {
		note(tr(rulesNotApplied), warning)
	}
	if p.call.slow() {
		note(tr("Updating preview…"), mutedInk)
	}
	if p.result.view != nil {
		p.result.declareText(false, 256)
	}
	p.update(w)
}

// update formats the sample when it changed, once the one before is done.
func (p *formatterPreview) update(w *workspace) {
	if p.call.running() || p.sample == p.asked {
		return
	}
	p.asked = p.sample
	settings := prefs.script()
	settings.Formatter = p.sample.formatter
	request := formatRequest{DatabaseType: p.sample.dialect, SQL: p.sample.sql, Task: p.call.start(), Settings: settings}
	w.background.run(func() func() {
		reply, err := w.core.format(request)
		return func() {
			if !p.call.finish(request.Task) {
				return
			}
			p.problem, p.fallback = "", reply.Fallback
			switch {
			case err != nil:
				p.problem = err.Error()
			case reply.Failure != nil:
				p.problem = reply.Failure.reason()
			default:
				p.result.show(dialectFor(request.DatabaseType), reply.Text)
			}
		}
	})
}
