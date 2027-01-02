package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

var keyInks [primaryKey + 1]gfx.Color

// planStyle is how the statements are shown.
var planStyle components.CodeEditorStyle

var cautionInk, cautionFill, cautionLine gfx.Color

var _ = themed(func(pick shades) {
	keyInks = [primaryKey + 1]gfx.Color{
		noKey:      mutedInk,
		plainKey:   pick(gfx.RGB(21, 128, 61), gfx.RGB(134, 239, 172)),
		uniqueKey:  pick(gfx.RGB(220, 38, 38), gfx.RGB(248, 113, 113)),
		primaryKey: pick(gfx.RGB(217, 119, 6), gfx.RGB(251, 191, 36)),
	}
	planStyle = ddlStyle
	planStyle.TextInset = 0
	planStyle.Background = muted.WithAlpha(muted.Alpha * 0.4).Over(paper)
	cautionInk = pick(gfx.RGB(151, 60, 0), gfx.RGB(254, 230, 133))
	cautionFill, cautionLine = pick(gfx.RGBA(254, 243, 198, 0.5), gfx.RGBA(70, 25, 1, 0.3)), pick(gfx.RGB(254, 230, 133), gfx.RGB(123, 51, 6))
})

const structureControl = 24 // the height of what a cell or a bar holds

func (s *tableStructure) declare() {
	s.keepPlan()
	s.page.tab.editor.safety.declare()
	ui.Column().FillWidth().Basis(0).Grow(1).Pad(10).Gap(8).Children(func() {
		s.declareHeading()
		s.declareComment()
		if s.problem != "" {
			ui.Row().FillWidth().Shrink(0).PadX(6).PadY(5).Gap(8).Radius(6).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.1)).Items(ui.Center).Children(func() {
				ui.Paragraph(s.problem, 4).Basis(0).Grow(1).FontSize(11).Color(danger)
				if smallIcon(tr("Close"), lucide.X) {
					s.problem = ""
				}
			})
		}
		structureBox().Basis(0).Grow(1).Children(func() {
			s.declareBar()
			rule()
			ui.Column().FillWidth().Basis(0).Grow(1).PadTop(8).Children(s.declareTab)
		})
		s.declarePlan()
		ui.Row().FillWidth().Height(structureControl).Shrink(0).Gap(8).Justify(ui.End).Children(func() {
			ready := s.ready() && !s.page.tab.editor.safety.asking
			apply := "Apply Changes"
			if s.creating {
				apply = "Create Table"
			}
			if s.keep != nil {
				keep := ui.ButtonBase(tr("Keep draft")).Height(structureControl).Shrink(0).PadX(8).Radius(6).Items(ui.Center).Border(1, hairline).Background(raised).Focus(focusLook()).Disabled(!ready)
				keep.Children(func() { ui.Text(tr("Keep draft")).FontSize(11).Weight(gfx.WeightMedium).Color(faint(ink, ready)) })
				if keep.Clicked() {
					ui.After(s.keep)
				}
			}
			if structureButton(apply, lucide.Save, ready).Clicked() {
				s.apply(func(bool) {})
			}
		})
	})
}

func structureBox() ui.Box {
	return ui.Column().FillWidth().Radius(6).Border(1, hairline).Clip()
}

// structureButton is one of the page's black buttons.
func structureButton(label string, icon gfx.Icon, enabled bool) ui.Box {
	fill := primaryInk
	if !enabled {
		fill.Alpha *= 0.5
	}
	return ui.ButtonBase(tr(label)).Height(structureControl).Shrink(0).PadX(8).Gap(8).Radius(6).Items(ui.Center).Background(fill).Focus(focusLook()).Disabled(!enabled).Children(func() {
		ui.Icon(icon).Size(14, 14).Color(onPrimary)
		ui.Text(tr(label)).FontSize(11).Weight(gfx.WeightMedium).Color(onPrimary)
	})
}

