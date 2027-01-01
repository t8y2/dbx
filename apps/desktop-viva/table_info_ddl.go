package main

import "github.com/vivaui/viva/ui"

// hasStorageAttributes reports whether the DDL of a database says where and how its tables
// are stored, which the web client hides until asked (supportsDdlStoragePreference).
func hasStorageAttributes(databaseType string) bool {
	return databaseType == "oracle" || databaseType == "oceanbase-oracle"
}

// paneDDL is the DDL of a table as the switches over it say. The web client's code writes it.
func paneDDL(core *coreSession, object objectRequest, settings any, choices ddlChoices) (string, error) {
	var reply struct {
		SQL string `json:"sql"`
	}
	table := writtenTable{target: object.target, Name: object.Name, Kind: object.Kind, TableType: object.TableType}
	err := core.call("tables.write", map[string]any{
		"connectionId": object.ConnectionID, "action": "structure", "tables": []writtenTable{table},
		"settings": settings, "preferences": choices,
	}, &reply)
	return reply.SQL, err
}

// declareDDLSwitches shows the switches over the DDL of the drawer, where it has any.
func (d *tableDrawer) declareDDLSwitches() {
	if d.choices == nil {
		return
	}
	changed := false
	ui.Flow().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(16).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		for _, option := range []struct {
			label string
			on    *bool
		}{{"Compact SQL", &d.choices.Compact}, {"Storage attributes", &d.choices.Storage}, {"Separate indexes", &d.choices.Separate}} {
			ui.Key(option.label)
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				changed = settingSwitch(option.label, option.on, 24, 14).Changed() || changed
				ui.Text(tr(option.label)).FontSize(12).Color(ink)
			})
		}
	})
	if changed {
		part := &d.parts[ddlTab]
		part.loaded, part.loading = false, false // a reply still on its way is for other switches
		part.reads++
	}
}
