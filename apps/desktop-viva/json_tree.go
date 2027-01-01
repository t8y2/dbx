package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// jsonTree shows JSON as a tree whose branches open and close, as JsonTree.vue.
type jsonTree struct {
	root  *jsonBranch
	depth int // of the branches that are open at first
	lines []jsonLine
	list  ui.ListState
	mono  bool    // in the letters of code
	size  float32 // of its letters, 13 when zero
	marks bool    // texts have marks; see markedText
}

// jsonBranch is a value with what it is called in the one it is in.
type jsonBranch struct {
	name     string
	scalar   string // of one that holds nothing
	tint     *gfx.Color
	open     bool
	list     bool // it is an array, and no object
	holds    bool
	children []*jsonBranch
}

type jsonLine struct {
	branch *jsonBranch
	level  int
	end    bool // the bracket that closes it
}

var jsonNameInk, jsonTextInk, jsonNumberInk, jsonFlagInk, otherTabInk gfx.Color

// show takes another text. What is no JSON is shown as it is.
func (t *jsonTree) show(text string, depth int) {
	t.depth, t.list = depth, ui.ListState{}
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.UseNumber() // as it was sent
	root, err := readBranch(decoder, 0, depth)
	if err != nil {
		root = &jsonBranch{scalar: text, tint: &ink}
	}
	t.root = root
	t.arrange()
}

func readBranch(decoder *json.Decoder, level, depth int) (*jsonBranch, error) {
	next, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	b := &jsonBranch{}
	switch value := next.(type) {
	case json.Delim:
		b.holds, b.list, b.open = true, value == '[', level < depth
		for decoder.More() {
			name := fmt.Sprintf("[%d]", len(b.children))
			if !b.list {
				key, err := decoder.Token()
				if err != nil {
					return nil, err
				}
				name = quoted(key.(string))
			}
			child, err := readBranch(decoder, level+1, depth)
			if err != nil {
				return nil, err
			}
			child.name = name
			b.children = append(b.children, child)
		}
		_, err = decoder.Token() // which closes it
	case string:
		b.scalar, b.tint = quoted(value), &jsonTextInk
	case json.Number:
		b.scalar, b.tint = value.String(), &jsonNumberInk
	case bool:
		b.scalar, b.tint = fmt.Sprint(value), &jsonFlagInk
	default:
		b.scalar, b.tint = "null", &mutedInk
	}
	return b, err
}

// arrange lists the lines of what is open.
func (t *jsonTree) arrange() {
	t.lines = t.lines[:0]
	var add func(b *jsonBranch, level int)
	add = func(b *jsonBranch, level int) {
		t.lines = append(t.lines, jsonLine{b, level, false})
		if !b.open {
			return
		}
		for _, child := range b.children {
			add(child, level+1)
		}
		t.lines = append(t.lines, jsonLine{b, level, true})
	}
	if t.root != nil {
		add(t.root, 0)
	}
}

const jsonLineHeight = 24

// height is that of all lines, for a tree among other things.
func (t *jsonTree) height(most float32) float32 {
	return min(float32(len(t.lines))*jsonLineHeight+4, most)
}

func (t *jsonTree) declare(label string) ui.Box {
	return ui.List(&t.list, len(t.lines), func(row ui.ListRow) { t.declareLine(row.Index, false) }).Label(tr(label))
}

// declareWhole lays out all lines, with room for all of what is in them.
func (t *jsonTree) declareWhole() {
	ui.Column().FillWidth().Children(func() {
		for i := range t.lines {
			ui.KeyInt(i)
			t.declareLine(i, true)
		}
	})
}

func (b *jsonBranch) brackets() (first, last string) {
	if b.list {
		return "[", "]"
	}
	return "{", "}"
}

func (t *jsonTree) declareLine(i int, wraps bool) {
	line := t.lines[i]
	b := line.branch
	first, last := b.brackets()
	code := func(text ui.Box) ui.Box {
		if t.mono {
			text.Mono().FontSize(12)
		}
		return text
	}
	size := cmp.Or(t.size, 13)
	bracket := func(text string) { code(ui.Text(text).FontSize(size).Bold().Color(ink)).Shrink(0) }
	box := ui.Row().FillWidth().MinHeight(jsonLineHeight).PadLeft(float32(line.level) * 16).Gap(4).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.5)))
	box.Children(func() {
		switch {
		case line.end:
			ui.Row().Width(18).Shrink(0).Center().Children(func() { bracket(last) })
			return
		case b.holds:
			icon := lucide.ChevronRight
			if b.open {
				icon = ChevronDown
			}
			toggle := ui.ButtonBase(firstText(b.name, tr("JSON"))).Size(18, 18).Shrink(0).Radius(3).Center().Hover(ui.Look{}.Background(accent)).Focus(focusLook())
			if toggle.Children(func() { ui.Icon(icon).Size(14, 14).Color(mutedInk) }).Clicked() {
				ui.After(func() { b.open = !b.open; t.arrange() })
			}
		default:
			ui.Row().Width(18).Shrink(0)
		}
		if b.name != "" {
			tint := jsonNameInk
			if b.name[0] != '"' {
				tint = mutedInk // a place in a list
			}
			code(ui.Text(b.name).FontSize(size).Color(tint)).Shrink(0)
			ui.Text(":").FontSize(size).Color(mutedInk).Shrink(0)
		}
		switch {
		case b.holds:
		case t.marks && strings.Contains(b.scalar, markStart):
			markedText(b.scalar, 12, *b.tint, wraps).Basis(0).Grow(1).MinWidth(0)
			return
		case wraps:
			code(ui.Wrap(b.scalar).FontSize(size).LineHeight(20).Color(*b.tint)).OverflowWrap(ui.OverflowWrapAnywhere).Basis(0).Grow(1)
			return
		default:
			code(ui.Text(b.scalar).FontSize(size).Color(*b.tint)).Ellipsis().EllipsisTooltip(true).Basis(0).Grow(1)
			return
		}
		if bracket(first); !b.open {
			kind := "Object"
			if b.list {
				kind = "Array"
			}
			ui.Text(fmt.Sprintf("%s(%d)", kind, len(b.children))).FontSize(size).Color(mutedInk).Shrink(0)
			bracket(last)
		}
	})
}

// A search of Meilisearch marks what it found in the texts.
const markStart, markEnd = "<mark>", "</mark>"

var markTags = strings.NewReplacer(markStart, "", markEnd, "")

func withoutMarks(text string) string { return markTags.Replace(text) }

// markedText is a text whose marks have another background, on one line or on as many as it
// needs.
func markedText(text string, size float32, tint gfx.Color, wraps bool) ui.Box {
	part := func(text string, marked bool) {
		if text == "" {
			return
		}
		box := ui.Row().Shrink(0)
		if marked {
			box = box.Background(primaryInk.WithAlpha(0.2)).Radius(2)
		}
		box.Children(func() { ui.Text(text).FontSize(size).Mono().Color(tint) })
	}
	open := false // a mark can go over several words
	parts := func(text string) {
		for text != "" {
			tag := markStart
			if open {
				tag = markEnd
			}
			before, after, found := strings.Cut(text, tag)
			part(before, open)
			text = after
			if found {
				open = !open
			}
		}
	}
	if !wraps {
		return ui.Row().Clip().Items(ui.Center).Children(func() { parts(text) })
	}
	return ui.Flow().Gap(size * 0.6).Children(func() {
		for i, word := range strings.Fields(text) {
			ui.KeyInt(i)
			ui.Row().Children(func() { parts(word) })
		}
	})
}
