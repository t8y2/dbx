package main

import (
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// structureInks color a type by its kind.
var structureInks map[typeKind]gfx.Color

var _ = themed(func(pick shades) {
	number, text := pick(gfx.RGB(37, 99, 235), gfx.RGB(147, 197, 253)), pick(gfx.RGB(21, 128, 61), gfx.RGB(134, 239, 172))
	structureInks = map[typeKind]gfx.Color{
		unknownType:    pick(gfx.RGB(115, 115, 35), gfx.RGB(212, 212, 134)),
		integerType:    number,
		booleanType:    number,
		numericType:    pick(gfx.RGB(99, 102, 209), gfx.RGB(165, 180, 252)),
		stringType:     text,
		structuredType: text,
		identifierType: text,
		temporalType:   pick(gfx.RGB(180, 83, 9), gfx.RGB(252, 211, 77)),
		binaryType:     pick(gfx.RGB(147, 51, 184), gfx.RGB(216, 180, 254)),
		spatialType:    pick(gfx.RGB(14, 116, 144), gfx.RGB(103, 232, 249)),
	}
})

func structureInk(dataType string) gfx.Color {
	kind := typeKindOf(dataType)
	if name := strings.ToLower(dataType); kind == stringType && (strings.HasPrefix(name, "character") || strings.HasPrefix(name, "enum")) {
		kind = unknownType // as the web client has it
	}
	return structureInks[kind]
}

const (
	draftPlace = iota
	draftActions
	draftName
	draftType
	draftLength
	draftNotNull
	draftKey
	draftDefault
	draftComment
	draftCharset
	draftCollation
	draftExtended
)

func columnTable() []structureColumn {
	return []structureColumn{
		draftPlace: {"#", 38, true}, draftActions: {"Actions", 86, true}, draftName: {trIn("structureEditor.columnName", "Column"), 168, false}, draftType: {"Type", 136, false},
		draftLength: {"Length", 82, false}, draftNotNull: {"Not null", 60, true}, draftKey: {"Primary Key", 52, true},
		draftDefault: {trIn("structureEditor.defaultValue", "Default"), 108, false}, draftComment: {"Comment", 220, false},
		draftCharset: {"Charset", 92, false}, draftCollation: {"Collation", 150, false}, draftExtended: {"Extended", 144, false},
	}
}

func (s *tableStructure) declareColumns() {
	search := strings.ToLower(strings.TrimSpace(s.search.Text()))
	shown := s.columns
	if search != "" {
		shown = slices.DeleteFunc(slices.Clone(shown), func(c *columnDraft) bool {
			return !strings.Contains(strings.ToLower(c.Name), search) && !strings.Contains(strings.ToLower(c.Comment), search)
		})
	}
	columns := columnTable()
	if slices.ContainsFunc(shown, func(c *columnDraft) bool { return c.Extra.Identity != nil }) {
		columns[draftExtended].width = 252 // the start and the step are beside the choice
	}
	if s.page.tab.databaseType() == "sqlserver" {
		columns[draftExtended].width = 300
	}
	if s.mysql() {
		columns[draftActions].width, columns[draftLength].width, columns[draftExtended].width = 92, 94, 270
	} else {
		columns = slices.Delete(columns, draftCharset, draftCollation+1)
	}
	if s.limits().noExtended {
		columns = columns[:len(columns)-1]
	}
	s.revealColumn(shown)
	s.declareTable(columns, 41, len(shown), func(i int, cell func(int) ui.Box) {
		s.declareColumn(shown[i], cell)
	})
}

// revealColumn scrolls to the column that was asked for, once the rows were laid out.
func (s *tableStructure) revealColumn(shown []*columnDraft) {
	if s.reveal == 0 {
		return
	}
	area := s.scrolls[structureColumns]
	if area == nil || area.Content < float32(len(shown))*structureRowHeight {
		ui.Canvas().RequestFrame()
		return
	}
	if i := slices.IndexFunc(shown, func(c *columnDraft) bool { return c.number == s.reveal }); i >= 0 {
		area.ScrollTo(float32(i)*structureRowHeight - (area.Viewport-structureRowHeight)/2)
		ui.Canvas().RequestFrame()
	}
	s.reveal = 0
}

func (s *tableStructure) declareColumn(c *columnDraft, cell func(int) ui.Box) {
	key, enabled := s.keyOf(c), !c.Dropped && !s.saving
	free := enabled && (c.Original == nil || s.limits().columns)
	typed := enabled && (c.Original == nil || !s.limits().fixedTypes)
	name := func(part string) string { return part + strconv.Itoa(c.number) }
	row, movable := s.structureRow(c.number, key, c.Dropped), s.limits().moves && s.search.Text() == ""
	if movable {
		s.declareDrop(row, c)
	}
	row.Children(func() {
		place := cell(draftPlace).Hit(ui.ID(), tr("Select column")).PadX(0).Justify(ui.Center).Gap(2)
		place.Children(func() {
			ui.Text(strconv.Itoa(s.columnAt(c.number) + 1)).FontSize(11).Color(mutedInk)
			if key != noKey {
				ui.Icon(KeyRound).Size(12, 12).Color(keyInks[key])
			}
		})
		if place.Clicked() && !c.Dropped {
			s.chosen = c.number
		}
		cell(draftActions).Gap(2).Children(func() {
			if s.limits().moves {
				s.declareGrip(c, movable && enabled)
			}
			if structureIcon(tr("Copy Column"), lucide.Copy, enabled).Clicked() {
				ui.After(func() { s.copyColumn(c) })
			}
			label, icon, able := "Drop", lucide.Trash2, !c.Key
			switch {
			case c.Original == nil:
				label, icon, able = "Remove", lucide.X, true
			case c.Dropped:
				label, icon = trIn("structureEditor.restore", "Restore"), lucide.RefreshCw
			}
			if structureIcon(tr(label), icon, able && !s.saving).Clicked() {
				ui.After(func() { s.dropColumn(c) })
			}
		})
		cell(draftName).Children(func() {
			field := structureField(&c.Name, trIn("structureEditor.columnName", "Column"), "", enabled)
			if key != noKey {
				field.Color(faint(keyInks[key], enabled)).Weight(gfx.WeightSemibold)
			}
			if s.focus == c.number {
				field.AutoFocus()
			}
			s.follow(field, c)
		})
		cell(draftType).Children(func() { s.declareType(c, name("type"), typed) })
		cell(draftLength).Children(func() {
			if c.isEnum() {
				s.declareEnum(c, name("values"), typed)
				return
			}
			base, _ := splitType(c.DataType)
			field := structureField(&c.length, "Length", "", typed && s.takesLength(base))
			if s.follow(field, c); field.Changed() {
				c.setLength()
			}
		})
		cell(draftNotNull).Justify(ui.Center).Children(func() {
			if notNull := !c.Nullable; structureCheck(&notNull, "Not null", free && !c.Key) {
				c.Nullable = !notNull
			}
		})
		cell(draftKey).Justify(ui.Center).Children(func() {
			if structureCheck(&c.Key, "Primary Key", enabled && (s.limits().columns || s.creating)) && c.Key {
				c.Nullable = false
			}
		})
		cell(draftDefault).Gap(4).Children(func() { s.declareDefault(c, name("default"), free) })
		cell(draftComment).Gap(4).Children(func() { s.declareComments(c, name("comment"), enabled && s.limits().comments) })
		extended := draftExtended
		if s.mysql() {
			s.declareCharset(c, name, enabled, cell)
		} else {
			extended = draftCharset // which are left out
		}
		if s.limits().noExtended {
			return
		}
		cell(extended).Gap(4).Children(func() {
			switch s.page.tab.databaseType() {
			case "mysql":
				s.declareMysqlExtra(c, name("counter"), enabled)
			case "sqlite":
				s.declareCounts(c, enabled)
			case "dameng":
				s.declareCounting(c, enabled, damengCounting)
			case "sqlserver":
				s.declareMssqlExtra(c, name("computed"), enabled)
			default:
				s.declareIdentity(c, name("identity"), enabled)
			}
		})
	})
}

// follow selects the row of the field that has the keyboard. The name of a new row gets it
// first.
func (s *tableStructure) follow(field ui.Box, c *columnDraft) {
	if c.Dropped || !field.State().Focused || s.focus != 0 && s.focus != c.number {
		return
	}
	s.focus = 0
	if s.chosen != c.number {
		s.chosen = c.number
		ui.Canvas().RequestFrame()
	}
}

func (s *tableStructure) declareType(c *columnDraft, name string, enabled bool) {
	base, _ := splitType(c.DataType)
	s.structureChoice(name, "Type", base, "Select or type...", 1, structureInk(c.DataType), enabled, ui.PopoverSpec{Width: 240, Align: ui.Start, Padding: 4}, func() {
		field := ui.TextField(&s.lists.query, tr("Type"), tr("Select or type...")).Icon(lucide.Search).FillWidth().Height(26).FontSize(11).AutoFocus()
		typed := strings.TrimSpace(s.lists.query.Text())
		search, chosen, first := strings.ToLower(typed), "", ""
		ui.Scroll().FillWidth().MaxHeight(260).MarginTop(4).Children(func() {
			for i := range s.was.Types {
				option := s.was.Types[i].Name
				if !strings.Contains(strings.ToLower(option), search) {
					continue
				}
				if first == "" {
					first = option
				}
				ui.KeyInt(i)
				if s.lists.listItem(option, structureInk(option), option == base) {
					chosen = option
				}
			}
			if typed != "" && !slices.ContainsFunc(s.was.Types, func(known dataType) bool { return known.Name == typed }) {
				if first == "" {
					first = typed
				}
				ui.KeyInt(len(s.was.Types))
				if s.lists.listItem(typed, structureInk(typed), false) {
					chosen = typed
				}
			}
		})
		if field.Submitted() && search != "" {
			chosen, s.lists.open = first, ""
		}
		if chosen != "" {
			c.setType(s, chosen)
		}
	})
}

// defaultPresets are what the list of the default offers, with the type that colors it.
var defaultPresets = [][2]string{
	{"''", "text"}, {"NULL", ""}, {"0", "int"}, {"1", "int"}, {"CURRENT_TIMESTAMP", "timestamp"}, {"CURRENT_DATE", "date"},
	{"now()", "timestamp"}, {"gen_random_uuid()", "uuid"},
}

// timePresets are those of MySQL and SQLite.
var timePresets = append(slices.Clone(defaultPresets[:6]), [2]string{"CURRENT_TIME", "time"})

var clickhousePresets = append(slices.Clone(defaultPresets[:4]), [2]string{"now()", "timestamp"}, [2]string{"today()", "date"})

var oraclePresets = append(slices.Clone(defaultPresets[:4]), [2]string{"SYSDATE", "date"}, [2]string{"SYSTIMESTAMP", "timestamp"}, defaultPresets[4])

func (s *tableStructure) declareDefault(c *columnDraft, name string, enabled bool) {
	field := structureField(&c.Default, trIn("structureEditor.defaultValue", "Default"), "", enabled)
	if c.Default != "" && !strings.EqualFold(strings.TrimSpace(c.Default), "null") {
		field.Color(faint(structureInk(c.DataType), enabled))
	}
	s.follow(field, c)
	button := structureIcon(tr("Default value presets"), lucide.ChevronDown, enabled)
	s.lists.declareList(button, name, ui.PopoverSpec{Width: 190, Align: ui.End, Padding: 4}, func() {
		for i, preset := range s.limits().presets {
			ui.KeyInt(i)
			color := mutedInk
			if preset[1] != "" {
				color = structureInk(preset[1])
			}
			if s.lists.listItem(preset[0], color, preset[0] == c.Default) {
				c.Default = preset[0]
			}
		}
	})
}

func (s *tableStructure) declareComments(c *columnDraft, name string, enabled bool) {
	s.follow(structureField(&c.Comment, "Comment", "", enabled), c)
	button := structureIcon(tr("Edit comment"), lucide.Maximize2, enabled)
	s.lists.declareList(button, name, ui.PopoverSpec{Width: 420, Align: ui.End, Padding: 10}, func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			ui.Text(tr("Edit comment")).FontSize(12).Weight(gfx.WeightMedium).Basis(0).Grow(1)
			ui.Text(c.Name).FontSize(11).Mono().Color(mutedInk).MaxWidth(176).Ellipsis()
		})
		ui.TextArea(&c.Comment, tr("Edit comment"), tr("Enter column comment...")).FillWidth().Height(144).MarginTop(8).FontSize(11).AutoFocus()
	})
}