func (s *tableStructure) declareHeading() {
	object := s.page.object
	schema := object.Schema
	if schema == object.Database { // the users of Oracle are both
		schema = ""
	}
	path := []string{object.ConnectionID, object.Database, schema, object.Name}
	if connection := s.page.tab.workspace.connection(object.ConnectionID); connection != nil {
		path[0] = connection.Name
	}
	path = slices.DeleteFunc(path, func(part string) bool { return part == "" }) // MySQL has no schemas
	ui.Row().FillWidth().Height(36).Shrink(0).PadX(6).Gap(8).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Items(ui.Center).Children(func() {
		ui.Icon(lucide.Database).Size(14, 14).Color(mutedInk)
		ui.Text(strings.Join(path, " / ")).FontSize(11).Weight(gfx.WeightMedium).Ellipsis().Basis(0).Grow(1)
		ui.Row().Height(20).PadX(8).Radius(10).Border(1, hairline).Items(ui.Center).Children(func() {
			ui.Text(s.limits().name).FontSize(12).Weight(gfx.WeightMedium)
		})
		if s.creating {
			return // there is nothing to read again
		}
		enabled := !s.loading && !s.saving
		refresh := ui.ButtonBase(tr("Refresh Structure")).Height(structureControl).PadX(8).Gap(8).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Disabled(!enabled)
		refresh.Children(func() {
			ui.Icon(lucide.RefreshCw).Size(14, 14).Color(faint(ink, enabled))
			ui.Text(tr("Refresh Structure")).FontSize(11).Weight(gfx.WeightMedium).Color(faint(ink, enabled))
		})
		if refresh.Clicked() {
			s.load()
		}
	})
}

func (s *tableStructure) declareComment() {
	if s.creating {
		ui.Row().Height(structureControl).Shrink(0).Gap(12).Items(ui.Center).Children(func() {
			ui.Text(tr("Table Name")).FontSize(11).Color(mutedInk).Shrink(0)
			ui.Row().Width(320).FillHeight().Children(func() {
				field := structureField(&s.page.object.Name, "Table Name", "Table Name", s.was != nil && !s.saving).Border(1, hairline)
				if s.focus == theTableName {
					field.RequestFocus()
					s.focus = 0
				}
			})
		})
	}
	ui.Row().Height(structureControl).Shrink(0).Gap(12).Items(ui.Center).Children(func() {
		ui.Text(tr("Comment")).FontSize(11).Color(mutedInk).Shrink(0)
		ui.Row().Width(320).FillHeight().Children(func() {
			structureField(&s.comment, "Comment", "Enter table comment...", s.was != nil && s.limits().comments).Border(1, hairline)
		})
	})
	if s.was != nil && s.mysql() {
		s.declareOptions()
	}
	if s.was != nil && s.was.Owner != "" {
		ui.Row().Height(structureControl).Shrink(0).Gap(4).Items(ui.Center).Children(func() {
			ui.Icon(lucide.UserRound).Size(12, 12).Color(mutedInk)
			ui.Text(tr("Owner")).FontSize(11).Color(mutedInk)
			ui.Text(s.was.Owner).FontSize(11).Mono().MarginLeft(8)
		})
	}
}

// declareOptions is how MySQL keeps the table.
func (s *tableStructure) declareOptions() {
	choices := &s.was.Choices
	row := func(label string, width float32, choice func()) {
		ui.Row().Height(structureControl).Shrink(0).Gap(8).Items(ui.Center).Children(func() {
			ui.Text(tr(label)).FontSize(11).Color(mutedInk).Shrink(0)
			ui.Row().Width(width).Radius(6).Border(1, hairline).Children(choice)
		})
	}
	ui.Flow().FillWidth().Shrink(0).Gap(12).Items(ui.Center).Children(func() {
		row("Storage engine", 180, func() {
			s.nameChoice("engine", "Storage engine", s.options.Engine, "Select a storage engine", choices.Engines, !s.saving, func(engine string) { s.options.Engine = engine })
		})
		row("Charset", 130, func() {
			s.nameChoice("charset", "Charset", s.options.Charset, "Charset", choices.charsets(), !s.saving, func(charset string) {
				if s.options.Charset = charset; !slices.Contains(choices.collations(charset), s.options.Collation) {
					s.options.Collation = ""
				}
			})
		})
		row("Collation", 220, func() {
			s.nameChoice("collation", "Collation", s.options.Collation, "Collation", choices.collations(s.options.Charset), !s.saving, func(collation string) { s.options.Collation = collation })
		})
	})
}

