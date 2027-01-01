package main

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// documentValue is a field of a document that is edited by itself, as JsonEditNode.vue; see
// js/document-text.ts. What is in an object or a list are fields again.
type documentValue struct {
	Name   string           `json:"name"`
	Kind   string           `json:"kind"`
	Text   string           `json:"text"`
	Fixed  bool             `json:"fixed"` // it has to keep its name
	Fields []*documentValue `json:"fields"`

	number int // which tells it from those beside it
}

const (
	plainPart  = "value"
	objectPart = "object"
	listPart   = "array"
)

// fieldEditor edits a document field by field.
type fieldEditor struct {
	on     bool // in place of the JSON
	fields []*documentValue
	made   int
	item   string // what is added to an empty list
	// doomed is a field the user is asked about, and from the fields it is in.
	doomed *documentValue
	from   *documentValue // nil for the document
	text   string         // the JSON the fields were made of
}

// newItems are what can be added to a list that is empty.
var newItems = []struct {
	kind, label string
	value       documentValue
}{
	{"object", "Object", documentValue{Kind: objectPart}},
	{"string", "String", documentValue{Kind: plainPart, Text: `""`}},
	{"number", "Number", documentValue{Kind: plainPart, Text: "0"}},
	{"boolean", "Boolean", documentValue{Kind: plainPart, Text: "false"}},
	{"null", "NULL", documentValue{Kind: plainPart, Text: "null"}},
	{"array", "Array", documentValue{Kind: listPart}},
}

func (e *fieldEditor) take(fields []*documentValue) {
	for _, field := range fields {
		e.made++
		field.number = e.made
		e.take(field.Fields)
	}
}

func (e *fieldEditor) add(to *documentValue) {
	field := documentValue{Kind: plainPart}
	if to != nil && to.Kind == listPart {
		switch {
		case len(to.Fields) == 0:
			for _, item := range newItems {
				if item.kind == e.item {
					field = item.value
				}
			}
		case containsObject(to.Fields):
			field.Kind = objectPart
		}
		field.Fixed = true
	}
	field.Fields = []*documentValue{}
	e.made++
	field.number = e.made
	if to == nil {
		e.fields = append(e.fields, &field)
	} else {
		to.Fields = append(to.Fields, &field)
	}
}

func containsObject(fields []*documentValue) bool {
	for _, field := range fields {
		if field.Kind == objectPart {
			return true
		}
	}
	return false
}

func (e *fieldEditor) remove(field, from *documentValue) {
	fields := &e.fields
	if from != nil {
		fields = &from.Fields
	}
	kept := (*fields)[:0]
	for _, other := range *fields {
		if other != field {
			kept = append(kept, other)
		}
	}
	*fields = kept
}

// keyWidth is the room for the longest name among fields, with the quotes around it.
func keyWidth(fields []*documentValue, least int) float32 {
	longest := 0
	for _, field := range fields {
		longest = max(longest, utf8.RuneCountInString(field.Name))
	}
	return float32(min(max(longest+4, least), 36)) * fieldLetter()
}

// fieldLetter is the width of a letter in the names and the values.
func fieldLetter() float32 { return ui.Canvas().MonoAdvance(prefs.FontSize, gfx.MonoSystem) }

func (e *fieldEditor) declare(busy bool) {
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().MinWidth(560).Pad(20).Disabled(busy).Children(func() {
			brace("{", false)
			e.declareFields(nil, e.fields, 14)
			e.declareAdd(nil)
			brace("}", false)
		})
	})
}

func brace(text string, comma bool) {
	ui.Row().Height(21).Shrink(0).Children(func() {
		ui.Text(text).FontSize(prefs.FontSize).Mono().Bold().Color(mutedInk)
		if comma {
			ui.Text(",").FontSize(prefs.FontSize).Mono().Color(mutedInk)
		}
	})
}

func (e *fieldEditor) declareFields(parent *documentValue, fields []*documentValue, least int) {
	width := keyWidth(fields, least)
	for i, field := range fields {
		ui.KeyInt(field.number)
		ui.Column().FillWidth().Shrink(0).Children(func() { e.declareField(parent, field, i, width) })
	}
}

