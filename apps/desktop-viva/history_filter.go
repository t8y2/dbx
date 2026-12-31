package main

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datepicker"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const dateLayout = "2006/01/02"

// dates is the chosen time range in words, or "".
func (f *historyFilter) dates() string {
	if f.from.IsZero() && f.to.IsZero() {
		return ""
	}
	from, to := "Start", "End"
	if !f.from.IsZero() {
		from = f.from.Format(time.DateOnly)
	}
	if !f.to.IsZero() {
		to = f.to.Format(time.DateOnly)
	}
	return from + " -> " + to
}

// historyDates is the panel that chooses a time range. It is applied as a whole.
type historyDates struct {
	open             bool
	from, to         time.Time
	fromPick, toPick *datepicker.DatePicker
}

func (d *historyDates) show(f *historyFilter) { d.open, d.from, d.to = true, f.from, f.to }

func (d *historyDates) declare(f *historyFilter) {
	button := narrowButton("Time range", lucide.CalendarClock, f.dates() != "")
	if button.Clicked() {
		if d.open {
			d.open = false
		} else {
			d.show(f)
		}
	}
	ui.Popover(button, &d.open, ui.PopoverSpec{Align: ui.End, Width: 280, Padding: 12, KeepOpenOnAnchor: true}, func() {
		if d.fromPick == nil {
			d.fromPick = datepicker.New().Layout(dateLayout).Placeholder("yyyy/mm/dd")
			d.toPick = datepicker.New().Layout(dateLayout).Placeholder("yyyy/mm/dd")
		}
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Text(tr("Time range")).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink)
			ui.Row().FillWidth().Gap(8).Items(ui.End).Children(func() {
				declareDate("Start date", d.fromPick, &d.from)
				ui.Text("->").FontSize(12).Color(mutedInk).PadBottom(8)
				declareDate("End date", d.toPick, &d.to)
			})
			valid := d.from.IsZero() || d.to.IsZero() || !d.from.After(d.to)
			if !valid {
				ui.Row().FillWidth().PadX(8).PadY(6).Radius(6).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.1)).Children(func() {
					ui.Text(tr("Start date cannot be later than end date")).FontSize(12).Color(danger)
				})
			}
			ui.Row().FillWidth().Gap(8).Items(ui.Center).PadTop(4).Children(func() {
				if smallButton("Clear", quietButton).Clicked() {
					d.from, d.to = time.Time{}, time.Time{}
					f.from, f.to = d.from, d.to
				}
				ui.Spacer()
				if smallButton("Cancel", outlineButton).Clicked() {
					d.open = false
				}
				if enabled(smallButton("Apply", primaryButton), valid).Clicked() {
					f.from, f.to, d.open = d.from, d.to, false
				}
			})
		})
	})
}

func declareDate(label string, picker *datepicker.DatePicker, date *time.Time) {
	ui.Column().Gap(4).Children(func() {
		ui.Text(tr(label)).FontSize(11).Color(mutedInk)
		picker.Labels(calendarWords()).View(tr(label), date).Size(112, 32).FontSize(12).PadX(8)
	})
}

// smallButton is textButton with the text of the panels.
func smallButton(label string, kind buttonKind) ui.Box {
	fill, edge, color := gfx.Color{}, gfx.Color{}, ink
	hover := ui.Look{}.Background(muted)
	switch kind {
	case outlineButton:
		fill, edge = raised, hairline
	case primaryButton:
		fill, edge, color, hover = primaryInk, primaryInk, onPrimary, ui.Look{}
	}
	button := ui.ButtonBase(tr(label)).Height(32).Shrink(0).PadX(8).Radius(6).Border(1, edge).Background(fill).Items(ui.Center).Hover(hover).Focus(focusLook())
	return button.Children(func() { ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(color) })
}

// historyScopes narrows the list to connections, and to databases of them.
type historyScopes struct {
	open        bool
	field       ui.Field
	known       []historyConnection
	connections []historyScope
	databases   []historyScope
}

func (s *historyScopes) load(w *workspace) {
	w.background.run(func() func() {
		known, err := w.core.historyConnections()
		return func() {
			if err == nil {
				s.known = known
			}
		}
	})
}

