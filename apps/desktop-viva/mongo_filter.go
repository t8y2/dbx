package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mongoRule is DocumentFilterRule of the web client, whose code makes the condition.
type mongoRule struct {
	ID          string `json:"id"`
	Field       string `json:"fieldName"`
	Mode        string `json:"mode"`
	Value       string `json:"rawValue"`
	End         string `json:"rawEndValue"`
	Conjunction string `json:"conjunction"`
	Type        string `json:"valueType"`

	number int
}

var mongoModes = []string{
	"equals", "not-equals", "like", "not-like", "begins-with", "ends-with", "greater-than", "greater-than-or-equal",
	"less-than", "less-than-or-equal", "in", "not-in", "between", "not-between", "is-null", "is-not-null",
}

// mongoOnlyModes are those that DynamoDB has nothing for.
var mongoOnlyModes = []string{"begins-with", "ends-with", "in", "not-in", "between", "not-between"}

// mongoFilter makes a condition from rules that are chosen, which is added to the one that
// is typed. It has effect once it is applied.
type mongoFilter struct {
	open    bool
	rules   []*mongoRule
	applied []mongoRule
	lists   lists
	made    int
	focus   int // the rule whose value takes the keyboard next
	problem string

	plain bool // for a server that has less to compare with

	take func() // applies the rules
	next func() // adds a rule from the keyboard
}

func (b *mongoFilter) add(field string) {
	b.made++
	b.rules = append(b.rules, &mongoRule{ID: strconv.Itoa(b.made), Field: field, Mode: "equals", Conjunction: "AND", Type: "auto", number: b.made})
}

// restore has the rules of a session again.
func (b *mongoFilter) restore(rules, applied []mongoRule) {
	b.applied = applied
	for _, rule := range rules {
		b.made++
		rule.number = b.made
		b.rules = append(b.rules, &rule)
	}
}

func (b *mongoFilter) kept() []mongoRule {
	var rules []mongoRule
	for _, rule := range b.rules {
		rules = append(rules, *rule)
	}
	return rules
}

func (r *mongoRule) takesNothing() bool { return strings.HasPrefix(r.Mode, "is-") }
func (r *mongoRule) takesRange() bool   { return strings.HasSuffix(r.Mode, "between") }
func (r *mongoRule) takesList() bool    { return r.Mode == "in" || r.Mode == "not-in" }

func (r *mongoRule) setMode(mode string) {
	r.Mode = mode
	if r.takesNothing() {
		r.Value = ""
	}
	if !r.takesRange() {
		r.End = ""
	}
}

// used is how many of the applied rules make a condition.
func (b *mongoFilter) used() int {
	count := 0
	for _, rule := range b.applied {
		if rule.takesNothing() || rule.Value != "" || rule.End != "" {
			count++
		}
	}
	return count
}

// mongoFilterFields are the fields to choose from, and how each is called.
type mongoFilterFields struct {
	names []string
	label func(name string) string
}

// declareButton is the button with the builder under it. apply takes the rules over, and
// clear drops them with what was typed.
func (b *mongoFilter) declareButton(button ui.Box, fields mongoFilterFields, apply, clear func()) {
	b.lists.font = 12
	first := ""
	if len(fields.names) > 0 {
		first = fields.names[0]
	}
	if button.Clicked() {
		if b.open = !b.open; b.open && len(b.rules) == 0 {
			b.add(first)
		}
	}
	ui.Popover(button, &b.open, ui.PopoverSpec{Width: 420, Align: ui.Start, Offset: 4, Padding: 12, Instant: true}, func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			b.declareRules(fields, first, apply, clear)
		})
	})
}

func (b *mongoFilter) declareRules(fields mongoFilterFields, first string, apply, clear func()) {
	b.take = func() {
		b.applied, b.open = b.kept(), false
		ui.After(apply)
	}
	b.next = func() { b.add(first) }
	ui.Row().FillWidth().Height(builderControl).Items(ui.Center).Children(func() {
		ui.Text(tr("Filter")).FontSize(12).Weight(gfx.WeightMedium).Basis(0).Grow(1)
		if builderCommand("Add rule", &lucide.Plus).Clicked() {
			b.add(first)
		}
	})
	b.declareList(func(rule *mongoRule) bool { return b.declareRule(rule, fields) }, 24)
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		if builderCommand("Clear Filter", nil).Clicked() {
			b.rules, b.applied, b.open = nil, nil, false
			ui.After(clear)
		}
		ui.Spacer()
		if builderCommand("Reset rules", nil).Clicked() {
			b.rules, b.applied = nil, nil
			b.add(first)
		}
		if builderApply("Apply Filter", true).Clicked() {
			b.take()
		}
	})
}