// nameChoice is a cell with a list of names behind it, which can be searched.
func (s *tableStructure) nameChoice(name, label, chosen, hint string, names []string, enabled bool, choose func(string)) {
	s.structureChoice(name, label, chosen, hint, 1, ink, enabled, ui.PopoverSpec{Width: 240, Align: ui.Start, Padding: 4}, func() {
		field := ui.TextField(&s.lists.query, tr(label), tr("Search...")).Icon(lucide.Search).FillWidth().Height(26).FontSize(11).AutoFocus()
		search, first, picked := strings.ToLower(strings.TrimSpace(s.lists.query.Text())), "", ""
		ui.Scroll().FillWidth().MaxHeight(260).MarginTop(4).Children(func() {
			for i, option := range names {
				if !strings.Contains(strings.ToLower(option), search) {
					continue
				}
				if first == "" {
					first = option
				}
				ui.KeyInt(i)
				if s.lists.listItem(option, ink, option == chosen) {
					picked = option
				}
			}
		})
		if field.Submitted() && first != "" {
			picked, s.lists.open = first, ""
		}
		if picked != "" {
			choose(picked)
		}
	})
}

// structureField is a line of text in a cell or a bar.
func structureField(text *string, label, placeholder string, enabled bool) ui.Box {
	field := ui.TextFieldBase(text, tr(label), tr(placeholder)).Basis(0).Grow(1).Height(structureControl).PadX(8).Radius(6).FontSize(11).
		Border(1, gfx.Color{}).Focused(ui.Look{}.Border(ring)).Disabled(!enabled)
	if !enabled {
		field.Color(faint(ink, false))
	}
	return field
}

var structureTabs = [...]struct {
	label string
	add   string // the button that adds one, "" for what can only be looked at
	hint  string // for its search
}{
	structureColumns:     {"Columns", "Add Column", "Search column"},
	structureIndexes:     {"Indexes", "Add Index", "Search index"},
	structureForeignKeys: {"Foreign Keys", "Add Foreign Key", ""},
	structureConstraints: {"Constraints", "", ""},
	structureTriggers:    {"Triggers", "Add Trigger", ""},
	structureDDL:         {"DDL", "", ""},
}

var structureTabOrder = []structureTab{structureDDL, structureColumns, structureIndexes, structureForeignKeys, structureConstraints, structureTriggers}

// declareBar chooses what of the table is shown, searches it and adds to it, below the
// choice where there is little room.
func (s *tableStructure) declareBar() {
	bar := func() ui.Box {
		return ui.Row().FillWidth().Height(42).Shrink(0).PadX(8).Gap(6).Items(ui.Center)
	}
	narrow := s.planWidth > 0 && s.planWidth < 740
	bar().Children(func() {
		ui.Row().Height(32).Shrink(0).Pad(3).Radius(6).Background(muted).Children(func() {
			for _, tab := range structureTabOrder {
				keys := tab == structureForeignKeys || tab == structureTriggers
				if tab == structureConstraints && !s.limits().constraints || s.limits().noIndexing && keys || s.creating && (tab == structureConstraints || tab == structureDDL) {
					continue
				}
				about := structureTabs[tab]
				color := ink.WithAlpha(0.6)
				button := ui.ButtonBase(tr(about.label)).FillHeight().PadX(7).Radius(5).Focus(focusLook())
				if s.tab == tab {
					color = ink
					button.Background(raised)
				}
				button.Children(func() { ui.Text(tr(about.label)).FontSize(14).Weight(gfx.WeightMedium).Color(color) })
				if button.Clicked() {
					s.tab, s.lists.open = tab, ""
					s.search.SetText("")
				}
			}
		})
		if !narrow {
			ui.Spacer()
			s.declareBarTools()
		}
	})
	if about := structureTabs[s.tab]; narrow && (about.hint+about.add != "" || s.tab == structureConstraints && s.page.tab.databaseType() == "oracle") {
		bar().Height(34).PadBottom(8).Justify(ui.End).Children(s.declareBarTools)
	}
}

