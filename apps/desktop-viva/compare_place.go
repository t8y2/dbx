package main

import (
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// compareSide is the source or the target of a comparison.
type compareSide struct {
	placeFields
	version   string
	versionOf target
	tables    []string // that can be compared
	tablesOf  target
	listing   bool
	lists     int // tells the reply of the last list from one it replaced
	trouble   string
}

// comparableConnections is which types of connections a comparison can have. They are
// asked for once.
type comparableConnections struct {
	types comparableTypes
	asked bool
}

func (c *comparableConnections) ask(w *workspace) {
	if c.asked {
		return
	}
	c.asked = true
	w.background.run(func() func() {
		var types comparableTypes
		err := w.core.call("compare.types", struct{}{}, &types)
		return func() {
			c.types = types
			w.report(err)
		}
	})
}

func (w *workspace) comparesSchemas(c *connection) bool {
	return slices.Contains(w.comparable.types.Schemas, c.DatabaseType)
}

func (w *workspace) comparesData(c *connection) bool {
	return slices.Contains(w.comparable.types.Data, c.DatabaseType)
}

// settled reports whether everything of the place is chosen.
func (s *compareSide) settled() bool {
	return !s.loading && s.at.Database != "" && (len(s.schemas) == 0 || s.at.Schema != "") && s.at == s.shown
}

// place is where the tables are. A database without schemas is its own, as the other
// clients have it.
func (s *compareSide) place() target {
	at := s.at
	if at.Schema == "" {
		at.Schema = at.Database
	}
	return at
}

// follow reads the lists again after another choice. then is called once they are there.
func (s *compareSide) follow(w *workspace, then func()) {
	if s.at.ConnectionID == s.shown.ConnectionID && s.at.Database == s.shown.Database {
		s.shown = s.at // another schema changes no list here
		return
	}
	s.placeFields.follow(w, then)
}

// readVersion asks for the version of the server, to tell which one this is.
func (s *compareSide) readVersion(w *workspace) {
	at := target{ConnectionID: s.at.ConnectionID, Database: s.at.Database}
	if at == s.versionOf || !s.settled() && s.at.Database == "" {
		return
	}
	s.versionOf, s.version = at, ""
	w.background.run(func() func() {
		var version string
		err := w.core.call("compare.version", at, &version)
		return func() {
			if s.versionOf == at && err == nil {
				s.version = version
			}
		}
	})
}

// readTables lists the tables of the place, and calls then once they are there.
func (s *compareSide) readTables(w *workspace, then func()) {
	if !s.settled() {
		if s.tablesOf != (target{}) {
			s.lists++
			s.tablesOf, s.tables, s.listing = target{}, nil, false
			then()
		}
		return
	}
	at := s.at
	if at == s.tablesOf {
		return
	}
	s.lists++
	list := s.lists
	s.tablesOf, s.tables, s.listing, s.trouble = at, nil, true, ""
	w.background.run(func() func() {
		names, err := w.core.comparableNames(at, false)
		return func() {
			if s.lists != list {
				return
			}
			s.tables, s.listing = names, false
			if err != nil {
				s.trouble = err.Error()
			}
			then()
		}
	})
}

func (core *coreSession) comparableNames(at target, routines bool) (names []string, err error) {
	err = core.call("compare.names", struct {
		target
		Routines bool `json:"routines"`
	}{at, routines}, &names)
	return names, err
}

// swapSides exchanges the source and the target.
func swapSides(from, to *compareSide) { *from, *to = *to, *from }

// declareChoices are the fields that choose the place. field puts a name over each.
func (s *compareSide) declareChoices(w *workspace, name string, usable func(*connection) bool, field func(label string, control func()), busy bool) {
	at := &s.at
	connection, database, schema := "Source Connection", "Source Database", "Source Schema"
	if name == "Target" {
		connection, database, schema = "Target Connection", "Target Database", "Target Schema"
	}
	field(tr("Connection"), func() { w.connectionChoice(connection, &at.ConnectionID, usable) })
	field(tr("Database"), func() {
		choice(database, tr("Select database"), &at.Database, s.databases, itself).Disabled(busy || len(s.databases) == 0)
	})
	if len(s.schemas) > 0 {
		field(tr("Schema"), func() {
			choice(schema, tr("Select schema"), &at.Schema, s.schemas, itself).Disabled(busy)
		})
	}
	for _, trouble := range []string{s.failure, s.trouble} {
		if trouble != "" {
			ui.Wrap(trouble).FontSize(12).LineHeight(16).Color(danger).FillWidth()
		}
	}
}

// endpointName names a place in the title of a result.
func (w *workspace) endpointName(at target) string {
	name := w.connectionName(at.ConnectionID)
	for _, part := range []string{at.Database, at.Schema} {
		if part != "" {
			name += " / " + part
		}
	}
	return name
}

// sideName is the title of one of the two sides.
func sideName(side string) string {
	if side == "Source" {
		return trIn("diff.source", "Source")
	}
	return trIn("diff.target", "Target")
}

// The colors of the two sides.
var sourceTint, targetTint = gfx.RGB(43, 127, 255), gfx.RGB(0, 201, 80)

// pickBox is the list of names to tick of TableMultiSelect.vue.
type pickBox struct {
	filter string
}

func (p *pickBox) declare(title, hint, none string, names []string, picked map[string]bool, icon nodeIcon, height float32, usable bool) (changed bool) {
	ui.Column().FillWidth().Pad(9).Gap(8).Radius(8).Border(1, hairline).Children(func() {
		count := 0
		for _, name := range names {
			if picked[name] {
				count++
			}
		}
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			fieldLabel(title)
			ui.Spacer()
			if len(names) > 0 {
				ui.Text(trf("%d/%d selected", count, len(names))).FontSize(11).Color(mutedInk)
			}
		})
		if len(names) == 0 {
			ui.Row().FillWidth().PadY(12).Center().Children(func() { smallText(tr(none)) })
			return
		}
		if len(names) > 5 {
			ui.TextField(&p.filter, hint, hint).FontSize(12).FillWidth().Height(28)
		}
		shown := nameFilter(p.filter)
		all := true
		for _, name := range names {
			all = all && (picked[name] || !shown(name))
		}
		label := tr("Select all")
		if all {
			label = tr("Deselect all")
		}
		if enabled(workButton(label, outlineButton, nil).Self(ui.Start), usable).Clicked() {
			for _, name := range names {
				if shown(name) {
					picked[name] = !all
				}
			}
			changed = true
		}
		ui.Scroll().FillWidth().MaxHeight(height).Radius(4).Border(1, hairline).Lazy().Children(func() {
			for _, name := range names {
				if !shown(name) {
					continue
				}
				ui.Key(name)
				on := picked[name]
				row := ui.ToggleBase(&on, name).Row().FillWidth().Height(28).Shrink(0).PadX(10).Gap(8).Items(ui.Center).Justify(ui.Start).
					Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Disabled(!usable)
				row.Children(func() {
					declareSquare(on)
					ui.Icon(*icon.icon).Size(14, 14).Shrink(0).Color(icon.color)
					ui.Text(name).FontSize(12).Color(ink).Ellipsis()
				})
				if row.Changed() {
					picked[name], changed = on, true
				}
			}
		})
	})
	return changed
}

// declareSquare is the box before a name that can be ticked.
func declareSquare(on bool) {
	icon, tint := lucide.Square, mutedInk.WithAlpha(0.4)
	if on {
		icon, tint = lucide.SquareCheckBig, primaryInk
	}
	ui.Icon(icon).Size(14, 14).Shrink(0).Color(tint)
}
