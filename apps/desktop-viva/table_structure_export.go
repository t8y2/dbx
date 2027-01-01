package main

import (
	"encoding/json"
	"os"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// structureExport shows the statements that create tables and views, to copy or to save
// them. It follows the preview of SidebarTreeItemDialogs.vue.
type structureExport struct {
	open    bool
	nodes   []*treeNode
	choices ddlChoices
	options []string // the names of the choices this database has
	loading bool
	loads   int // tells the reply of the last load from one it replaced
	failure string
	view    ddlView
}

// ddlChoices is what a structure is written with. They start as the settings have them, and
// a change is for this window.
type ddlChoices struct {
	Compact  bool `json:"compactDdlSql"`
	Storage  bool `json:"includeDdlStorage"`
	Separate bool `json:"separateDdlIndexes"`
	Schema   bool `json:"includeDdlSchema"`
}

// ddlChoices are those the settings of the editor have.
func (w *workspace) ddlChoices() ddlChoices {
	choices := ddlChoices{Compact: true, Schema: true}
	_ = json.Unmarshal(w.settings.stored.Editor, &choices) // one that is none of these leaves the defaults
	return choices
}

func (w *workspace) exportStructure(nodes []*treeNode) {
	e := &w.tableForms.structure
	*e = structureExport{open: true, nodes: nodes, choices: w.ddlChoices(), loads: e.loads}
	e.load(w)
}

func (e *structureExport) load(w *workspace) {
	e.loads++
	load := e.loads
	e.loading, e.failure = true, ""
	type written struct {
		SQL     string   `json:"sql"`
		Options []string `json:"options"`
	}
	writeTables(w, "structure", writtenTables(e.nodes), map[string]any{"preferences": e.choices}, func(reply written, err error) {
		if e.loads != load {
			return
		}
		if e.loading = false; err != nil {
			e.failure = err.Error()
			return
		}
		e.options = reply.Options
		e.view.long = false
		e.view.show(dialectFor(w.databaseType(e.nodes[0].at)), reply.SQL)
	})
}

func (e *structureExport) declare(w *workspace) {
	if !e.open {
		return
	}
	title := trf("Structure - %d objects", len(e.nodes))
	if len(e.nodes) == 1 {
		title = trf("Structure - %s", e.nodes[0].object.Name)
	}
	ui.Key("export structure")
	cancel, changed := false, false
	ready := !e.loading && e.failure == "" && e.view.sql != ""
	dismissed, closed := dialog{name: "export structure", title: title, width: 760}.declare(func() {
		ui.Column().FillWidth().Height(max(256, w.height*0.56)).Children(func() {
			switch {
			case e.loading:
				ui.Row().Fill().Center().Gap(8).Radius(4).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
					ui.Spinner().Size(16, 16)
					ui.Text(tr("Loading structure...")).FontSize(14).Color(mutedInk)
				})
			case e.failure != "":
				ui.Scroll().Fill().Pad(12).Radius(4).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
					ui.Wrap(said(e.failure)).FontSize(14).LineHeight(20).Color(danger).FillWidth()
				})
			default:
				ui.Column().Fill().Radius(4).Clip().Border(1, hairline).Children(func() { e.view.declare("") })
			}
		})
	}, func() {
		for _, option := range []struct {
			name, label string
			on          *bool
		}{
			{"compactDdlSql", "Compact SQL", &e.choices.Compact}, {"includeDdlStorage", "Storage attributes", &e.choices.Storage},
			{"separateDdlIndexes", "Separate indexes", &e.choices.Separate}, {"includeDdlSchema", "Include schema", &e.choices.Schema},
		} {
			for _, offered := range e.options {
				if offered != option.name {
					continue
				}
				ui.Key(option.name)
				ui.Row().Gap(8).Items(ui.Center).MarginSides(0, 8, 0, 0).Children(func() {
					changed = settingSwitch(option.label, option.on, 24, 14).Disabled(e.loading).Changed() || changed
					ui.Text(tr(option.label)).FontSize(12).Color(ink)
				})
			}
		}
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, &lucide.X).Clicked()
		if enabled(textButton(tr("Copy Structure"), outlineButton, &lucide.Clipboard), ready).Clicked() {
			w.copyText(e.view.sql)
		}
		if enabled(textButton(tr("Save SQL"), primaryButton, &lucide.Upload), ready).Clicked() {
			ui.After(func() { e.save(w) })
		}
	})
	if changed {
		ui.After(func() { e.load(w) })
	}
	if cancel || dismissed || closed {
		e.open = false
		e.loads++
	}
}

func (e *structureExport) save(w *workspace) {
	name := "structures"
	if len(e.nodes) == 1 {
		name = safeFileName(e.nodes[0].object.Name)
	}
	path, err := app.SaveFile(app.SaveFileOptions{SuggestedName: name + ".sql", DefaultExtension: "sql", Filters: []app.FileFilter{{Name: "SQL", Pattern: "*.sql"}}})
	if err != nil {
		w.reportPicker(err)
		return
	}
	if err := os.WriteFile(path, []byte(e.view.sql), 0o600); err != nil {
		w.toaster.Show(trf("Export failed: %s", err), "", ui.ToastError)
		return
	}
	w.tasks.say(w, "Exported", path)
}

// structureItems are the entries among the structure tools for a table.
func (s *sidebar) structureItems(menu *ui.MenuItems, n *treeNode) {
	w := s.workspace
	nodes := s.several(n, hasRows)
	if menu.Item(tr("Export Structure")).Icon(lucide.FileText).Clicked() {
		ui.After(func() { w.exportStructure(nodes) })
	}
	s.dictionaryItem(menu, n, nodes)
	if n.of != tableKind || n.at.isLinked() {
		return
	}
	if menu.Item(tr("Clone as New Table")).Icon(lucide.CopyPlus).Clicked() {
		ui.After(func() { w.cloneTables(copiedTables([]*treeNode{n}), false) })
	}
	s.upkeepItems(menu, n, func(name string, icon gfx.Icon, act func()) {
		if menu.Item(tr(name)).Icon(icon).Clicked() {
			ui.After(act)
		}
	})
}
