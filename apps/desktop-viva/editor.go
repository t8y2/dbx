package main

import (
	"strings"

	"github.com/vivaui/viva/ui"
)

// sqlEditor is the editor of a query tab with the bar above it.
type sqlEditor struct {
	field ui.Field
}

func (e *sqlEditor) setText(sql string) { e.field.SetText(sql) }
func (e *sqlEditor) text() string       { return e.field.Text() }

// declare shows the editor of tab, which runs the SQL it is asked to.
func (e *sqlEditor) declare(tab *queryTab) {
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(12).Gap(12).Items(ui.Center).Children(func() {
		sql := e.text()
		if ui.Button("Run").Small().Disabled(tab.busy || strings.TrimSpace(sql) == "").Clicked() {
			tab.execute(sql)
		}
		name := tab.at.ConnectionID
		if connection := tab.workspace.connection(tab.at.ConnectionID); connection != nil {
			name = connection.Name
		}
		ui.Text(name + "  /  " + tab.at.Database).FontSize(13)
	})
	ui.TextArea(&e.field, "", "Enter SQL").FillWidth().Height(188).Shrink(0).Radius(0)
}