// declareBarTools searches the open part and adds to it.
func (s *tableStructure) declareBarTools() {
	about := structureTabs[s.tab]
	if about.hint != "" {
		ui.Row().Size(160, structureControl).PadX(8).Gap(6).Radius(6).Border(1, hairline).Items(ui.Center).Children(func() {
			ui.Icon(lucide.Search).Size(12, 12).Color(mutedInk)
			ui.TextFieldBase(&s.search, tr(about.hint), tr(about.hint)).Basis(0).Grow(1).FontSize(11)
		})
	}
	able := s.tab != structureForeignKeys || s.limits().foreignKeys
	switch s.tab {
	case structureTriggers:
		able = s.limits().triggers
	case structureIndexes:
		able = !s.limits().noIndexing
	case structureConstraints:
		if s.page.tab.databaseType() == "oracle" {
			s.constraintTools()
		}
	}
	if about.add != "" && structureButton(about.add, lucide.Plus, s.was != nil && !s.saving && able).Clicked() {
		s.search.SetText("")
		switch s.tab {
		case structureColumns:
			s.addColumn()
		case structureIndexes:
			s.addIndex()
		case structureForeignKeys:
			s.addForeignKey()
		case structureTriggers:
			s.addTrigger()
		}
	}
}

func (s *tableStructure) declareTab() {
	ui.KeyInt(int(s.tab))
	switch {
	case s.failure != "":
		ui.Wrap(s.failure).FontSize(12).Color(danger).Pad(12)
	case s.was == nil:
		ui.Column().FillWidth().Basis(0).Grow(1).Center().Children(func() { ui.Spinner().Size(16, 16).Color(mutedInk) })
	case s.tab == structureColumns:
		s.declareColumns()
	case s.tab == structureIndexes:
		s.declareIndexes()
	case s.tab == structureForeignKeys:
		s.declareForeignKeys()
	case s.tab == structureConstraints && s.page.tab.databaseType() == "oracle":
		s.declareConstraints()
	case s.tab == structureConstraints:
		s.declareSeen(constraintsTab)
	case s.tab == structureTriggers && s.limits().triggers:
		s.declareTriggers()
	case s.tab == structureTriggers:
		s.declareSeen(triggersTab)
	case s.tab == structureDDL:
		s.declareSeen(ddlTab)
	}
}

// declareSeen shows what cannot be changed here, as the drawer beside the rows does.
func (s *tableStructure) declareSeen(tab infoTab) {
	drawer := &s.page.drawer
	drawer.tab = tab
	drawer.read(s.page, tab)
	drawer.declareLoaded(s.page)
}

// structureColumn is a column of one of the page's two tables.
type structureColumn struct {
	label  string
	width  float32
	center bool
}

// declareTable is a table with a heading that stays. row declares the cells of row i,
// each with cell.
func (s *tableStructure) declareTable(columns []structureColumn, heading float32, rows int, row func(i int, cell func(int) ui.Box)) {
	room, across, total := float32(0), float32(0), float32(0)
	if area := s.scrolls[s.tab]; area != nil {
		room, across = area.ViewportWidth, area.OffsetX
	}
	if room == 0 {
		ui.Canvas().RequestFrame() // the room is known once the table was laid out
	}
	for _, column := range columns {
		total += column.width
	}
	grow := max(room/total, 1)
	cell := func(i int) ui.Box {
		return ui.Row().Width(columns[i].width * grow).Shrink(0).FillHeight().PadX(6).Items(ui.Center).Clip().DrawOver(drawCellLines)
	}
	ui.Row().FillWidth().Height(heading).Shrink(0).Clip().Children(func() {
		ui.Row().Width(total * grow).Shrink(0).FillHeight().MarginLeft(-across).Children(func() {
			for i, column := range columns {
				head := cell(i).PadRight(1) // a long word may come up to the line
				if column.center {
					head.Justify(ui.Center)
				}
				head.Children(func() { ui.Wrap(tr(column.label)).FontSize(11).LineHeight(14.85).Weight(gfx.WeightBold) })
			}
		})
	})
	area := ui.Scroll().FillWidth().Basis(0).Grow(1).Sideways()
	s.scrolls[s.tab] = area.ScrollState()
	area.Children(func() {
		for i := range rows {
			row(i, cell)
		}
	})
}

