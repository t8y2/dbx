package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// conditionField is the field for WHERE or ORDER BY, with the list of what can be typed.
type conditionField struct {
	table *tablePage
	kind  conditionKind
	input ui.Field
	seen  conditionText // the text and the caret the list was made for

	items    []suggestion
	from, to int
	selected int  // -1 is none
	history  bool // the list is of earlier conditions

	bounds  gfx.Rect // of the text, as it was last painted
	focused bool
	focus   bool // the next paint gives the field the keyboard
	keys    func(gfx.KeyEvent) gfx.EventResult

	list   ui.Handlers
	listed gfx.Rect // where the list was last painted
}

func (c *conditionField) init(table *tablePage, kind conditionKind) {
	c.table, c.kind, c.selected = table, kind, -1
	c.keys, c.list = c.key, ui.Handlers{Pointer: c.listPointer}
	c.input.PaintLine = paintCondition
}

func (c *conditionField) name() string {
	if c.kind == orderCondition {
		return "ORDER BY"
	}
	return "WHERE"
}

func (c *conditionField) text() string { return strings.TrimSpace(c.input.Text()) }

func (c *conditionField) set(text string) {
	c.input.SetText(text)
	c.dismiss()
}

// read is the text with what is needed to suggest more of it.
func (c *conditionField) read() conditionText {
	text := c.input.Text()
	editor := c.input.GetEditor()
	selection := editor.Selection()
	t := conditionText{
		kind: c.kind, databaseType: c.table.tab.databaseType(), value: text,
		start: editor.ByteOffset(selection.Start), end: editor.ByteOffset(selection.End),
	}
	if info := c.table.info; info != nil {
		t.quote = info.Quote
		for i, column := range info.Table.Columns {
			t.columns = append(t.columns, conditionColumn{column.Name, info.Names[i].Plain, column.Comment, column.DataType})
		}
	}
	return t
}

// follow brings the list up to date with what was typed since the last paint.
func (c *conditionField) follow() {
	editor := c.input.GetEditor()
	if editor == nil {
		return
	}
	if text, last := c.input.Text(), &c.seen; text != last.value && c.kind == whereCondition && last.start == last.end {
		c.pairQuotes(last.value, last.start, text)
	}
	text, selection := c.input.Text(), editor.Selection()
	start, end := editor.ByteOffset(selection.Start), editor.ByteOffset(selection.End)
	if text == c.seen.value && start == c.seen.start && end == c.seen.end {
		return
	}
	c.seen = c.read()
	c.history, c.selected = false, -1
	if c.items, c.from, c.to = nil, 0, 0; !c.focused {
		return
	}
	var chosen bool
	if c.items, c.from, c.to, chosen = c.seen.suggest(); chosen {
		c.selected = 0
	}
}

// pairQuotes closes a quote that was typed, and takes it back when it was the one that
// closes a string and stood there already.
func (c *conditionField) pairQuotes(before string, at int, text string) {
	if len(text) != len(before)+1 || text[:at] != before[:at] || text[at+1:] != before[at:] || text[at] != '\'' && text[at] != '"' {
		return
	}
	caret := c.input.GetEditor().Caret()
	quote := text[at : at+1]
	if strings.HasPrefix(before[at:], quote) {
		c.input.SetText(before)
	} else {
		c.input.SetText(text[:at+1] + quote + text[at+1:])
	}
	c.input.Select(caret, caret)
}

func (c *conditionField) dismiss() {
	c.items, c.selected, c.history = nil, -1, false
	c.seen = conditionText{}
	if c.input.GetEditor() != nil {
		c.seen = c.read()
	}
}

func (c *conditionField) open() bool { return len(c.items) > 0 || c.history }