var identityKinds = []struct{ generation, label string }{{"", "No"}, {"BY DEFAULT", "BY DEFAULT"}, {"ALWAYS", "ALWAYS"}}

func (s *tableStructure) declareIdentity(c *columnDraft, name string, enabled bool) {
	generation, label := "", tr("No")
	if c.Extra.Identity != nil {
		generation = c.Extra.Identity.Generation
		label = generation
	}
	ui.Row().Width(112).Shrink(0).Children(func() {
		s.structureChoice(name, "Extended", label, "", 1, ink, enabled, ui.PopoverSpec{Width: 140, Align: ui.Start, Padding: 4}, func() {
			for i, kind := range identityKinds {
				ui.KeyInt(i)
				if s.lists.listItem(tr(kind.label), ink, kind.generation == generation) {
					c.setIdentity(kind.generation)
				}
			}
		})
	})
	if c.Extra.Identity == nil {
		return
	}
	for _, number := range []struct {
		text  *string
		label string
	}{{&c.seed, "Seed"}, {&c.increment, trIn("structureEditor.identityIncrement", "Increment")}} {
		ui.Row().Width(56).Shrink(0).Children(func() {
			if structureField(number.text, number.label, number.label, enabled).Border(1, hairline).Changed() {
				c.setIdentity(generation)
			}
		})
	}
}