// choose narrows the list to connections and databases; none of them lists all.
func (s *historyScopes) choose(f *historyFilter, connections, databases []historyScope) {
	s.connections, s.databases = connections, databases
	f.scope++
}

// connection is the scope without its database.
func (s historyScope) connection() historyScope {
	s.Database = ""
	return s
}

func (s historyScope) same(other historyScope) bool {
	if s.Database != other.Database || s.ConnectionID != other.ConnectionID {
		return false
	}
	return s.ConnectionID != "" || s.ConnectionName == other.ConnectionName
}

func holdsScope(scopes []historyScope, scope historyScope) bool {
	return slices.ContainsFunc(scopes, scope.same)
}

func withoutScope(scopes []historyScope, scope historyScope) []historyScope {
	return slices.DeleteFunc(slices.Clone(scopes), scope.same)
}

// narrowed reports whether databases of a connection are chosen and not all of it.
func (s *historyScopes) narrowed(connection historyScope) bool {
	return slices.ContainsFunc(s.databases, func(database historyScope) bool { return database.connection().same(connection) })
}

func (s *historyScopes) toggleConnection(f *historyFilter, connection historyScope) {
	others := slices.DeleteFunc(slices.Clone(s.databases), func(database historyScope) bool { return database.connection().same(connection) })
	switch {
	case s.narrowed(connection):
		s.choose(f, s.connections, others)
	case holdsScope(s.connections, connection):
		s.choose(f, withoutScope(s.connections, connection), others)
	default:
		s.choose(f, append(slices.Clone(s.connections), connection), s.databases)
	}
}

func (s *historyScopes) toggleDatabase(f *historyFilter, database historyScope) {
	connection := database.connection()
	if holdsScope(s.databases, database) {
		s.choose(f, s.connections, withoutScope(s.databases, database))
		if !s.narrowed(connection) {
			s.connections = withoutScope(s.connections, connection)
		}
		return
	}
	connections := s.connections
	if !holdsScope(connections, connection) {
		connections = append(slices.Clone(connections), connection)
	}
	s.choose(f, connections, append(slices.Clone(s.databases), database))
}

// summary is what the list is narrowed to in words, or "".
func (s *historyScopes) summary() string {
	whole := 0
	for _, connection := range s.connections {
		if !s.narrowed(connection) {
			whole++
		}
	}
	var parts []string
	if whole > 0 {
		parts = append(parts, trf("%d connections", whole))
	}
	if n := len(s.databases); n > 0 {
		parts = append(parts, trf("%d databases", n))
	}
	return strings.Join(parts, " / ")
}

// options are the connections and databases the field finds. The databases are those of
// the chosen connections when there are any.
func (s *historyScopes) options() (connections, databases []historyScope) {
	query := strings.ToLower(strings.TrimSpace(s.field.Text()))
	has := func(text string) bool { return strings.Contains(strings.ToLower(text), query) }
	for _, known := range s.known {
		if has(known.ConnectionName) || slices.ContainsFunc(known.Databases, has) {
			connections = append(connections, known.historyScope)
		}
		if len(s.connections) > 0 && !holdsScope(s.connections, known.historyScope) {
			continue
		}
		for _, database := range known.Databases {
			if has(database) || has(known.ConnectionName) {
				databases = append(databases, historyScope{known.ConnectionID, known.ConnectionName, database})
			}
		}
	}
	return connections, databases
}

func (s *historyScopes) declare(w *workspace, f *historyFilter) {
	button := narrowButton("Connection and database", lucide.ListFilter, s.summary() != "")
	if button.Clicked() {
		s.open = !s.open
	}
	ui.Popover(button, &s.open, ui.PopoverSpec{Align: ui.End, Width: 290, Padding: 12, KeepOpenOnAnchor: true}, func() { s.declareChoices(w, f) })
}

