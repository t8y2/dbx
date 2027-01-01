package main

import (
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// formGrid lays out the rows of a form: a label with what it names beside it.
type formGrid struct{ label float32 } // the width of the labels

var (
	basicGrid    = formGrid{103}
	tunnelGrid   = formGrid{115}
	advancedGrid = formGrid{128}
)

func (g formGrid) row(label string, content func()) {
	g.explained(label, "", ui.Center, content)
}

// tall is a row whose label stays at its first line.
func (g formGrid) tall(label string, content func()) {
	g.explained(tr(label), "", ui.Start, content)
}

// explained is a row with a hint on its label.
func (g formGrid) explained(label, about string, items ui.Align, content func()) {
	ui.Row().FillWidth().Shrink(0).Gap(16).Items(items).Children(func() {
		head := ui.Row().Width(g.label + widerLabels()).Shrink(0).Gap(4).Items(ui.Center)
		if items == ui.Start && label != "" {
			head.MarginTop(6)
		}
		head.Children(func() {
			if label != "" {
				ui.Wrap(label).FontSize(14).LineHeight(20).Weight(gfx.WeightMedium).Color(ink).Shrink(1).MinWidth(0)
			}
			if about != "" {
				help(about)
			}
		})
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(content)
	})
}

// widerLabels is how much more room the labels get in a language with longer words.
func widerLabels() float32 { return min(max(wider("Username"), 0), 40) }

// help is a question mark that explains what is before it.
func help(about string) {
	ui.Row().Hit(ui.ID(), tr(about)).Shrink(0).Tooltip(tr(about)).Children(func() {
		ui.Icon(lucide.CircleQuestionMark).Size(14, 14).Color(mutedInk)
	})
}

func hint(text string) {
	ui.Wrap(tr(text)).FontSize(12).LineHeight(20).Color(mutedInk).FillWidth()
}

// checkRow is a check box with what it does.
func checkRow(on *bool, label, about string) ui.Box {
	var box ui.Box
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		box = ui.Checkbox(on, tr(label)).Size(14, 14).Shrink(0)
		ui.Wrap(tr(about)).FontSize(12).LineHeight(20).Color(mutedInk).Basis(0).Grow(1).LabelFor(box.N().ID)
	})
	return box
}

// glyphButton is a square button without a border.
func glyphButton(name string, size float32, icon gfx.Icon, glyph float32) ui.Box {
	button := ui.ButtonBase(tr(name)).Size(size, size).Shrink(0).Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(name))
	return button.Children(func() { ui.Icon(icon).Size(glyph, glyph).Color(ink) })
}

// squareButton is a button with an icon beside a field.
func squareButton(name string, icon gfx.Icon) ui.Box {
	button := ui.ButtonBase(tr(name)).Size(32, 32).Shrink(0).Radius(6).Border(1, hairline).Background(raised).
		Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(name))
	return button.Children(func() { ui.Icon(icon).Size(16, 16).Color(ink) })
}

// compactButton is the web client's Button at its small size.
func compactButton(label string, icon *gfx.Icon) ui.Box {
	button := ui.ButtonBase(tr(label)).Height(28).Shrink(0).PadX(10).Gap(10).Items(ui.Center).Radius(6).Border(1, hairline).Background(raised).
		Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	return button.Children(func() {
		if icon != nil {
			ui.Icon(*icon).Size(14, 14).Color(ink)
		}
		ui.Text(tr(label)).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
	})
}

// choiceButton is one of a few buttons of which one is pressed.
func choiceButton(label string, chosen bool) ui.Box {
	tint := ink
	button := ui.ButtonBase(label).Height(28).Shrink(0).PadX(10).Items(ui.Center).Radius(6).Border(1, hairline).Background(raised).Focus(focusLook())
	if chosen {
		tint = onPrimary
		button.Background(primaryInk).Border(1, primaryInk)
	} else {
		button.Hover(ui.Look{}.Background(muted))
	}
	return button.Children(func() { ui.Text(label).FontSize(14).Weight(gfx.WeightMedium).Color(tint) })
}

// off is a field that takes nothing now.
func off(field ui.Box) ui.Box {
	return field.Disabled(true).Background(fieldLine.WithAlpha(fieldLine.Alpha * 0.5))
}

// lineField is a line of text of the form.
func lineField(value *string, label, placeholder string) ui.Box {
	return ui.TextField(value, tr(label), placeholder).FillWidth()
}

// fieldStates is what the fields of a form keep that is not in what they edit.
type fieldStates struct {
	numbers map[string]*string // as they are typed
	reveal  map[string]bool    // the passwords that are shown
	texts   map[string]*string // that stand for something else
}

func newFieldStates() fieldStates {
	return fieldStates{numbers: map[string]*string{}, reveal: map[string]bool{}, texts: map[string]*string{}}
}

// secret is a field for a password, which the user can have shown.
func (f *fieldStates) secret(value *string, label, placeholder string) ui.Box {
	return f.secretField(value, tr(label), tr(placeholder))
}

func (f *fieldStates) secretField(value *string, label, placeholder string) ui.Box {
	field := ui.TextField(value, label, placeholder).FillWidth()
	if f.reveal[label] {
		field.Action(lucide.EyeOff, "Hide password")
	} else {
		field.Secure().Action(lucide.Eye, "Show password")
	}
	if field.ActionClicked() {
		f.reveal[label] = !f.reveal[label]
	}
	return field
}

// noNumber is the value of a field for a number that has none.
const noNumber = -1

// number is a field for a whole number. Its name tells it from the others.
func (f *fieldStates) number(name, label string, value *int) ui.Box {
	typed := f.numbers[name]
	if typed == nil {
		typed = new(string)
		*typed = strconv.Itoa(*value)
		f.numbers[name] = typed
	} else if wholeNumber(*typed) != *value { // it was changed elsewhere
		*typed = strconv.Itoa(*value)
	}
	field := ui.TextField(typed, tr(label), "")
	*value = wholeNumber(*typed)
	return field
}

func wholeNumber(text string) int {
	n, err := strconv.ParseUint(strings.TrimSpace(text), 10, 31)
	if err != nil {
		return noNumber
	}
	return int(n)
}

// options are what a select offers: the values it stores and their names.
type options []struct{ value, name string }

// words are choices that are texts of the client, where options can be names and values.
type words []struct{ value, text string }

func (w words) options() options {
	said := make(options, len(w))
	for i, one := range w {
		said[i].value, said[i].name = one.value, tr(one.text)
	}
	return said
}

// called gives a choice another name, where a text of the client means more than one thing.
func (o options) called(value, name string) options {
	o = slices.Clone(o)
	for i := range o {
		if o[i].value == value {
			o[i].name = name
		}
	}
	return o
}

func (o options) name(value string) string {
	for _, option := range o {
		if option.value == value {
			return option.name
		}
	}
	return value
}

// choose is a select of the form, which is as wide as its choices unless told. It returns the chosen value.
func choose(label, value string, from options) (string, ui.Box) {
	return selectFrom(tr(label), value, from)
}

func selectFrom(label, value string, from options) (string, ui.Box) {
	values := make([]string, len(from))
	for i, option := range from {
		values[i] = option.value
	}
	box := ui.Select(&value, values, from.name).Label(label).Height(32)
	return value, box
}