func (e *fieldEditor) declareField(parent, field *documentValue, index int, width float32) {
	letter := fieldLetter()
	container := field.Kind != plainPart
	row := ui.Row().FillWidth().Shrink(0).MarginLeft(2*letter).MarginTop(4).MarginBottom(4).Pad(8).Gap(8).Items(ui.Start).Radius(6).Border(1, hairline).
		Background(muted.WithAlpha(muted.Alpha * 0.24).Over(paper)).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.42).Over(paper))).
		DrawOver(func(d *ui.DrawContext) {
			bar := d.Rect
			bar.Width = 3
			d.Canvas.Fill(bar, hairline)
		})
	row.Children(func() {
		text := func(text string) ui.Box { return ui.Text(text).FontSize(prefs.FontSize).Mono().Color(mutedInk) }
		ui.Row().Width(width).Height(34).Shrink(0).Items(ui.Center).Children(func() {
			if parent != nil && parent.Kind == listPart {
				text(fmt.Sprintf("[%d]", index)).Basis(0).Grow(1)
			} else {
				text(`"`)
				name := ui.TextFieldBase(&field.Name, tr("Field name"), tr("Field name")).Basis(0).Grow(1).MinWidth(0).Height(26).FontSize(prefs.FontSize).Mono().Weight(gfx.WeightSemibold).Color(fieldNameInk)
				if field.Fixed {
					name.Disabled(true).Color(mutedInk)
				}
				text(`"`)
			}
			text(":").MarginLeft(2)
		})
		ui.Row().Basis(0).Grow(1).MinWidth(0).MinHeight(34).Items(ui.Center).Children(func() {
			if container {
				ui.Text(opening(field)).FontSize(prefs.FontSize).Mono().Color(ink)
				ui.Text(strconv.Itoa(len(field.Fields))).FontSize(11).Color(mutedInk).MarginLeft(8)
				return
			}
			height := float32(math.Round(float64(valueLines(field.Text))*float64(prefs.FontSize)*1.55)) + 12
			ui.TextArea(&field.Text, tr("Value"), "").FillWidth().Height(height).MinHeight(1).FontSize(prefs.FontSize).Mono().Radius(6).Background(paper).Color(valueInk(field.Text))
		})
		comma := text(",").Width(14)
		if container {
			comma.Color(ui.Color{})
		}
		bin := ui.ButtonBase(tr("Delete Field")).Size(28, 28).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(danger.WithAlpha(0.1))).Focus(focusLook()).Tooltip(tr("Delete Field"))
		if bin.Children(func() { ui.Icon(lucide.Trash2).Size(16, 16).Color(danger) }).Clicked() {
			ui.After(func() { e.doomed, e.from = field, parent })
		}
	})
	if !container {
		return
	}
	ui.Row().FillWidth().Shrink(0).MarginLeft(2*letter + 12).MarginBottom(6).Children(func() {
		ui.Row().Width(1).FillHeight().Shrink(0).Background(hairline)
		ui.Column().Basis(0).Grow(1).MinWidth(0).PadLeft(10).PadY(4).Children(func() {
			e.declareFields(field, field.Fields, 8)
			e.declareAdd(field)
			ui.Row().MarginLeft(2 * letter).Children(func() { brace(closingOf(field), true) })
		})
	})
}

func opening(field *documentValue) string {
	if field.Kind == listPart {
		return "["
	}
	return "{"
}

func closingOf(field *documentValue) string {
	if field.Kind == listPart {
		return "]"
	}
	return "}"
}

// declareAdd adds a field to the end of those of a field, or of the document.
func (e *fieldEditor) declareAdd(to *documentValue) {
	ui.Row().Shrink(0).MarginLeft(2 * fieldLetter()).MarginTop(6).MarginBottom(6).Gap(6).Items(ui.Center).Children(func() {
		if to != nil && to.Kind == listPart && len(to.Fields) == 0 {
			if e.item == "" {
				e.item = newItems[0].kind
			}
			kinds := make([]string, len(newItems))
			for i, item := range newItems {
				kinds[i] = item.kind
			}
			ui.Row().Width(112).Shrink(0).Children(func() {
				ui.Select(&e.item, kinds, newItemLabel).Label(tr("Add Field")).Height(32).FillWidth()
			})
		}
		if textButton("Add Field", quietButton, &lucide.Plus).Height(28).Clicked() {
			ui.After(func() { e.add(to) })
		}
	})
}

func newItemLabel(kind string) string {
	for _, item := range newItems {
		if item.kind == kind {
			return tr(item.label)
		}
	}
	return kind
}

// valueLines is how many lines a value is given: what it may need, within limits.
func valueLines(text string) int {
	lines := 0
	for line := range strings.SplitSeq(text, "\n") {
		lines += max(1, (utf8.RuneCountInString(line)+109)/110)
	}
	return min(max(lines, 2), 14)
}

var (
	fieldNameInk                             gfx.Color
	writtenText, writtenNumber, writtenTruth gfx.Color
	writtenNull                              gfx.Color
	writtenNumberForm                        = regexp.MustCompile(`^-?\d+(?:\.\d+)?$`)
)

var _ = themed(func(pick shades) {
	fieldNameInk = pick(gfx.RGB(124, 58, 237), gfx.RGB(196, 181, 253))
	writtenText, writtenNumber = pick(gfx.RGB(21, 128, 61), gfx.RGB(134, 239, 172)), pick(gfx.RGB(180, 83, 9), gfx.RGB(251, 191, 36))
	writtenTruth, writtenNull = pick(gfx.RGB(37, 99, 235), gfx.RGB(147, 197, 253)), pick(gfx.RGB(100, 116, 139), gfx.RGB(148, 163, 184))
})

// valueInk is the color of a value as it is written.
func valueInk(text string) gfx.Color {
	switch text = strings.TrimSpace(text); {
	case strings.HasPrefix(text, "{"), strings.HasPrefix(text, "["):
		return ink
	case strings.EqualFold(text, "true"), strings.EqualFold(text, "false"):
		return writtenTruth
	case strings.EqualFold(text, "null"):
		return writtenNull
	case writtenNumberForm.MatchString(text):
		return writtenNumber
	}
	return writtenText
}
