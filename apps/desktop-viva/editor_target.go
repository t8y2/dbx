package main

import (
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// databases and schemas are the ones the sidebar's tree shows too.
func (core *coreSession) databases(at target) ([]string, error) {
	var databases []treeDatabase
	err := core.call("tree.databases", at, &databases)
	names := make([]string, len(databases))
	for i, database := range databases {
		names[i] = database.Name
	}
	return names, err
}

func (core *coreSession) schemas(at target) ([]string, error) {
	var schemas []treeSchema
	err := core.call("tree.schemas", at, &schemas)
	names := make([]string, len(schemas))
	for i, schema := range schemas {
		names[i] = schema.Name
	}
	return names, err
}

// targetBar is the right end of the editor's bar, which chooses what the tab queries.
type targetBar struct {
	connection, database, schema picker
}

// picker is a button that opens a list to search and choose from.
type picker struct {
	open    bool
	query   ui.Field
	names   []string
	from    target // what names were read for
	stale   bool   // names are to be read when the list is open
	loading bool
	failure string
}

func (b *targetBar) declare(tab *queryTab, narrow int) {
	w, at := tab.workspace, tab.at
	name, brand := tr("Select connection"), ""
	names := make([]string, len(w.connections))
	for i, connection := range w.connections {
		names[i] = connection.Name
		if connection.ID == at.ConnectionID {
			name, brand = connection.Name, w.connections[i].brand()
		}
	}
	b.connection.names = names
	if i, ok := b.connection.declare(pickerLook{brand: brand, label: name, strong: true, width: 384, search: "Search connections...", empty: "No matches"}, name); ok {
		chosen := w.connections[i]
		tab.retarget(target{ConnectionID: chosen.ID, Database: chosen.Database})
	}
	if takesRequests(tab.databaseType()) || vectorProducts[tab.databaseType()] != "" {
		return // all of a server is one place
	}

	b.database.load(w, target{ConnectionID: at.ConnectionID}, w.core.databases)
	look := pickerLook{icon: &lucide.Database, tint: databaseTint, label: at.Database, width: 239, search: "Search databases...", empty: "No matches"}
	if look.label == "" {
		look.label = tr("Select database")
	}
	if i, ok := b.database.declare(look, at.Database); ok {
		tab.retarget(target{ConnectionID: at.ConnectionID, Database: b.database.names[i]})
	}
	if narrow < 2 && at.Database != "" && (toolButton{icon: &lucide.X, label: "Clear database", tip: tr("Clear database"), color: mutedInk, hover: muted}).clicked() {
		tab.retarget(target{ConnectionID: at.ConnectionID})
	}
	if narrow < 2 && at.Database != "" {
		declareDefaultDatabase(w, at)
	}

	if narrow > 2 || !tab.hasSchemas() || !w.hasSchemas(at.ConnectionID) {
		return
	}
	b.schema.load(w, target{ConnectionID: at.ConnectionID, Database: at.Database}, w.core.schemas)
	look = pickerLook{icon: &EditorFolderClosed, tint: schemaTint, label: at.Schema, width: 239, search: "Search schemas...", empty: "No matches"}
	if look.label == "" {
		look.label = tr("Select schema")
	}
	if i, ok := b.schema.declare(look, at.Schema); ok {
		at.Schema = b.schema.names[i]
		tab.retarget(at)
	}
}

// declareDefaultDatabase is the button that makes the database of the tab the one its
// connection opens, and says when it is that (defaultDatabase.ts).
func declareDefaultDatabase(w *workspace, at target) {
	c := w.connection(at.ConnectionID)
	if c == nil {
		return
	}
	is, database := c.Database == at.Database, &at.Database
	if c.DatabaseType == "sqlite" || c.DatabaseType == "cloudflare-d1" {
		is = at.Database == "main"
	}
	label := trIn("editor.setDefaultDatabase", "Set Default")
	if is {
		label, database = trIn("editor.defaultDatabase", "Default"), nil
	}
	button := ui.ButtonBase(label).Height(24).PadX(8).Gap(4).Shrink(0).Radius(8).Items(ui.Center).Hover(ui.Look{}.Background(muted)).
		Disabled(is && (c.DatabaseType == "cloudflare-d1" || c.DatabaseType == "kingbase"))
	button.Children(func() {
		if is {
			ui.Icon(lucide.Check).Size(12, 12).Color(ink)
		}
		ui.Text(label).FontSize(11).Weight(gfx.WeightMedium).Color(ink)
	})
	if button.Clicked() {
		ui.After(func() { w.sidebar.setDefaultDatabase(at.ConnectionID, database) })
	}
}

// hasSchemas reports whether the databases of the connection have schemas to choose from.
func (tab *queryTab) hasSchemas() bool {
	kind := kindOf(tab.databaseType(), "")
	return kind == nil || kind.hasSchemas()
}

// hasSchemas reports whether the databases of a connection have schemas. It is false until
// that is known.
func (w *workspace) hasSchemas(connectionID string) bool {
	w.sidebar.contents.tableGroups(connectionID) // has the core asked
	return w.sidebar.contents.profiles[connectionID].Schemas
}

// retarget points the tab at another database. What it shows stays until the next run.
func (tab *queryTab) retarget(at target) {
	tab.at = at
	tab.editor.outcome = outcome{} // it was of another database
	tab.editor.focus = true
}

// load reads the names again when the list opens, and keeps the old ones until then.
func (p *picker) load(w *workspace, from target, read func(target) ([]string, error)) {
	if p.from != from {
		p.names, p.from, p.failure, p.stale, p.loading = nil, from, "", true, false
	}
	if !p.open || p.loading || !p.stale {
		return
	}
	p.loading, p.stale = true, false
	w.background.run(func() func() {
		names, err := read(from)
		return func() {
			if p.from != from {
				return
			}
			p.loading = false
			if err != nil {
				p.failure = err.Error()
				return
			}
			p.names = names
		}
	})
}

type pickerLook struct {
	brand         string // shows the picture of a database type in place of an icon
	icon          *gfx.Icon
	tint          ui.Color
	label         string
	strong        bool
	tight         bool // it has little room
	width         float32
	search, empty string
}

func (p *picker) toggle() {
	p.open = !p.open
	p.failure, p.stale = "", true
	p.query.SetText("")
}

// declare shows the button and its list, and reports the name that was chosen.
func (p *picker) declare(look pickerLook, selected string) (int, bool) {
	color, weight := mutedInk, gfx.WeightRegular
	if look.strong {
		color, weight = ink, gfx.WeightMedium
	}
	if p.open {
		color = ink
	}
	pad := float32(6)
	if look.tight {
		pad = 4
	}
	button := ui.ButtonBase(look.label).Height(24).PadX(pad).Gap(pad).Radius(8).Items(ui.Center).Shrink(1).MinWidth(26).Clip().
		Hover(ui.Look{}.Background(muted))
	if p.open {
		button = button.Background(muted)
	}
	button.Children(func() {
		if look.brand != "" {
			brandImage(look.brand, 14)
		} else if look.icon != nil {
			ui.Icon(*look.icon).Size(14, 14).Color(look.tint)
		}
		ui.Text(look.label).FontSize(12).Weight(weight).Color(color).Ellipsis().MinWidth(0)
		ui.Icon(lucide.ChevronDown).Size(14, 14).Color(faded(color, 0.6))
	})
	if button.Clicked() {
		p.toggle()
	}
	chosen := -1
	spec := ui.PopoverSpec{Width: look.width, Align: ui.End, Offset: 4, Padding: 6, Instant: true, Radius: 6}
	ui.Popover(button, &p.open, spec, func() {
		field := ui.TextField(&p.query, tr(look.search), tr(look.search)).Icon(lucide.Search).FillWidth().Height(26).AutoFocus()
		query := strings.ToLower(p.query.Text())
		shown := 0
		ui.Scroll().FillWidth().MaxHeight(320).Children(func() {
			for i, name := range p.names {
				if !strings.Contains(strings.ToLower(name), query) {
					continue
				}
				if shown++; shown == 1 && field.Submitted() {
					chosen = i // Enter takes the first
				}
				ui.KeyInt(i)
				row := ui.ButtonBase(name).FillWidth().Height(32).PadX(8).Gap(8).Radius(6).Items(ui.Center).Justify(ui.Start).
					Hover(ui.Look{}.Background(muted))
				if name == selected {
					row = row.Background(muted)
				}
				row.Children(func() {
					ui.Row().Size(14, 14).Shrink(0).Children(func() {
						if name == selected {
							ui.Icon(lucide.Check).Size(14, 14).Color(ink)
						}
					})
					if look.icon != nil {
						ui.Icon(*look.icon).Size(14, 14).Color(look.tint)
					}
					ui.Text(name).FontSize(14).Color(ink).Ellipsis()
				})
				if row.Clicked() {
					chosen = i
				}
			}
		})
		note := ""
		switch {
		case p.failure != "":
			note = p.failure
		case p.loading && p.names == nil:
			note = "Loading..."
		case shown == 0:
			note = look.empty
		}
		if note != "" {
			ui.Paragraph(note, 4).FontSize(12).Color(mutedInk)
		}
	})
	if chosen < 0 {
		return 0, false
	}
	p.open = false
	return chosen, true
}