func (c *conditionField) key(event gfx.KeyEvent) gfx.EventResult {
	if event.Release {
		return gfx.EventResult{}
	}
	switch handled := (gfx.EventResult{Handled: true, Repaint: true}); event.Key {
	case gfx.KeyEscape:
		if c.open() {
			c.dismiss()
			return handled
		}
	case gfx.KeyDown, gfx.KeyUp:
		if len(c.items) > 0 {
			switch {
			case event.Key == gfx.KeyDown:
				c.selected = min(c.selected+1, len(c.items)-1)
			case c.selected < 0:
				c.selected = len(c.items) - 1
			default:
				c.selected = max(c.selected-1, 0)
			}
			return handled
		}
	case gfx.KeyTab:
		if len(c.items) > 0 && event.Modifiers == 0 {
			c.accept(max(c.selected, 0))
			return handled
		}
	case gfx.KeyEnter:
		if c.selected >= 0 {
			c.accept(c.selected)
		} else {
			c.dismiss()
			c.table.apply()
		}
		return handled
	}
	return gfx.EventResult{}
}

// accept puts a suggestion in the place of the word at the caret.
func (c *conditionField) accept(index int) {
	item := c.items[index]
	text := c.input.Text()
	from, to := c.from, c.to
	if item.kind == historySuggestion {
		from, to = 0, len(text)
	}
	c.input.SetText(text[:from] + item.insert + text[to:])
	caret := len([]rune(text[:from] + item.insert))
	c.input.Select(caret, caret)
	c.focus = true
	c.dismiss()
	if item.keepsSuggesting {
		c.seen = conditionText{}
	}
}

func (c *conditionField) clear() {
	c.set("")
	c.table.apply()
}

func (c *conditionField) toggleHistory() {
	if c.open() {
		c.dismiss()
		return
	}
	c.dismiss()
	c.history, c.focus = true, true
	c.listHistory()
}

func (c *conditionField) listHistory() {
	c.items = nil
	for _, earlier := range c.table.tab.workspace.conditions.matching(c.scope(), c.text()) {
		c.items = append(c.items, suggestion{kind: historySuggestion, label: earlier, insert: earlier})
	}
}

// scope names the table and the field the history is kept for.
func (c *conditionField) scope() string {
	object := c.table.object
	return strings.Join([]string{c.name(), object.ConnectionID, object.Database, object.Schema, object.Name}, "\x01")
}

func (c *conditionField) remember() {
	if text := c.text(); text != "" {
		c.table.tab.workspace.keepCondition(func(h *conditionHistory) { h.remember(c.scope(), text) })
	}
}

// The colors of the conditions, which are those of tokens in the web client's bar.
var (
	whereInk, orderInk            gfx.Color
	conditionName, conditionValue gfx.Color
)

var _ = themed(func(pick shades) {
	whereInk, orderInk = pick(gfx.RGB(37, 99, 235), gfx.RGB(96, 165, 250)), pick(gfx.RGB(234, 88, 12), gfx.RGB(251, 146, 60))
	conditionName, conditionValue = pick(gfx.RGB(225, 29, 72), gfx.RGB(251, 113, 133)), pick(gfx.RGB(13, 148, 136), gfx.RGB(45, 212, 191))
})

func paintCondition(canvas *gfx.Canvas, text string, bounds gfx.Rect, style gfx.TextStyle) {
	x := bounds.X
	for _, part := range splitCondition(text) {
		part.style(&style)
		width := canvas.TextWidthStyle(part.text, gfx.TextStyle{Size: style.Size, Mono: true})
		canvas.Label(part.text, gfx.Rect{X: x, Y: bounds.Y, Width: width + 1, Height: bounds.Height}, style)
		x += width
	}
}

func (part conditionPart) style(style *gfx.TextStyle) {
	style.Weight = gfx.WeightRegular
	switch part.ink {
	case keywordInk:
		style.Color, style.Weight = whereInk, gfx.WeightSemibold
	case identifierInk:
		style.Color = conditionName
	case stringInk:
		style.Color = conditionValue
	default:
		style.Color = ink
	}
}