func drawCellLines(d *ui.DrawContext) {
	r := d.Rect
	d.Canvas.Fill(gfx.Rect{X: r.X + r.Width - 1, Y: r.Y, Width: 1, Height: r.Height}, hairline)
	d.Canvas.Fill(gfx.Rect{X: r.X, Y: r.Y + r.Height - 1, Width: r.Width, Height: 1}, hairline)
}

const structureRowHeight = 33

// structureRow is a row of one of the tables, marked by its key on the left and by what
// happens to it.
func (s *tableStructure) structureRow(number int, key keyOf, dropped bool) ui.Box {
	ui.KeyInt(number)
	row := ui.Row().Height(structureRowHeight).Shrink(0)
	chosen := s.chosen == number
	if dropped {
		row.Background(danger.WithAlpha(0.05)).Opacity(0.6)
	} else if chosen {
		row.Background(ink.WithAlpha(0.075))
	}
	return row.DrawOver(func(d *ui.DrawContext) {
		bar := gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: 3, Height: d.Rect.Height - 1}
		if chosen {
			line := gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: d.Rect.Width, Height: 1}
			d.Canvas.Fill(line, mutedInk)
			line.Y += d.Rect.Height - 1
			d.Canvas.Fill(line, mutedInk)
			d.Canvas.Fill(bar, ink)
		} else if key != noKey {
			d.Canvas.Fill(bar, keyInks[key])
		}
	})
}

// structureIcon is an icon button of a row.
func structureIcon(label string, icon gfx.Icon, enabled bool) ui.Box {
	return ui.ButtonBase(label).Size(structureControl, structureControl).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(accent)).Tooltip(label).Disabled(!enabled).Children(func() {
		ui.Icon(icon).Size(14, 14).Color(faint(ink, enabled))
	})
}

// structureCheck is a check box of a row. It reports a change.
func structureCheck(checked *bool, label string, enabled bool) bool {
	return ui.Checkbox(checked, tr(label)).Size(14, 14).Disabled(!enabled).Changed()
}

// structureChoice is a cell with a list behind it, which shows text or else its hint, and
// how many were chosen when that is more than one. Only one list of the page is open.
func (s *tableStructure) structureChoice(name, label, text, hint string, chosen int, color gfx.Color, enabled bool, list ui.PopoverSpec, body func()) {
	button := ui.ButtonBase(tr(label)).Basis(0).Grow(1).Height(structureControl).PadX(9).Gap(4).Radius(6).Items(ui.Center).Justify(ui.Start).
		Hover(ui.Look{}.Background(accent)).Focus(focusLook()).Disabled(!enabled)
	button.Children(func() {
		shown, color := text, faint(color, enabled)
		if text == "" {
			shown = tr(hint)
		}
		ui.Text(shown).FontSize(11).Color(color).Ellipsis().Basis(0).Grow(1)
		if chosen > 1 {
			ui.Text(strconv.Itoa(chosen)).FontSize(11).Weight(gfx.WeightMedium).Color(mutedInk).MarginRight(4)
		}
		ui.Icon(lucide.ChevronDown).Size(14, 14).Color(faint(mutedInk, enabled))
	})
	s.lists.declareList(button, name, list, body)
}

// planHeight is how high the statements are, with the lines that are wrapped.
func (s *tableStructure) planHeight() float32 {
	cell, _ := ui.Canvas().CellSize(12)
	lines := 0
	for line := range strings.Lines(s.sql.sql) {
		lines += int(float32(textUnits(line))*cell/max(s.planWidth-20, 1)) + 1
	}
	return float32(lines)*20 + 20
}

