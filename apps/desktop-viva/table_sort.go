package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// sortBuilder writes ORDER BY from columns that are chosen.
type sortBuilder struct {
	table *tablePage
	open  bool
	rules []*sortRule
	lists lists
	made  int

	typed   string // the part of ORDER BY that is no column
	written string
	last    string // the text of the rules as they are in written
}

type sortRule struct {
	column          string
	descending, off bool
	number          int
}

func (b *sortBuilder) add(column string, descending bool) {
	b.made++
	b.rules = append(b.rules, &sortRule{column: column, descending: descending, number: b.made})
}

// follow has the one rule of a column that the rows were ordered by from its heading, or
// none, as the web client does.
func (b *sortBuilder) follow(by *columnSort, order string) {
	b.rules, b.typed, b.written = nil, "", order
	if by != nil {
		b.add(b.table.info.Table.Columns[by.column].Name, by.descending)
	}
	b.last = order
}

// begin opens the builder with the columns that are in ORDER BY.
func (b *sortBuilder) begin() {
	b.open = true
	if order := b.table.order.text(); order != b.written || len(b.rules) == 0 {
		b.rules, b.typed = nil, ""
		terms := splitOrder(order)
		for _, term := range terms {
			if by := b.table.info.orderedBy(term); by != nil {
				b.add(b.table.info.Table.Columns[by.column].Name, by.descending)
			}
		}
		if len(b.rules) != len(terms) {
			b.rules, b.typed = nil, order
		}
		if b.written = order; len(b.rules) == 0 {
			b.add("", false)
		}
		b.last = b.text()
	}
}

// text is ORDER BY as the rules have it. A column that was typed already is not added.
func (b *sortBuilder) text() string {
	terms, used := splitOrder(b.typed), map[string]bool{}
	for _, term := range terms {
		if by := b.table.info.orderedBy(term); by != nil {
			used[b.table.info.Table.Columns[by.column].Name] = true
		}
	}
	for _, rule := range b.rules {
		at := slices.IndexFunc(b.table.info.Table.Columns, func(c tableColumn) bool { return c.Name == rule.column })
		if rule.off || at < 0 || used[rule.column] {
			continue
		}
		used[rule.column] = true
		terms = append(terms, b.table.info.order(&columnSort{column: at, descending: rule.descending}))
	}
	return strings.Join(terms, ", ")
}

// splitOrder splits ORDER BY at its commas, except those in parentheses and quotes.
func splitOrder(order string) []string {
	var terms []string
	depth, start, quote := 0, 0, byte(0)
	end := func(at int) {
		if term := strings.TrimSpace(order[start:at]); term != "" {
			terms = append(terms, term)
		}
		start = at + 1
	}
	for i := range len(order) {
		switch c := order[i]; {
		case quote != 0:
			if c == quote {
				quote = 0
			}
		case c == '\'' || c == '"' || c == '`':
			quote = c
		case c == '(':
			depth++
		case c == ')':
			depth--
		case c == ',' && depth == 0:
			end(i)
		}
	}
	if start < len(order) {
		end(len(order))
	}
	return terms
}

func (b *sortBuilder) apply() {
	b.open = false
	b.table.apply()
}

func (b *sortBuilder) clear() {
	b.rules, b.typed, b.written, b.last = nil, "", "", ""
	b.table.order.set("")
	b.apply()
}

func (b *sortBuilder) declareButton() {
	count := 0
	if b.table.order.text() == b.written {
		for _, rule := range b.rules {
			if !rule.off && rule.column != "" {
				count++
			}
		}
	}
	button := builderButton("Sort", ArrowUpDown, count, count > 0 && b.table.query.OrderBy == b.written).Disabled(b.table.info == nil)
	if button.Clicked() {
		if b.open {
			b.open = false
		} else {
			b.begin()
		}
	}
	ui.Popover(button, &b.open, ui.PopoverSpec{Width: 526, Align: ui.Start, Offset: 4, Padding: 10, Instant: true, Radius: 6}, func() {
		ui.Column().FillWidth().Gap(8).Children(b.declare)
	})
	if b.open {
		if text := b.text(); text != b.last {
			b.last, b.written = text, text
			b.table.order.set(text)
		}
	}
}

