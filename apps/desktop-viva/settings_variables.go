package main

import (
	"encoding/json"
	"maps"
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const blockDDLScope = "Scope: Client-side mistake guardrail only. Does not cover SQL file execution/import, data transfer, backend connection APIs, or MCP, and does not replace approval policies or database account permissions."

// declareDangerSettings has what is asked before SQL that changes or deletes data runs.
func (d *settingsDraft) declareDangerSettings() {
	setting := func(label, about, scope string, on *bool) {
		ui.Row().FillWidth().Gap(16).Items(ui.Start).Children(func() {
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
				ui.Row().Gap(6).Items(ui.Center).Children(func() {
					settingLabel(label)
					if scope != "" {
						settingHint(scope)
					}
				})
				ui.Wrap(tr(about)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
				if scope != "" && *on {
					ui.Row().FillWidth().PadX(10).PadY(6).MarginTop(2).Radius(4).Border(1, warning.WithAlpha(0.25)).Background(warning.WithAlpha(0.06)).Children(func() {
						ui.Wrap(tr(scope)).FontSize(12).LineHeight(19.5).Color(mutedInk).Basis(0).Grow(1)
					})
				}
			})
			settingSwitch(label, on, 32, 18)
		})
	}
	ui.Column().FillWidth().Shrink(0).Pad(12).Gap(12).Radius(6).Border(1, hairline).Background(barFill).Children(func() {
		setting("Confirm before dangerous operations", "When disabled, dangerous SQL and table row or document deletions run without the warning dialog.", "", &d.ConfirmDangerous)
		if !d.ConfirmDangerous {
			d.BlockDDL = false
			return
		}
		ui.Slot().FillWidth().Height(1).Shrink(0).Background(hairline)
		setting("Block interactive DDL execution (mistake guard)", "When enabled, blocks DDL statements such as CREATE, ALTER, DROP, TRUNCATE, and RENAME before execution in the SQL editor, multi-database execution, AI auto-execution, and Table Structure Editor save to prevent accidental schema changes.",
			blockDDLScope, &d.BlockDDL)
	})
}

// settingHint is a mark whose hint says more about a setting.
func settingHint(about string) {
	ui.ButtonBase(tr(about)).Size(14, 14).Shrink(0).Radius(7).Tooltip(tr(about)).Children(func() {
		ui.Icon(lucide.CircleQuestionMark).Size(12, 12).Color(mutedInk)
	})
}

// variableSyntaxes are the placeholders that can be substituted before SQL runs, by
// their names in sqlVariableSyntax.ts.
var variableSyntaxes = []struct{ name, token, label, about string }{
	{"positional", "?", "Positional placeholder", "Prompt for a value to substitute each positional placeholder in order."},
	{"named", ":name", "Named placeholder", "Prompt for a value to substitute named placeholders."},
	{"shell", "${name}", "Shell-style placeholder", "Prompt for a value to substitute shell-style placeholders."},
	{"bracketedShell", "[${name}]", "Bracketed shell placeholder", "Prompt for a value to substitute bracketed shell placeholders; the brackets are removed on substitution."},
	{"mybatis", "#{name}", "MyBatis-style placeholder", "Prompt for a value to substitute MyBatis-style placeholders."},
	{"sqlserver", "@name", "SQL Server-style placeholder", "Prompt for a value to substitute SQL Server-style placeholders (may collide with session variables)."},
	{"substitution", "&name", "Substitution variable", "Prompt for a value to substitute Oracle-style substitution variables (&name and &&name)."},
	{"dollar", "$name", "Dollar session variable", "Expand $name references from inline variable declarations for DuckDB."},
	{"atSet", "@set …;", "Inline variable expansion", "Expand inline variable declarations and substitute their values before running."},
}

// variableDefault is whether a database type has a syntax unless the user says otherwise.
func variableDefault(databaseType, syntax string) bool {
	switch syntax {
	case "named":
		return !variableFixed(databaseType, syntax)
	case "substitution":
		return slices.Contains([]string{"oracle", "oceanbase-oracle", "dameng", "yashandb", "oscar"}, databaseType)
	case "dollar":
		return databaseType == "duckdb"
	}
	return true
}

