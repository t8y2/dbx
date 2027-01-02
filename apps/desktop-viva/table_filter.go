package main

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// filterBuilder writes WHERE from rules that are chosen. What was typed there before
// stays, and the rules are added to it.
type filterBuilder struct {
	table *tablePage
	open  bool
	rules []*filterRule
	lists lists
	made  int // numbers the rules
	// group is the number of the group rules are of. The others are kept aside, and are not
	// in the condition.
	group  int
	others []filterGroup
	values ruleValues
	focus  int // the rule whose value takes the keyboard next

	typed   string // what WHERE was before the rules
	written string // what the rules made of it
	count   int    // how many rules are in it
	asked   string // the request written is the answer to
	asking  bool
	// waiting applies the rules once WHERE has the last of them.
	waiting bool
}

type filterGroup struct {
	number int
	rules  []*filterRule
}

type filterRule struct {
	Column string `json:"column"`
	Mode   string `json:"mode"`
	Value  string `json:"value"`
	End    string `json:"end"`
	Or     bool   `json:"or"`

	number int
	off    bool
}

// filterModes are the ways to compare in words.
var filterModes = map[string]string{
	"equals": "Equals", "not-equals": "Does not equal", "like": "Contains", "not-like": "Does not contain",
	"like-pattern": "Matches LIKE pattern", "not-like-pattern": "Does not match LIKE pattern",
	"ilike": "Contains (case insensitive)", "not-ilike": "Does not contain (case insensitive)",
	"begins-with": "Starts with", "ends-with": "Ends with", "not-begins-with": "Does not start with", "not-ends-with": "Does not end with",
	"greater-than": "Greater than", "greater-than-or-equal": "Greater than or equal to", "less-than": "Less than",
	"less-than-or-equal": "Less than or equal to", "in": "In list", "not-in": "Not in list", "between": "Within range",
	"not-between": "Outside range", "is-null": "Is NULL", "is-not-null": "Is not NULL",
	"is-blank": "Is blank (NULL or empty)", "is-not-blank": "Is not blank (not NULL and not empty)",
}

func (r *filterRule) takesList() bool  { return r.Mode == "in" || r.Mode == "not-in" }
func (r *filterRule) takesRange() bool { return r.Mode == "between" || r.Mode == "not-between" }
func (r *filterRule) takesNothing() bool {
	return strings.HasPrefix(r.Mode, "is-")
}

func (r *filterRule) complete() bool {
	return r.Column != "" && (r.takesNothing() || strings.TrimSpace(r.Value) != "" && (!r.takesRange() || strings.TrimSpace(r.End) != ""))
}

func (b *filterBuilder) add() *filterRule {
	b.made++
	rule := &filterRule{Mode: "equals", number: b.made}
	b.rules = append(b.rules, rule)
	return rule
}

// begin opens the builder. The rules are kept while WHERE is what they made of it.
func (b *filterBuilder) begin() {
	b.open, b.values.builder = true, b
	b.group = max(b.group, 1)
	if where := b.table.where.text(); where != b.written || len(b.rules) == 0 {
		b.rules, b.typed, b.count = nil, where, 0
		rule := b.add()
		if where == "" {
			rule.Column = b.table.selectedColumn()
		}
		b.asked, b.written = b.request(), where
	}
	if last := b.rules[len(b.rules)-1]; last.Column != "" {
		b.focus = last.number
	}
}

// filters reports whether a rule that is used is on column, as long as WHERE is what the
// rules made of it.
func (b *filterBuilder) filters(column string) bool {
	return b.table.where.text() == b.written && slices.ContainsFunc(b.rules, func(r *filterRule) bool {
		return r.Column == column && !r.off && r.complete()
	})
}

// selectedColumn is the column the selection in the grid is in, when it is in one.
func (t *tablePage) selectedColumn() string {
	current := t.tab.results.current()
	if current == nil {
		return ""
	}
	if selected, ok := current.grid.grid.Selection.Range(); ok && selected.From.Column == selected.To.Column {
		return current.result.Columns[current.grid.set.column(selected.From.Column)]
	}
	return ""
}