func (b *sortBuilder) declare() {
	builderHeading("Sort", "Clear Sort", b.clear)
	reset, applied := declareSortRules(&b.lists, &b.rules, func() { b.add("", false) }, func(rule *sortRule, name string) {
		b.lists.columnChoice(b.table, name, rule.column, "Select a field", 276, !rule.off, func(column string) { rule.column = column })
	}, func() {
		b.last = b.text()
		b.written = b.last
		b.table.order.set(b.written)
		b.apply()
	})
	if reset {
		b.rules = nil
		b.add("", false)
	}
	if applied {
		b.apply()
	}
}

// declareSortRules shows the rules with the commands under them. choose shows the field of
// one, and only applies them after all others were turned off.
func declareSortRules(lists *lists, rules *[]*sortRule, add func(), choose func(rule *sortRule, name string), only func()) (reset, applied bool) {
	ui.Drag(&lists.drag)
	grips := make([]gfx.ID, len(*rules))
	move := func(from, to int) {
		if from >= 0 && from != to {
			moved := (*rules)[from]
			*rules = slices.Insert(slices.Delete(slices.Clone(*rules), from, from+1), to, moved)
		}
	}
	var removed *sortRule
	ready := true
	for i, rule := range *rules {
		ui.KeyInt(rule.number)
		ready = ready && (rule.off || rule.column != "")
		name := func(part string) string { return part + strconv.Itoa(rule.number) }
		row := ui.Row().FillWidth().Gap(6).Items(ui.Center)
		row.Hit(ui.ID(), "").DropTarget(&lists.drag, nil, func(source, _ gfx.ID) { move(slices.Index(grips, source), i) })
		row.Children(func() {
			grip := ui.ButtonBase(tr("Drag to reorder sort field")).Size(18, builderControl).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(accent)).Focus(focusLook())
			grips[i] = grip.N().ID
			grip.DragSource(&lists.drag).Children(func() { ui.Icon(lucide.GripVertical).Size(14, 14).Color(mutedInk) })
			if lists.drag.Dragging() && lists.drag.Source() == grips[i] {
				row.Opacity(0.4)
			}
			switch {
			case grip.Shortcut(0, "up") && i > 0:
				ui.After(func() { move(i, i-1) })
			case grip.Shortcut(0, "down") && i+1 < len(*rules):
				ui.After(func() { move(i, i+1) })
			}
			choose(rule, name("column"))
			direction := "ASC"
			if rule.descending {
				direction = "DESC"
			}
			lists.choice(name("direction"), "Direction", tr(direction), "", 104, !rule.off, ui.PopoverSpec{Width: 120, Align: ui.Start, Padding: 4}, func() {
				for i, option := range []string{"ASC", "DESC"} {
					ui.KeyInt(i)
					if lists.listItem(tr(option), ink, option == direction) {
						rule.descending = i == 1
					}
				}
			})
			ui.Row().Gap(2).Children(func() {
				if builderIcon("Sort by only this field", lucide.Focus, rule.column != "").Clicked() {
					for _, other := range *rules {
						other.off = other != rule
					}
					ui.After(only)
				}
				label, icon := "Disable sort field", lucide.Eye
				if rule.off {
					label, icon = "Enable sort field", lucide.EyeOff
				}
				if builderIcon(label, icon, true).Clicked() {
					rule.off = !rule.off
				}
				if builderIcon("Remove", lucide.X, true).Clicked() {
					removed = rule
				}
			})
		})
	}
	if removed != nil {
		*rules = slices.DeleteFunc(*rules, func(rule *sortRule) bool { return rule == removed })
		ui.Canvas().RequestFrame()
	}
	if len(*rules) == 0 {
		builderEmpty("Add a field to configure sorting.")
	}
	added, reset, applied := builderFooter("Add field", "Reset sort", "Apply Sort", ready)
	if added {
		add()
	}
	return reset, applied
}