// variableFixed reports whether a colon has another meaning in the language.
func variableFixed(databaseType, syntax string) bool {
	return syntax == "named" && (databaseType == "neo4j" || databaseType == "nebula")
}

// variableChoices are the user's own, by database type and syntax.
func (r rawSetting) variableChoices() map[string]map[string]any {
	choices := map[string]map[string]any{}
	if r != "" {
		// What is of another type is left out, and the rest is read.
		_ = json.Unmarshal([]byte(r), &choices)
	}
	return choices
}

func (r rawSetting) variable(databaseType, syntax string) bool {
	if on, ok := r.variableChoices()[databaseType][syntax].(bool); ok && !variableFixed(databaseType, syntax) {
		return on
	}
	return variableDefault(databaseType, syntax)
}

func (r rawSetting) withVariable(databaseType, syntax string, on bool) rawSetting {
	choices := r.variableChoices()
	if choices[databaseType] == nil {
		choices[databaseType] = map[string]any{}
	}
	choices[databaseType][syntax] = on
	return rawOf(choices).sparseVariables()
}

// sparseVariables leaves out the choices that are as the defaults.
func (r rawSetting) sparseVariables() rawSetting {
	choices := r.variableChoices()
	for databaseType, syntaxes := range choices {
		// The default of these depends on the mode the database runs in.
		byMode := slices.Contains([]string{"opengauss", "gaussdb", "kingbase"}, databaseType)
		maps.DeleteFunc(syntaxes, func(syntax string, on any) bool {
			return on == variableDefault(databaseType, syntax) && !(byMode && syntax == "substitution")
		})
		if len(syntaxes) == 0 {
			delete(choices, databaseType)
		}
	}
	return rawOf(choices)
}

func (w *workspace) declareVariableSettings() {
	p := &w.settings
	d := &p.draft
	types := slices.Sorted(maps.Keys(loadVocabulary().ByType))
	if p.variablesOf == "" {
		p.variablesOf = "mysql"
		if tab := w.tab(); tab != nil && slices.Contains(types, tab.databaseType()) {
			p.variablesOf = tab.databaseType()
		}
	}
	ui.Row().FillWidth().Shrink(0).Gap(12).Items(ui.Start).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
			ui.Text(tr("SQL variable & placeholder substitution")).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(mutedInk)
			if p.variablesOf != "neo4j" {
				ui.Wrap(tr("Choose which variable and placeholder syntaxes DBX substitutes before running SQL, per database type. All are enabled by default.")).
					FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
			}
		})
		ui.Row().Height(32).Shrink(0).Gap(8).Items(ui.Center).Children(func() {
			ui.Text(tr("Enabled")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
			settingSwitch("Enabled", &d.Substitution, 32, 18)
		})
		ui.Select(&p.variablesOf, types, nil).Label(tr("Database type")).Width(176).Height(32).FontSize(12).Shrink(0).Disabled(!d.Substitution)
	})
	ui.Column().FillWidth().Shrink(0).Gap(12).Children(func() {
		for pair := range slices.Chunk(variableSyntaxes, 2) {
			settingRow(func() {
				for _, syntax := range pair {
					declareVariable(&d.Variables, p.variablesOf, syntax.name, syntax.token, syntax.label, syntax.about, d.Substitution)
				}
				if len(pair) == 1 {
					ui.Slot().Basis(0).Grow(1)
				}
			}).Gap(12)
		}
	})
}

func declareVariable(choices *rawSetting, databaseType, name, token, label, about string, enabled bool) {
	ui.Key(name)
	card := ui.Row().Basis(0).Grow(1).MinWidth(0).PadX(12).PadY(8).Gap(16).Items(ui.Center).Radius(6).Border(1, hairline).Background(barFill)
	if !enabled {
		card.Opacity(0.5)
	}
	card.Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
			ui.Row().Gap(6).Items(ui.Center).Children(func() {
				ui.Text(tr(token)).FontSize(12).Mono().Color(primaryInk)
				settingLabel(label)
			})
			ui.Wrap(tr(about)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		})
		on := choices.variable(databaseType, name)
		if settingSwitch(label, &on, 32, 18).Disabled(!enabled || variableFixed(databaseType, name)).Changed() {
			*choices = choices.withVariable(databaseType, name, on)
		}
	})
}