func (b *filterBuilder) request() string {
	used := []*filterRule{}
	for _, rule := range b.rules {
		if !rule.off {
			used = append(used, rule)
		}
	}
	request, _ := json.Marshal(struct {
		target
		Table json.RawMessage `json:"table"`
		Typed string          `json:"typed"`
		Rules []*filterRule   `json:"rules"`
	}{b.table.object.target, b.table.info.Table.raw, b.typed, used})
	return string(request)
}

// write keeps WHERE as the rules have it. The core makes the text, one request at a time.
func (b *filterBuilder) write() {
	if b.asking || b.table.info == nil {
		return
	}
	request := b.request()
	if request == b.asked {
		if b.waiting {
			b.waiting = false
			b.open = false
			b.table.apply()
		}
		return
	}
	b.asking = true
	w := b.table.tab.workspace
	w.background.run(func() func() {
		var filter struct {
			Where string `json:"where"`
			Count int    `json:"count"`
		}
		err := w.core.call("table.filter", json.RawMessage(request), &filter)
		return func() {
			b.asking, b.asked = false, request
			if err != nil {
				b.waiting = false
				w.report(err)
				return
			}
			b.written, b.count = filter.Where, filter.Count
			b.table.where.set(filter.Where)
		}
	})
}

// clear drops the rules and the whole condition with them.
func (b *filterBuilder) clear() {
	b.open, b.rules, b.typed, b.written, b.count, b.asked = false, nil, "", "", 0, ""
	b.group, b.others = 1, nil
	b.table.where.set("")
	b.table.apply()
}

// showGroup has the rules of another group in place of these, which are kept unless they
// are to be dropped.
func (b *filterBuilder) showGroup(number int, drop bool) {
	if !drop {
		b.others = append(b.others, filterGroup{b.group, b.rules})
	}
	b.group, b.rules = number, nil
	if at := slices.IndexFunc(b.others, func(group filterGroup) bool { return group.number == number }); at >= 0 {
		b.rules = b.others[at].rules
		b.others = slices.Delete(b.others, at, at+1)
	}
	if len(b.rules) == 0 {
		b.add()
	}
	slices.SortFunc(b.others, func(a, b filterGroup) int { return a.number - b.number })
}

// groups are the numbers of all groups.
func (b *filterBuilder) groups() []int {
	numbers := []int{b.group}
	for _, group := range b.others {
		numbers = append(numbers, group.number)
	}
	slices.Sort(numbers)
	return numbers
}

// only turns the other rules off and applies this one.
func (b *filterBuilder) only(rule *filterRule) {
	for _, other := range b.rules {
		other.off = other != rule
	}
	b.waiting = true
}

const (
	builderControl     = 28
	builderColumnWidth = 88
	builderModeWidth   = 92
	builderValueWidth  = 178
)

// declareButton is the button before WHERE and the builder under it.
func (b *filterBuilder) declareButton() {
	count := 0
	if b.table.where.text() == b.written {
		count = b.count
	}
	button := builderButton("Filter", lucide.Funnel, count, count > 0 && b.table.query.Where == b.written).Disabled(b.table.info == nil)
	if button.Clicked() {
		if b.open {
			b.open = false
		} else {
			b.begin()
		}
	}
	ui.Popover(button, &b.open, ui.PopoverSpec{Width: 510, Align: ui.Start, Offset: 4, Padding: 10, Instant: true, Radius: 6}, func() {
		ui.Column().FillWidth().Gap(8).Children(b.declare)
	})
	if b.open || b.waiting {
		b.write()
	}
}