func (c *conditionField) declare() {
	c.follow()
	label := whereInk
	if c.kind == orderCondition {
		label = orderInk
	}
	ui.Key(c.name())
	ui.Row().Fill().PadX(4).Gap(4).Items(ui.Center).Children(func() {
		if c.kind == whereCondition {
			c.table.filter.declareButton()
		} else {
			c.table.sort.declareButton()
		}
		ui.Text(tr(c.name())).FontSize(14).Mono().Weight(gfx.WeightSemibold).Color(label).Shrink(0)
		field := ui.TextFieldBase(&c.input, tr(c.name()), "").Basis(0).Grow(1).Height(24).PadX(2).FontSize(14).Mono().OnKey(c.keys).
			DrawOver(func(d *ui.DrawContext) { c.bounds = d.Rect })
		if c.focus {
			c.focus = false
			ui.Canvas().RequestFocus(field.N().ID)
		}
		if focused := c.input.HasEditFocus(); focused != c.focused {
			if c.focused = focused; !focused {
				c.dismiss()
				ui.Canvas().RequestFrame()
			}
		}
		if smallIcon(trf("History of %s", tr(c.name())), ChevronDown) {
			c.toggleHistory()
		}
		if c.text() != "" && smallIcon(trf("Clear %s", tr(c.name())), lucide.X) {
			c.clear()
		}
	})
	c.declareList()
}

// smallIcon is a button as large as its icon.
func smallIcon(label string, icon gfx.Icon) bool {
	button := ui.ButtonBase(label).Size(12, 12).Shrink(0).Children(func() { ui.Icon(icon).Size(12, 12).Color(mutedInk) })
	return button.Clicked()
}

const suggestionHeight = 30.5

func (c *conditionField) declareList() {
	if !c.open() || !c.focused && !c.focus {
		return
	}
	width := max(c.bounds.Width, 180)
	if preferred := c.preferredWidth(); preferred > 0 {
		width = min(max(width, preferred), 600)
	}
	spec := ui.OverlaySpec{Band: ui.LayerPaneChrome, Bounds: gfx.Rect{Width: width, Height: float32(max(len(c.items), 1))*suggestionHeight + 2}}
	ui.Overlay(spec).Below(c.bounds, 2, ui.Start).Children(func() {
		ui.Control("Suggestions for "+c.name(), &c.list).Fill().Draw(c.drawList)
	})
}

// drawList paints the list itself, so that a press on it leaves the keyboard in the field.
func (c *conditionField) drawList(d *ui.DrawContext) {
	canvas, area := d.Canvas, d.Rect
	c.listed = area
	canvas.Elevate(area, 6, gfx.ShadowMD)
	canvas.RoundedBorder(area, 6, 1, hairline, raised)
	if len(c.items) == 0 {
		empty := "No history yet"
		if c.text() != "" {
			empty = "No matching history"
		}
		canvas.Label(empty, gfx.Rect{X: area.X + 13, Y: area.Y + 1, Width: area.Width - 26, Height: suggestionHeight}, gfx.TextStyle{Size: 12, Color: mutedInk})
		return
	}
	canvas.Clip(area)
	defer canvas.Unclip()
	cell, _ := canvas.CellSize(14)
	for i, item := range c.items {
		row := gfx.Rect{X: area.X + 1, Y: area.Y + 1 + float32(i)*suggestionHeight, Width: area.Width - 2, Height: suggestionHeight}
		if i == c.selected {
			canvas.Rounded(row, 5, accent)
		}
		x, end := row.X+12, row.X+row.Width-12
		if item.kind == historySuggestion {
			canvas.DrawIcon(lucide.X, gfx.Rect{X: end - 12, Y: row.Y + (row.Height-12)/2, Width: 12, Height: 12}, mutedInk)
			end -= 20
		}
		if i == max(c.selected, 0) {
			end -= drawKeyCap(canvas, "Tab", end, row) + 8
		}
		text := fitMono(item.label, int((end-x)/cell))
		width := float32(textUnits(text)) * cell
		canvas.Label(text, gfx.Rect{X: x, Y: row.Y, Width: width + 1, Height: row.Height}, gfx.TextStyle{Size: 14, Mono: true, Color: ink})
		if x += width + 8; item.comment != "" && x < end {
			comment := gfx.TextStyle{Size: 12, Color: mutedInk}
			width := min(canvas.TextWidthStyle(item.comment, comment)+1, end-x)
			canvas.LabelOrEllipsis(item.comment, gfx.Rect{X: end - width, Y: row.Y, Width: width, Height: row.Height}, comment)
		}
	}
}

// fitMono cuts text that is wider than so many columns.
func fitMono(text string, columns int) string {
	if textUnits(text) <= columns {
		return text
	}
	for text != "" && textUnits(text) >= columns {
		_, size := utf8.DecodeLastRuneInString(text)
		text = text[:len(text)-size]
	}
	return text + "…"
}