func (s *historyScopes) declareChoices(w *workspace, f *historyFilter) {
	ui.Column().FillWidth().Children(func() {
		ui.Row().FillWidth().Height(24).Items(ui.Center).Children(func() {
			ui.Text(tr("Connection and database")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
			ui.Spacer()
			if enabled(scopeButton("Reset", quietButton).Height(24), s.summary() != "").Clicked() {
				s.choose(f, nil, nil)
			}
		})
		field := ui.Row().FillWidth().Height(28).MarginTop(18).PadX(7).Gap(8).Radius(6).Border(1, hairline).Background(paper).Items(ui.Center)
		field.Children(func() {
			ui.Icon(lucide.Search).Size(12, 12).Shrink(0).Color(mutedInk)
			ui.TextFieldBase(&s.field, tr("Search connections or databases..."), tr("Search connections or databases...")).Basis(0).Grow(1).FillHeight().FontSize(12).PlaceholderColor(mutedInk)
		})
		ui.Row().FillWidth().MarginTop(18).Gap(4).Children(func() {
			if scopeButton("All connections", outlineButton).Basis(0).Grow(1).Clicked() {
				s.choose(f, nil, nil)
			}
			tab := w.tab()
			if tab == nil {
				return
			}
			current := slices.IndexFunc(s.known, func(known historyConnection) bool { return known.ConnectionID == tab.at.ConnectionID })
			if current >= 0 && scopeButton("Current", outlineButton).Basis(0).Grow(1).Clicked() {
				known := s.known[current]
				var databases []historyScope
				if slices.Contains(known.Databases, tab.at.Database) {
					databases = []historyScope{{known.ConnectionID, known.ConnectionName, tab.at.Database}}
				}
				s.choose(f, []historyScope{known.historyScope}, databases)
				s.open = false
			}
		})
		connections, databases := s.options()
		scopeList("Connections", connections, func(scope historyScope) {
			count := 0
			for _, known := range s.known {
				if known.same(scope) {
					count = len(known.Databases)
				}
			}
			mark := noMark
			if s.narrowed(scope) {
				mark = partMark
			} else if holdsScope(s.connections, scope) {
				mark = wholeMark
			}
			if scopeRow(scope.ConnectionName, fmt.Sprint(count), mark) {
				s.toggleConnection(f, scope)
			}
		})
		scopeList("Databases", databases, func(scope historyScope) {
			mark := noMark
			if holdsScope(s.databases, scope) {
				mark = wholeMark
			}
			if scopeRow(scope.Database, scope.ConnectionName, mark) {
				s.toggleDatabase(f, scope)
			}
		})
	})
}

func scopeButton(label string, kind buttonKind) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(28).PadX(8).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	if kind == outlineButton {
		button.Background(raised).Border(1, hairline)
	}
	return button.Children(func() { ui.Text(tr(label)).FontSize(11).Weight(gfx.WeightMedium).Color(ink) })
}

func scopeList(title string, scopes []historyScope, row func(historyScope)) {
	ui.Text(tr(title)).FontSize(11).LineHeight(16).Weight(gfx.WeightMedium).Color(mutedInk).MarginTop(18)
	ui.Scroll().FillWidth().MaxHeight(128).MarginTop(14).Radius(6).Border(1, hairline).Children(func() {
		if len(scopes) == 0 {
			ui.Row().FillWidth().PadY(12).Justify(ui.Center).Children(func() {
				ui.Text(tr("No matching options")).FontSize(11).Color(mutedInk)
			})
		}
		for i, scope := range scopes {
			if i > 0 {
				rule()
			}
			ui.Key(title + scope.ConnectionID + "\x00" + scope.ConnectionName + "\x00" + scope.Database)
			row(scope)
		}
	})
}

type scopeMark uint8

const (
	noMark scopeMark = iota
	partMark
	wholeMark
)

func scopeRow(name, note string, mark scopeMark) bool {
	if name == "" {
		name = tr("Unknown connection")
	}
	row := ui.ButtonBase(name).FillWidth().Height(28).Shrink(0).PadX(8).Gap(8).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
	row.Children(func() {
		box := ui.Row().Size(16, 16).Shrink(0).Radius(6).Border(1, hairline).Center()
		if mark != noMark {
			box.Background(primaryInk).Border(1, primaryInk)
		}
		box.Children(func() {
			switch mark {
			case partMark:
				ui.Icon(lucide.Minus).Size(12, 12).Color(onPrimary)
			case wholeMark:
				ui.Icon(lucide.Check).Size(12, 12).Color(onPrimary)
			}
		})
		ui.Text(name).FontSize(12).Color(ink).Ellipsis().Basis(0).Grow(1).MinWidth(0)
		ui.Text(note).FontSize(10).Color(mutedInk).Ellipsis().Shrink(0).MaxWidth(96)
	})
	return row.Clicked()
}