// builderButton is a button that opens a builder, with how many of its rules are used.
// applied is set while the rows on screen were read with them.
func builderButton(label string, icon gfx.Icon, count int, applied bool) ui.Box {
	line, fill, hover, tint := hairline, gfx.Color{}, accent, mutedInk
	if applied {
		line, fill, hover, tint = primaryInk.WithAlpha(0.4), primaryInk.WithAlpha(0.1), primaryInk.WithAlpha(0.15), primaryInk
	}
	button := ui.ButtonBase(tr(label)).Size(20, 20).Shrink(0).MarginRight(4).Radius(6).Border(1, line).Background(fill).Center().Hover(ui.Look{}.Background(hover)).Children(func() {
		ui.Icon(icon).Size(12, 12).Color(tint)
	})
	if count > 0 {
		button.DrawOver(func(d *ui.DrawContext) {
			spot := gfx.Rect{X: d.Rect.X + d.Rect.Width - 10, Y: d.Rect.Y - 3, Width: 14, Height: 14}
			d.Canvas.Rounded(spot, 7, primaryInk)
			d.Canvas.LabelAligned(strconv.Itoa(count), spot, gfx.TextStyle{Size: 9, Weight: gfx.WeightMedium, Color: onPrimary}, gfx.AlignCenter)
		})
	}
	return button
}

func (b *filterBuilder) declare() {
	builderHeading("Filter", "Clear Filter", b.clear)
	b.declareGroups()
	var removed *filterRule
	for i, rule := range b.rules {
		ui.KeyInt(rule.number)
		ui.Column().FillWidth().Gap(6).Children(func() {
			if i > 0 {
				word := "AND"
				if rule.Or {
					word = "OR"
				}
				ui.Row().FillWidth().Justify(ui.Center).Children(func() {
					join := ui.ButtonBase(tr("AND or OR")).Height(20).PadX(8).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(accent))
					join.Children(func() { ui.Text(tr(word)).FontSize(11).Weight(gfx.WeightMedium) })
					if join.Clicked() {
						rule.Or = !rule.Or
					}
				})
			}
			if b.declareRule(rule) {
				removed = rule
			}
		})
	}
	if removed != nil {
		b.rules = slices.DeleteFunc(b.rules, func(rule *filterRule) bool { return rule == removed })
		ui.Canvas().RequestFrame()
	}
	if len(b.rules) == 0 {
		builderEmpty("Add a rule to start filtering rows.")
	}
	added, reset, applied := builderFooter("Add rule", "Reset rules", "Apply Filter", true)
	if added {
		b.add()
	}
	if reset {
		b.rules = nil
		b.add()
	}
	if applied {
		b.waiting = true
	}
}

// declareGroups chooses the group of rules.
func (b *filterBuilder) declareGroups() {
	numbers, title := b.groups(), func(number int) string { return trf("Group %s", strconv.Itoa(number)) }
	ui.Row().FillWidth().PadX(8).Gap(6).Items(ui.Center).Children(func() {
		b.lists.choice("group", "Filter group", title(b.group), "", 96, len(numbers) > 1, ui.PopoverSpec{Width: 140, Align: ui.Start, Padding: 4}, func() {
			for _, number := range numbers {
				ui.KeyInt(number)
				if b.lists.listItem(title(number), ink, number == b.group) && number != b.group {
					ui.After(func() { b.showGroup(number, false) })
				}
			}
		})
		if builderIcon("Add filter group", lucide.Plus, true).Clicked() {
			ui.After(func() { b.showGroup(numbers[len(numbers)-1]+1, false) })
		}
		if len(b.others) > 0 && builderIcon("Delete filter group", lucide.Trash2, true).Clicked() {
			ui.After(func() { b.showGroup(b.others[0].number, true) })
		}
		used := slices.ContainsFunc(b.rules, func(rule *filterRule) bool { return rule.Column != "" })
		off := !slices.ContainsFunc(b.rules, func(rule *filterRule) bool { return !rule.off })
		label, icon := "Disable this group's rules", lucide.EyeOff
		if off {
			label, icon = "Enable this group's rules", lucide.Eye
		}
		all := builderCommand(label, &icon).Disabled(!used)
		if !used {
			all.Opacity(0.5)
		}
		if all.Clicked() {
			for _, rule := range b.rules {
				rule.off = !off
			}
		}
	})
}