// declareMysqlExtra is what MySQL can fill a column with by itself. A computed column has
// neither, and keeps how it is computed.
func (s *tableStructure) declareMysqlExtra(c *columnDraft, name string, enabled bool) {
	if len(c.Extra.Generated) > 0 {
		structureText(tr("Virtual"))
		return
	}
	for _, option := range []struct {
		on    *bool
		label string
	}{{&c.Extra.AutoIncrement, "Auto Increment"}, {&c.Extra.OnUpdate, "Auto Update Time"}} {
		structureCheck(option.on, option.label, enabled)
		ui.Text(tr(option.label)).FontSize(11).Color(faint(ink, enabled)).Shrink(0).MarginRight(4)
		if option.on == &c.Extra.AutoIncrement && *option.on && s.was.Options.Counter != "" {
			s.declareCounter(name, enabled)
		}
	}
}

func (s *tableStructure) declareEnum(c *columnDraft, name string, enabled bool) {
	s.structureChoice(name, "Enum values", trf("%s values", strconv.Itoa(len(c.values))), "", 1, ink, enabled, ui.PopoverSpec{Width: 320, Align: ui.Start, Padding: 12}, func() {
		ui.Row().FillWidth().Items(ui.Center).Children(func() {
			ui.Text(tr("Enum values")).FontSize(14).Weight(gfx.WeightMedium).Basis(0).Grow(1)
			if s.rowCommand("Add value", lucide.Plus).Border(1, hairline).Clicked() {
				c.values = append(c.values, "")
			}
		})
		removed := -1
		ui.Scroll().FillWidth().MaxHeight(256).MarginTop(8).Children(func() {
			ui.Column().FillWidth().Gap(6).Children(func() {
				for i := range c.values {
					ui.KeyInt(i)
					ui.Row().FillWidth().Gap(6).Children(func() {
						structureField(&c.values[i], "Value", "Value (empty is allowed)", true).Border(1, hairline)
						if structureIcon(tr("Remove enum value"), lucide.Trash2, len(c.values) > 1).Clicked() {
							removed = i
						}
					})
				}
			})
		})
		if removed >= 0 {
			c.values = slices.Delete(c.values, removed, removed+1)
			ui.Canvas().RequestFrame()
		}
		c.DataType = enumType(c.values)
	})
}