// drawKeyCap paints the name of a key that ends at x and returns its width.
func drawKeyCap(canvas *gfx.Canvas, name string, x float32, row gfx.Rect) float32 {
	style := gfx.TextStyle{Size: 10, Mono: true, Weight: gfx.WeightMedium, Color: ink.WithAlpha(0.7)}
	width := canvas.TextWidthStyle(name, style) + 10
	key := gfx.Rect{X: x - width, Y: row.Y + (row.Height-14)/2, Width: width, Height: 14}
	canvas.RoundedBorder(key, 3, 1, raised.Mix(ink, 0.2), raised.Mix(ink, 0.05))
	canvas.Label(name, gfx.Rect{X: key.X + 5, Y: key.Y, Width: width, Height: key.Height}, style)
	return width
}

func (c *conditionField) listPointer(event gfx.PointerEvent) gfx.EventResult {
	row := int((event.Y - c.listed.Y - 1) / suggestionHeight)
	if row < 0 || row >= len(c.items) {
		return gfx.EventResult{Handled: true}
	}
	switch item := c.items[row]; {
	case event.Kind == gfx.PointerMove && c.selected != row:
		c.selected = row
	case event.Kind != gfx.PointerDown:
		return gfx.EventResult{Handled: true}
	case item.kind == historySuggestion && event.X > c.listed.X+c.listed.Width-29:
		c.table.tab.workspace.keepCondition(func(h *conditionHistory) { h.forget(c.scope(), item.insert) })
		c.listHistory()
		c.selected, c.focus = -1, true
	default:
		c.accept(row)
	}
	return gfx.EventResult{Handled: true, Repaint: true}
}

// preferredWidth is the width of a list of columns, as dataGridConditionSuggestionPosition.ts
// estimates it from the characters, or 0 for a list as wide as the field.
func (c *conditionField) preferredWidth() float32 {
	fits, width := false, float32(360)
	for _, item := range c.items {
		if item.kind == historySuggestion {
			return 0
		}
		fits = fits || item.kind == columnSuggestion || item.comment != ""
		row := 80 + float32(textUnits(item.label))*8.5
		if item.comment != "" {
			row += 8 + float32(textUnits(item.comment))*6.5
		}
		width = max(width, row)
	}
	if !fits {
		return 0
	}
	return width
}

// textUnits is how many columns of plain text a text takes: two for a wide character.
func textUnits(text string) int {
	units := 0
	for _, r := range text {
		if units++; r > 0xff {
			units++
		}
	}
	return units
}

// conditionHistory is the conditions that were used, by table, the last first.
type conditionHistory struct {
	path    string
	entries map[string][]string
}

const conditionHistoryLimit = 20

func (h *conditionHistory) load(stateDir string) error {
	h.path, h.entries = filepath.Join(stateDir, "viva-conditions.json"), map[string][]string{}
	data, err := os.ReadFile(h.path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err == nil {
		err = json.Unmarshal(data, &h.entries)
	}
	return err
}

func (h *conditionHistory) matching(scope, text string) []string {
	text = strings.ToLower(text)
	return slices.DeleteFunc(slices.Clone(h.entries[scope]), func(entry string) bool { return !strings.Contains(strings.ToLower(entry), text) })
}

func (h *conditionHistory) remember(scope, text string) {
	h.forget(scope, text)
	entries := append([]string{text}, h.entries[scope]...)
	h.entries[scope] = entries[:min(len(entries), conditionHistoryLimit)]
}

func (h *conditionHistory) forget(scope, text string) {
	h.entries[scope] = slices.DeleteFunc(slices.Clone(h.entries[scope]), func(entry string) bool { return strings.EqualFold(entry, text) })
}

// keepCondition changes the history and stores it.
func (w *workspace) keepCondition(change func(*conditionHistory)) {
	change(&w.conditions)
	if w.conditions.path == "" {
		return
	}
	data, err := json.Marshal(w.conditions.entries)
	if err == nil {
		err = os.WriteFile(w.conditions.path, data, 0o600)
	}
	w.report(err)
}
