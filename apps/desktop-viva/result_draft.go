package main

import (
	"slices"

	"github.com/vivaui/viva/ui"
)

// valueCondition is a condition on a column of a result; see result_filter.rs.
type valueCondition struct {
	Column   string  `json:"column"`
	DataType string  `json:"dataType"`
	Mode     string  `json:"mode,omitempty"`
	Value    value   `json:"value"`
	Values   []value `json:"values,omitempty"` // any of these, without a mode
}

// conditionModes are the modes of the local filters as dbx-core names them.
var conditionModes = map[conditionMode]string{
	isEqual: "equals", isNotEqual: "not-equals", contains: "like", containsNot: "not-like",
	isLess: "less-than", isGreater: "greater-than", isNull: "is-null", isNotNull: "is-not-null",
}

// conditions are the local filters of the result, in the order of its columns.
func (view *resultGrid) conditions() []valueCondition {
	set := &view.set
	var list []valueCondition
	for place, name := range set.result.Columns {
		one := valueCondition{Column: name, DataType: set.typeOf(place)}
		if allowed := set.view.values[place]; len(allowed) > 0 {
			values := one
			for v := range allowed {
				values.Values = append(values.Values, v)
			}
			slices.SortFunc(values.Values, func(a, b value) int { return compareNatural(a.text, b.text) })
			list = append(list, values)
		}
		if wanted := set.view.conditions[place]; wanted != nil {
			one.Mode, one.Value = conditionModes[wanted.mode], wanted.value
			if wanted.value.kind == nullValue && wanted.mode <= isNotEqual {
				one.Mode = map[conditionMode]string{isEqual: "is-null", isNotEqual: "is-not-null"}[wanted.mode]
			}
			list = append(list, one)
		}
	}
	return list
}

// declareEditWhere offers the local filters as the WHERE of a query of its own.
func (view *resultGrid) declareEditWhere() {
	pane := view.pane
	current := pane.current()
	conditions := view.conditions()
	if pane.tab.table != nil || current == nil || current.Writes || len(conditions) == 0 {
		return
	}
	edit := ui.ButtonBase(tr("Edit WHERE")).Height(20).Shrink(0).PadX(6).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(accent)).
		Tooltip(tr("Open a new query draft with the current value filters without running it")).Disabled(pane.busy()).
		Children(func() { ui.Text(tr("Edit WHERE")).FontSize(12) })
	if !edit.Clicked() {
		return
	}
	w, at := pane.tab.workspace, current.at
	request := struct {
		target
		SQL        string           `json:"sql"`
		Columns    []string         `json:"columns"`
		Conditions []valueCondition `json:"conditions"`
	}{at, current.SQL, current.result.Columns, conditions}
	w.background.run(func() func() {
		var sql *string
		err := w.core.call("query.filterDraft", request, &sql)
		return func() {
			switch {
			case err != nil:
				w.report(err)
			case sql == nil:
				pane.say(tr("Some filter values are unavailable. Check the selected columns and loaded rows."))
			default:
				w.openQuery(tr("Edit WHERE"), at, *sql)
			}
		}
	})
}