// declareGrip is what a row is dragged by.
func (s *tableStructure) declareGrip(c *columnDraft, enabled bool) {
	c.grip = ui.ID()
	grip := ui.Row().Size(structureControl, structureControl).Shrink(0).Radius(6).Center().Hit(c.grip, tr("Drag to reorder column")).Tooltip(tr("Drag to reorder column"))
	if enabled {
		grip.Hover(ui.Look{}.Background(accent)).DragSource(&s.drag)
	}
	grip.Children(func() { ui.Icon(lucide.ListChevronsUpDown).Size(14, 14).Color(faint(ink, enabled)) })
}

// declareDrop lets a dragged row go above or below another.
func (s *tableStructure) declareDrop(row ui.Box, c *columnDraft) {
	c.hit = ui.ID()
	row.Hit(c.hit, "").DropTarget(&s.drag, nil, s.moveColumn)
	if s.drag.Dragging() && s.drag.Source() == c.grip {
		row.Opacity(0.4)
		return
	}
	if !s.drag.Dragging() || s.drag.Target() != c.hit {
		return
	}
	row.Draw(func(d *ui.DrawContext) {
		s.dropAfter = s.drag.At().Y >= d.Rect.Y+d.Rect.Height/2
		edge := gfx.Rect{X: d.Rect.X, Y: d.Rect.Y, Width: d.Rect.Width, Height: 2}
		if s.dropAfter {
			edge.Y += d.Rect.Height - 2
		}
		d.Canvas.Fill(edge, ring)
	})
}