// declareRule reports that the rule is to be removed.
func (b *filterBuilder) declareRule(rule *filterRule) (removed bool) {
	name := func(part string) string { return part + strconv.Itoa(rule.number) }
	enabled := !rule.off
	ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
		b.lists.columnChoice(b.table, name("column"), rule.Column, "Column", builderColumnWidth, enabled, func(column string) {
			rule.Column, b.focus = column, rule.number
		})
		b.lists.choice(name("mode"), "Comparison", tr(filterModes[rule.Mode]), "", builderModeWidth, enabled, ui.PopoverSpec{Width: 284, Align: ui.Start, Padding: 4}, func() {
			ui.Scroll().FillWidth().MaxHeight(320).Children(func() {
				for i, mode := range b.table.info.Filters {
					ui.KeyInt(i)
					if b.lists.listItem(tr(filterModes[mode]), ink, mode == rule.Mode) {
						rule.Mode, b.focus = mode, rule.number
					}
				}
			})
		})
		below := rule.takesList() || rule.takesRange()
		ui.Row().Basis(0).Grow(1).MinWidth(builderValueWidth).Gap(6).Children(func() {
			switch {
			case rule.takesNothing():
				ui.Text(tr("No value needed")).FontSize(12).Color(mutedInk).PadX(4)
			case !below:
				b.declareValue(rule, &rule.Value, "Value", true)
				b.offer(name("values"), rule, &rule.Value)
			}
		})
		ui.Row().Gap(2).Children(func() {
			if builderIcon("Filter only this rule", lucide.Focus, rule.complete()).Clicked() {
				b.only(rule)
			}
			label, icon := "Disable rule", lucide.Eye
			if rule.off {
				label, icon = "Enable rule", lucide.EyeOff
			}
			if builderIcon(label, icon, true).Clicked() {
				rule.off = !rule.off
			}
			removed = builderIcon("Remove", lucide.X, true).Clicked()
		})
	})
	switch {
	case rule.takesRange():
		ui.Row().FillWidth().Gap(6).Children(func() {
			b.declareValue(rule, &rule.Value, "Start value", true)
			b.offer(name("values"), rule, &rule.Value)
			b.declareValue(rule, &rule.End, "End value", false)
			b.offer(name("ends"), rule, &rule.End)
		})
	case rule.takesList():
		ui.Row().FillWidth().Gap(6).Children(func() {
			area := ui.TextArea(&rule.Value, tr("Values"), tr("Values (comma or newline separated)")).Basis(0).Grow(1).Height(52).FontSize(12).Disabled(!enabled)
			b.takeFocus(area, rule)
			b.offer(name("values"), rule, &rule.Value)
		})
	}
	return removed
}

// offer puts the button for the values of the column beside a value.
func (b *filterBuilder) offer(name string, rule *filterRule, text *string) {
	if rule.Column != "" {
		b.values.declareButton(name, rule, text)
	}
}

func (b *filterBuilder) declareValue(rule *filterRule, text *string, label string, first bool) {
	field := ui.TextFieldBase(text, tr(label), tr(label)).Basis(0).Grow(1).Height(builderControl).PadX(10).Radius(6).FontSize(12).
		Border(1, hairline).Focused(ui.Look{}.Border(ring)).Disabled(rule.off)
	if first {
		b.takeFocus(field, rule)
	}
	if field.Submitted() {
		b.waiting = true
	}
}

func (b *filterBuilder) takeFocus(field ui.Box, rule *filterRule) {
	if b.focus == rule.number && !rule.off {
		b.focus = 0
		ui.Canvas().RequestFocus(field.N().ID)
	}
}

func builderHeading(title, clear string, cleared func()) {
	ui.Row().FillWidth().Height(builderControl).Items(ui.Center).Children(func() {
		ui.Text(tr(title)).FontSize(12).Weight(gfx.WeightMedium).Basis(0).Grow(1)
		if builderCommand(clear, &lucide.Trash2).Clicked() {
			ui.After(cleared)
		}
	})
}