// declareList is the rules with what joins them. declare shows one, and reports that it is
// to be removed.
func (b *mongoFilter) declareList(declare func(rule *mongoRule) bool, join float32) {
	var removed *mongoRule
	ui.Column().FillWidth().Gap(8).Children(func() {
		for i, rule := range b.rules {
			ui.KeyInt(rule.number)
			ui.Column().FillWidth().Gap(8).Children(func() {
				if i > 0 {
					ui.Row().FillWidth().Justify(ui.Center).Children(func() {
						word := ui.ButtonBase(tr("AND or OR")).Height(join).PadX(8).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(accent))
						word.Children(func() { ui.Text(rule.Conjunction).FontSize(11).Weight(gfx.WeightMedium).Color(mutedInk) })
						if word.Clicked() {
							if rule.Conjunction == "AND" {
								rule.Conjunction = "OR"
							} else {
								rule.Conjunction = "AND"
							}
						}
					})
				}
				if declare(rule) {
					removed = rule
				}
			})
		}
	})
	if removed != nil {
		b.rules = slices.DeleteFunc(b.rules, func(rule *mongoRule) bool { return rule == removed })
		ui.Canvas().RequestFrame()
	}
}

// declareRule reports that the rule is to be removed.
func (b *mongoFilter) declareRule(rule *mongoRule, fields mongoFilterFields) (removed bool) {
	name := func(part string) string { return part + strconv.Itoa(rule.number) }
	ui.Row().FillWidth().Gap(6).Items(ui.Center).Children(func() {
		b.lists.choice(name("field"), "Column", fields.label(rule.Field), "Column", 116, true, ui.PopoverSpec{Width: 180, Align: ui.Start, Padding: 4}, func() {
			for i, field := range fields.names {
				ui.KeyInt(i)
				if b.lists.listItem(fields.label(field), ink, field == rule.Field) {
					rule.Field, b.focus = field, rule.number
				}
			}
		}).Height(ruleHeight)
		b.declareMode(rule, name("mode"), 110)
		b.declareValues(rule)
		removed = ruleRemover(lucide.Trash2, len(b.rules) > 1).Size(ruleHeight, ruleHeight).Clicked()
	})
	return removed
}

// ruleHeight is how high the controls of a rule are, which are larger than those of the
// builder over a table.
const ruleHeight = 32

// ruleRemover is the button that takes a rule away, quieter than the others of a builder.
func ruleRemover(icon gfx.Icon, enabled bool) ui.Box {
	return ui.ButtonBase(tr("Remove")).Size(builderControl, builderControl).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(accent)).Tooltip(tr("Remove")).Disabled(!enabled).Children(func() {
		ui.Icon(icon).Size(14, 14).Color(faint(mutedInk, enabled))
	})
}

func (b *mongoFilter) declareMode(rule *mongoRule, name string, width float32) {
	// All comparisons are in sight, as in the web client.
	b.lists.choice(name, "Comparison", tr(filterModes[rule.Mode]), "", width, true, ui.PopoverSpec{Width: 220, Align: ui.Start, Padding: 4}, func() {
		ui.Scroll().FillWidth().MaxHeight(480).Children(func() {
			for i, mode := range mongoModes {
				if b.plain && slices.Contains(mongoOnlyModes, mode) {
					continue
				}
				ui.KeyInt(i)
				if b.lists.listItem(tr(filterModes[mode]), ink, mode == rule.Mode) {
					rule.setMode(mode)
					b.focus = rule.number
				}
			}
		})
	}).Height(ruleHeight)
}

func (b *mongoFilter) declareValues(rule *mongoRule) {
	value := func(text *string, label string, first bool) {
		field := ui.TextFieldBase(text, tr(label), tr(label)).Basis(0).Grow(1).MinWidth(0).Height(ruleHeight).PadX(10).Radius(6).FontSize(12).
			Border(1, hairline).Focused(ui.Look{}.Border(ring)).OnKey(func(event gfx.KeyEvent) gfx.EventResult {
			if event.Key != gfx.KeyEnter || event.Release {
				return gfx.EventResult{}
			}
			if event.Modifiers&gfx.ModifierShift == 0 {
				b.take()
			} else if !event.Repeat {
				b.next()
			}
			return gfx.EventResult{Handled: true, Repaint: true}
		})
		if first && b.focus == rule.number {
			b.focus = 0
			field.RequestFocus()
		}
	}
	ui.Row().Basis(0).Grow(1).MinWidth(0).Gap(6).Items(ui.Center).Children(func() {
		switch {
		case rule.takesNothing():
			ui.Text(tr("No value needed")).FontSize(12).Color(mutedInk).PadX(4).Ellipsis()
		case rule.takesRange():
			value(&rule.Value, "Start value", true)
			value(&rule.End, "End value", false)
		case rule.takesList():
			ui.TextArea(&rule.Value, tr("Values"), tr("Values (comma or newline separated)")).Basis(0).Grow(1).MinWidth(0).Height(44).FontSize(12)
		default:
			value(&rule.Value, "Value", true)
		}
	})
}
