package main

import (
	"encoding/json"
	"errors"
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// visiblePicker chooses which schemas of a database the sidebar shows. The connection
// dialog has the same choice for a connection that is edited.
type visiblePicker struct {
	dialog connectionDialog // has the connection and the choice, and is never open itself
	before string           // what was visible
	loads  int
}

func (v *visiblePicker) items(s *sidebar, n *treeNode, item func(name string, icon gfx.Icon, act func())) {
	switch {
	case n.kind == connectionNode && s.offers(n, "visible"):
		label := "Visible Object Filter"
		if s.contents.profiles[n.at.ConnectionID].RootSchemas {
			label = "Schema Filter"
		}
		item(label, lucide.ListFilter, func() { s.workspace.filterObjects(n.at.ConnectionID) })
	case n.kind == databaseNode && s.offers(n, "visibleSchemas"):
		item("Schema Filter", lucide.ListFilter, func() { v.ask(s.workspace, n.at) })
	}
}

func (v *visiblePicker) ask(w *workspace, at target) {
	v.loads++
	load := v.loads
	w.background.run(func() func() {
		dialog, names, err := w.core.visibleChoices(at)
		return func() {
			if v.loads != load {
				return
			}
			if dialog.kind == nil {
				w.report(err)
				return
			}
			v.dialog = dialog
			v.dialog.databases.beginSchemas(&v.dialog.config, at.Database, names)
			v.dialog.databases.offersOthers = at.Database != ""
			if err != nil {
				v.dialog.databases.failure = said(err.Error())
			}
			v.before = v.dialog.config.visible()
		}
	})
}

// visibleChoices reads a saved connection and all schemas in one of its databases.
func (core *coreSession) visibleChoices(at target) (d connectionDialog, names []databaseChoice, err error) {
	saved, err := core.connectionDraft(at.ConnectionID)
	if err != nil {
		return d, nil, err
	}
	config, err := decodeConfig(saved.Config)
	if err != nil {
		return d, nil, err
	}
	kind := kindOf(config.DatabaseType, config.DriverProfile)
	if kind == nil {
		return d, nil, errors.New(trf("This client cannot edit %s connections", firstText(config.DriverLabel, config.DatabaseType)))
	}
	d.editing = true
	d.begin(kind, config)
	d.limits.load(&d.config, saved)
	err = core.call("connections.schemas", at, &names)
	return d, names, err
}

// visible is what is to be shown of a connection, to tell whether it changed.
func (c *connectionConfig) visible() string {
	visible, _ := json.Marshal([]any{c.VisibleDatabases, c.VisiblePatterns, c.VisibleSchemas})
	return string(visible)
}

func (v *visiblePicker) declare(s *sidebar) {
	if !v.dialog.databases.open {
		return
	}
	ui.Key("visible objects")
	v.dialog.databases.declare(&v.dialog)
	config, picker := &v.dialog.config, &v.dialog.databases
	if picker.open {
		return
	}
	if picker.saved && picker.others {
		picker.saved = false
		v.applyToOthers(s, config, picker.database, picker.chosen())
		return
	}
	if config.visible() == v.before {
		return
	}
	request := map[string]any{"id": config.ID, "databases": config.VisibleDatabases, "patterns": config.VisiblePatterns, "schemas": config.VisibleSchemas}
	ui.After(func() {
		s.changeConnection("connections.setVisible", request, func() {
			if root := s.connectionRoot(config.ID); root != nil && root.loaded {
				s.contents.refresh(root)
			}
		})
	})
}

// applyToOthers keeps the choice of the schemas of a database and gives it to the other
// databases that show.
func (v *visiblePicker) applyToOthers(s *sidebar, config *connectionConfig, database string, schemas []string) {
	own := "none"
	if config.visible() != v.before {
		own = "set"
		v.before = config.visible() // it is on its way
	}
	request := map[string]any{"id": config.ID, "database": database, "schemas": schemas, "own": own}
	ui.After(func() {
		s.changeConnection("connections.applyVisibleSchemas", request, func() {
			if root := s.connectionRoot(request["id"].(string)); root != nil && root.loaded {
				s.contents.refresh(root)
			}
		})
	})
}

// beginSchemas starts the choice of the schemas that show in a database.
func (p *databasePicker) beginSchemas(config *connectionConfig, database string, names []databaseChoice) {
	p.begin(true, config, names)
	p.production, p.schemas, p.database = false, true, database
	clear(p.selected)
	chosen, filtered := config.VisibleSchemas[database]
	for _, choice := range names {
		if filtered && slices.Contains(chosen, choice.Name) || !filtered && !choice.System {
			p.selected[choice.Name] = true
			p.showSystem = p.showSystem || choice.System
		}
	}
}