// declarePlan shows the statements the drafts make, or what keeps them from it.
func (s *tableStructure) declarePlan() {
	box := structureBox().Shrink(0).DrawOver(func(d *ui.DrawContext) { s.planWidth = d.Rect.Width - 22 })
	if !s.folded {
		box.Height(160)
	}
	statements, warnings := s.plan.Statements, s.plan.Warnings
	box.Children(func() {
		ui.Row().FillWidth().Height(34).Shrink(0).PadX(6).Gap(6).Items(ui.Center).Children(func() {
			ui.Text(tr("SQL Preview")).FontSize(11).Weight(gfx.WeightMedium)
			if len(statements) > 0 && len(warnings) == 0 {
				ui.Row().Height(16).PadX(6).Gap(4).Radius(8).Border(1, hairline).Items(ui.Center).Children(func() {
					ui.Icon(lucide.Check).Size(10, 10).Color(ink)
					ui.Text(trIn("structureEditor.ready", "Ready")).FontSize(11).Weight(gfx.WeightMedium)
				})
			}
			ui.Row().Basis(0).Grow(1)
			fold, icon := "Collapse SQL Preview", lucide.ChevronDown
			if s.folded {
				fold, icon = "Expand SQL Preview", lucide.ChevronUp
			}
			if structureIcon(tr(fold), icon, true).Clicked() {
				s.folded = !s.folded
			}
			some := len(statements) > 0
			copied := ui.ButtonBase(tr("Copy SQL")).Height(structureControl).PadX(8).Gap(8).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Disabled(!some)
			copied.Children(func() {
				ui.Icon(lucide.Copy).Size(14, 14).Color(faint(ink, some))
				ui.Text(tr("Copy SQL")).FontSize(11).Color(faint(ink, some))
			})
			if copied.Clicked() {
				_ = app.SetClipboardText(s.sql.sql)
				s.page.tab.results.say(tr("Copied"))
			}
			ui.Row().Height(20).MinWidth(20).PadX(7).Radius(10).Center().Background(muted).Children(func() {
				ui.Text(strconv.Itoa(len(statements))).FontSize(12).Weight(gfx.WeightMedium)
			})
		})
		if s.folded {
			return
		}
		rule()
		if len(statements) == 0 && len(warnings) == 0 {
			ui.Column().FillWidth().Basis(0).Grow(1).Center().Children(func() { ui.Text(tr("No changes")).FontSize(11).Color(mutedInk) })
			return
		}
		ui.Column().FillWidth().Basis(0).Grow(1).Pad(10).Gap(8).Children(func() {
			if len(warnings) > 0 {
				ui.Scroll().FillWidth().MaxHeight(80).Shrink(0).Children(func() {
					ui.Column().FillWidth().Gap(4).Children(func() {
						for i, warning := range warnings {
							ui.KeyInt(i)
							ui.Row().FillWidth().PadX(6).PadY(5).Gap(6).Radius(6).Border(1, cautionLine).Background(cautionFill).Children(func() {
								ui.Icon(lucide.TriangleAlert).Size(14, 14).Color(cautionInk)
								ui.Wrap(said(warning)).Basis(0).Grow(1).FontSize(11).LineHeight(14.85).Color(cautionInk)
							})
						}
					})
				})
			}
			if s.plan.Rebuilds != "" {
				ui.Row().FillWidth().Shrink(0).PadX(6).PadY(5).Gap(6).Radius(6).Border(1, hairline).Background(muted).Children(func() {
					ui.Icon(lucide.Info).Size(14, 14).Color(ink)
					ui.Wrap(tr("SQLite retains an inert data snapshot as a backup, then rebuilds the table in one transaction and forcibly CASTs changed columns. Unrepresentable values may become 0/0.0; failures roll back.")).
						Basis(0).Grow(1).FontSize(11).LineHeight(14.85)
				})
			}
			if len(statements) > 0 {
				ui.Column().FillWidth().Height(s.planHeight()).Radius(6).Clip().PadY(10).Background(planStyle.Background).Children(func() {
					codeeditor.View("SQL Preview", &s.sql.view).FillWidth().Basis(0).Grow(1)
				})
			}
		})
	})
}