// declareCounter is the button for the next number a table of MySQL counts on with.
func (s *tableStructure) declareCounter(name string, enabled bool) {
	button := structureIcon(trf("Next auto-increment value: %s", s.options.Counter), lucide.Pencil, enabled)
	s.lists.declareList(button, name, ui.PopoverSpec{Width: 320, Align: ui.Start, Padding: 12}, func() {
		ui.Text(tr("Next auto-increment value")).FontSize(12).Weight(gfx.WeightMedium)
		ui.Row().FillWidth().MarginY(8).Children(func() {
			structureField(&s.options.Counter, "Next auto-increment value", "", true).Mono().Border(1, hairline)
		})
		ui.Wrap(tr("For a nonempty table, do not set the counter below the maximum existing auto-increment value plus 1; compatible databases may ignore or reject a lower value.")).
			FontSize(12).LineHeight(18).Color(mutedInk)
	})
}

var countingType = regexp.MustCompile(`(?i)^(?:integer|int|tinyint|smallint|mediumint|bigint)\s*(?:\(|$)`)

// declareCounts is whether SQLite counts a column, which can be the only key alone.
func (s *tableStructure) declareCounts(c *columnDraft, enabled bool) {
	fits := c.Key && countingType.MatchString(strings.TrimSpace(c.DataType))
	taken := slices.ContainsFunc(s.columns, func(other *columnDraft) bool { return other != c && other.Key && other.Extra.AutoIncrement })
	on := fits && c.Extra.AutoIncrement
	if structureCheck(&on, "Auto Increment", enabled && fits && !taken) {
		c.Extra.AutoIncrement = on
	}
	ui.Text(tr("Auto Increment")).FontSize(11).Color(faint(ink, enabled && fits)).Shrink(0)
}

// declareCharset is the character set and the collation of a column with text.
func (s *tableStructure) declareCharset(c *columnDraft, name func(string) string, enabled bool, cell func(int) ui.Box) {
	enabled = enabled && mysqlText.MatchString(c.DataType)
	cell(draftCharset).PadX(4).Children(func() {
		s.nameChoice(name("charset"), "Charset", c.CharacterSet, "Charset", s.was.Choices.charsets(), enabled, func(charset string) {
			c.CharacterSet = charset
			if !slices.Contains(s.was.Choices.collations(charset), c.Collation) {
				c.Collation = ""
			}
		})
	})
	cell(draftCollation).PadX(4).Children(func() {
		s.nameChoice(name("collation"), "Collation", c.Collation, "Collation", s.was.Choices.collations(c.CharacterSet), enabled, func(collation string) { c.Collation = collation })
	})
}

var damengCounting = regexp.MustCompile(`(?i)^(?:tinyint|smallint|int|integer|bigint|(?:number|numeric|decimal|dec)\s*(?:\(\s*\d+\s*(?:,\s*0\s*)?\))?)$`)

// counts reports whether a column is filled with numbers by the server.
func (c *columnDraft) counts() bool { return c.Extra.AutoIncrement || c.Extra.Identity != nil }

// declareCounting is what a column of Dameng or SQL Server counts with. One column of a table can,
// and how is only said when it begins to.
func (s *tableStructure) declareCounting(c *columnDraft, enabled bool, types *regexp.Regexp) {
	fits := types.MatchString(strings.TrimSpace(c.DataType))
	if !fits && c.counts() {
		c.Extra.AutoIncrement, c.Extra.Identity = false, nil
	}
	taken := slices.ContainsFunc(s.columns, func(other *columnDraft) bool { return other != c && !other.Dropped && other.counts() })
	on := c.counts()
	if structureCheck(&on, "Auto Increment", enabled && fits && (on || !taken)) {
		if c.Extra.AutoIncrement = on; on {
			c.seed, c.increment, c.Nullable = firstText(c.seed, "1"), firstText(c.increment, "1"), false
			c.readCounting()
		} else {
			c.Extra.Identity = nil
		}
	}
	ui.Text(tr("Auto Increment")).FontSize(11).Color(faint(ink, enabled && fits)).Shrink(0)
	if !c.counts() {
		return
	}
	asked := enabled && !strings.Contains(strings.ToLower(string(c.Original)), `identity`)
	for _, number := range []struct {
		text  *string
		label string
	}{{&c.seed, "Seed"}, {&c.increment, trIn("structureEditor.identityIncrement", "Increment")}} {
		ui.Row().Width(56).Shrink(0).Children(func() {
			if structureField(number.text, number.label, number.label, asked).Border(1, hairline).Changed() {
				c.readCounting()
			}
		})
	}
}

// readCounting takes over the numbers that were typed for the identity.
func (c *columnDraft) readCounting() {
	number := func(text string) *int64 {
		if n, err := strconv.ParseInt(strings.TrimSpace(text), 10, 64); err == nil {
			return &n
		}
		return nil
	}
	c.Extra.Identity = &columnIdentity{Seed: number(c.seed), Increment: number(c.increment)}
}