func builderEmpty(text string) {
	ui.Row().FillWidth().PadY(12).Radius(6).Border(1, hairline).Justify(ui.Center).Children(func() { ui.Text(tr(text)).FontSize(12).Color(mutedInk) })
}

func builderCommand(label string, icon *gfx.Icon) ui.Box {
	return ui.ButtonBase(tr(label)).Height(builderControl).Shrink(0).PadX(8).Gap(8).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(accent)).Focus(focusLook()).Children(func() {
		if icon != nil {
			ui.Icon(*icon).Size(14, 14).Color(ink)
		}
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium)
	})
}

func builderFooter(add, reset, apply string, ready bool) (added, cleared, applied bool) {
	ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
		added = builderCommand(add, &lucide.Plus).Clicked()
		ui.Spacer()
		cleared = builderCommand(reset, nil).Clicked()
		applied = builderApply(apply, ready).Clicked()
	})
	return added, cleared, applied
}

// builderApply is the black button that takes over what was chosen.
func builderApply(label string, ready bool) ui.Box {
	fill := primaryInk
	if !ready {
		fill.Alpha *= 0.5
	}
	return ui.ButtonBase(tr(label)).Height(builderControl).Shrink(0).PadX(12).Radius(6).Items(ui.Center).Background(fill).Focus(focusLook()).Disabled(!ready).Children(func() {
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(onPrimary)
	})
}

func builderIcon(label string, icon gfx.Icon, enabled bool) ui.Box {
	return ui.ButtonBase(tr(label)).Size(builderControl, builderControl).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(accent)).Tooltip(tr(label)).Disabled(!enabled).Children(func() {
		ui.Icon(icon).Size(14, 14).Color(faint(ink, enabled))
	})
}

// choice is a button of a builder with a list behind it. It shows text, or a hint.
func (l *lists) choice(name, label, text, hint string, width float32, enabled bool, spec ui.PopoverSpec, body func()) ui.Box {
	button := ui.ButtonBase(tr(label)).Width(width).Shrink(0).Height(builderControl).PadX(9).Gap(4).Radius(6).Border(1, hairline).Items(ui.Center).Justify(ui.Start).
		Hover(ui.Look{}.Background(accent)).Focus(focusLook()).Disabled(!enabled)
	button.Children(func() {
		shown, color := text, ink
		if text == "" {
			shown, color = tr(hint), mutedInk
		}
		ui.Text(shown).FontSize(12).Color(faint(color, enabled)).Ellipsis().Basis(0).Grow(1)
		ui.Icon(lucide.ChevronDown).Size(14, 14).Color(faint(mutedInk, enabled))
	})
	l.declareList(button, name, spec, body)
	return button
}

// columnChoice chooses a column of the table, which can be searched for by its name or
// comment.
func (l *lists) columnChoice(t *tablePage, name, chosen, hint string, width float32, enabled bool, choose func(column string)) {
	l.choice(name, "Column", chosen, hint, width, enabled, ui.PopoverSpec{Width: 240, Align: ui.Start, Padding: 4}, func() {
		field := ui.TextField(&l.query, tr("Search columns..."), tr("Search columns...")).Icon(lucide.Search).FillWidth().Height(28).FontSize(12).AutoFocus()
		search, first, picked := strings.ToLower(strings.TrimSpace(l.query.Text())), "", ""
		ui.Scroll().FillWidth().MaxHeight(260).MarginTop(4).Children(func() {
			for i, column := range t.info.Table.Columns {
				if !strings.Contains(strings.ToLower(column.Name+"\n"+column.Comment), search) {
					continue
				}
				if first == "" {
					first = column.Name
				}
				ui.KeyInt(i)
				if l.listItem(column.Name, ink, column.Name == chosen) {
					picked = column.Name
				}
			}
		})
		if first == "" {
			ui.Text(tr("No matching columns")).FontSize(12).Color(mutedInk).Pad(8)
		}
		if field.Submitted() && first != "" {
			picked, l.open = first, ""
		}
		if picked != "" {
			choose(picked)
		}
	})
}
