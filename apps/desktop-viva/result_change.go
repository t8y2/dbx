package main

import (
	"crypto/rand"
	"fmt"
	"math/big"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datagrid"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// generators make values for the selected cells, as cellValueGeneration.ts of the web
// client does. The last two number the cells.
var generators = []struct {
	label string
	value func(now time.Time, index int) string
}{
	{"Empty String", func(time.Time, int) string { return "" }},
	{"NULL", nil},
	{"Current Datetime", func(now time.Time, _ int) string { return now.Format("2006-01-02 15:04:05") }},
	{"Current Datetime (Milliseconds)", func(now time.Time, _ int) string { return now.Format("2006-01-02 15:04:05.000") }},
	{"Current Date", func(now time.Time, _ int) string { return now.Format("2006-01-02") }},
	{"Current Unix Timestamp (Seconds)", func(now time.Time, _ int) string { return strconv.FormatInt(now.Unix(), 10) }},
	{"Current Unix Timestamp (Milliseconds)", func(now time.Time, _ int) string { return strconv.FormatInt(now.UnixMilli(), 10) }},
	{"UUID v4", func(time.Time, int) string { return uuid(nil) }},
	{"UUID v7", func(now time.Time, _ int) string { return uuid(&now) }},
	{"UUID v4 (No Hyphens)", func(time.Time, int) string { return strings.ReplaceAll(uuid(nil), "-", "") }},
	{"UUID v7 (No Hyphens)", func(now time.Time, _ int) string { return strings.ReplaceAll(uuid(&now), "-", "") }},
	{"Snowflake ID", snowflake},
}

// uuid is a random UUID, or with a time one of version 7, which begins with it.
func uuid(now *time.Time) string {
	var id [16]byte
	_, _ = rand.Read(id[:]) // it never fails
	id[6] = id[6]&0x0f | 0x40
	id[8] = id[8]&0x3f | 0x80
	if now != nil {
		milliseconds := now.UnixMilli()
		for i := range 6 {
			id[i] = byte(milliseconds >> (40 - 8*i))
		}
		id[6] = id[6]&0x0f | 0x70
	}
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

// snowflake is the index-th ID of a moment: the milliseconds since 2021, a machine and
// a sequence, which goes on in the next millisecond when it is full.
func snowflake(now time.Time, index int) string {
	const epoch, machine = 1_609_459_200_000, 1
	return strconv.FormatInt((now.UnixMilli()-epoch+int64(index>>12))<<22|machine<<12|int64(index&0xfff), 10)
}

// generate puts a value of its own in every selected cell that takes one.
func (view *resultGrid) generate(next func(index int) string) {
	set, count := &view.set, 0
	set.fill(view.grid.Selection.Area(), func(cell datagrid.Cell) value {
		if !set.canEdit(cell) {
			return value{}
		}
		count++
		return set.read(cell, next(count-1), pastedInput)
	})
	view.pane.say(trf("Generated %d value(s)", count))
}

func (view *resultGrid) generateItems(menu *ui.MenuItems) {
	for i, generator := range generators {
		if i == len(generators)-1 && menu.Item(tr("Increment ID")).Icon(lucide.WandSparkles).Clicked() {
			view.pane.changes.ask(view, true)
		}
		if !menu.Item(tr(generator.label)).Icon(lucide.WandSparkles).Clicked() {
			continue
		}
		if generator.value == nil {
			view.set.clear(view.grid.Selection.Area())
			continue
		}
		now := time.Now()
		view.generate(func(index int) string { return generator.value(now, index) })
	}
}

// autoNumbered are defaults the database counts up itself.
var autoNumbered = regexp.MustCompile(`(?i)\b(auto_increment|autoincrement|identity|generated)\b|\bnextval\s*\(`)

// clone adds copies of rows after the last one, without the values the database gives
// a row of its own.
func (set *resultSet) clone(rows []int) {
	set.change(func() bool {
		for _, row := range rows {
			values := make([]value, len(set.result.Columns))
			for column := range values {
				if described := set.described(column); described != nil && !described.generated() && !autoNumbered.MatchString(described.Extra+" "+described.Default) {
					values[column] = set.valueAt(datagrid.Cell{Row: set.place(row), Column: column})
				}
			}
			set.drafts.added = append(set.drafts.added, addedRow{values: values, touched: true, copyOf: set.copied(row)})
		}
		return len(rows) > 0
	})
}

// edited are the cells of an area that have a change to take back.
func (set *resultSet) edited(area datagrid.Area) []datagrid.Cell {
	var cells []datagrid.Cell
	if len(set.drafts.cells) == 0 {
		return nil
	}
	area.Each(func(cell datagrid.Cell) bool {
		if set.dirty(cell) {
			cells = append(cells, cell)
		}
		return true
	})
	return cells
}

func (set *resultSet) revertAll(cells []datagrid.Cell) {
	set.change(func() bool {
		for _, cell := range cells {
			delete(set.drafts.cells, set.inResult(cell))
		}
		return len(cells) > 0
	})
}

// changeDialog asks for the value of many cells: one for all, or numbers to count up.
type changeDialog struct {
	open     bool
	view     *resultGrid
	counting bool
	cells    int
	value    ui.Field
	start    ui.Field
	width    ui.Field
	before   ui.Field
	after    ui.Field
}

func (d *changeDialog) ask(view *resultGrid, counting bool) {
	*d = changeDialog{open: true, view: view, counting: counting}
	view.grid.Selection.Area().Each(func(cell datagrid.Cell) bool {
		if view.set.canEdit(cell) {
			d.cells++
		}
		return true
	})
	d.start.SetText("1")
}

// numbered is the index-th value of a count, and false when the fields are wrong.
func (d *changeDialog) numbered(index int) (string, bool) {
	start, ok := new(big.Int).SetString(strings.TrimSpace(d.start.Text()), 10)
	width := 0
	if text := strings.TrimSpace(d.width.Text()); text != "" {
		var err error
		width, err = strconv.Atoi(text)
		ok = ok && err == nil && width >= 0 && width <= 64
	}
	if !ok {
		return "", false
	}
	number := start.Add(start, big.NewInt(int64(index)))
	sign := ""
	if number.Sign() < 0 {
		sign = "-"
	}
	digits := new(big.Int).Abs(number).String()
	return d.before.Text() + sign + strings.Repeat("0", max(width-len(digits), 0)) + digits + d.after.Text(), true
}

func (d *changeDialog) apply() {
	view, set := d.view, &d.view.set
	if d.counting {
		view.generate(func(index int) string { text, _ := d.numbered(index); return text })
		return
	}
	text := d.value.Text()
	if strings.EqualFold(strings.TrimSpace(text), "null") {
		set.clear(view.grid.Selection.Area())
		return
	}
	set.fill(view.grid.Selection.Area(), func(cell datagrid.Cell) value { return set.read(cell, text, bulkInput) })
}

func (d *changeDialog) declare() {
	if !d.open {
		return
	}
	ui.Key("change")
	ready, submitted, applied, cancelled := true, false, false, false
	question := dialog{title: tr("Bulk Edit Selection"), width: 480}
	if d.counting {
		question = dialog{title: tr("Increment ID"), width: 420}
		_, ready = d.numbered(0)
	}
	dismissed, closed := question.declare(func() {
		if d.counting {
			submitted = d.declareCount()
			return
		}
		ui.Column().FillWidth().Gap(8).Children(func() {
			ui.Text(trf("Set %d selected cell(s) to this value.", d.cells)).FontSize(14).Color(mutedInk)
			ui.TextArea(&d.value, tr("Value"), tr("Value, or NULL")).FillWidth().Height(80).FontSize(14).AutoFocus()
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton(tr("Cancel"), outlineButton, nil).Clicked()
		applied = enabled(textButton(tr("Apply"), primaryButton, nil), ready).Clicked()
	})
	if applied || submitted && ready {
		d.apply()
		d.open = false
	}
	if cancelled || dismissed || closed {
		d.open = false
	}
}

func (d *changeDialog) declareCount() (submitted bool) {
	field := func(label, hint string, field *ui.Field) ui.Box {
		var box ui.Box
		ui.Column().Basis(0).Grow(1).Gap(6).Children(func() {
			ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium)
			box = ui.TextField(field, tr(label), tr(hint)).FillWidth().Height(32).FontSize(14)
			submitted = box.Submitted() || submitted
		})
		return box
	}
	ui.Column().FillWidth().Gap(12).Children(func() {
		ui.Wrap(trf("Generate consecutive values for %d selected cell(s). Enter the start value.", d.cells)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
		ui.Row().FillWidth().Children(func() { field("Start value", "1", &d.start).AutoFocus() })
		ui.Row().FillWidth().Children(func() { field("Zero pad length", "e.g. 4 (optional)", &d.width) })
		ui.Row().FillWidth().Gap(8).Children(func() {
			field("Prefix", "e.g. USER_ (optional)", &d.before)
			field("Suffix", "e.g. _TEST (optional)", &d.after)
		})
		first, ok := d.numbered(0)
		if !ok {
			ui.Text(tr("Start value must be an integer")).FontSize(12).Color(danger)
			return
		}
		preview := first
		if second, _ := d.numbered(1); d.cells == 2 {
			preview += ", " + second
		} else if d.cells > 2 {
			preview += fmt.Sprintf(", %s, … (%d)", second, d.cells)
		}
		ui.Row().FillWidth().Pad(10).Gap(4).Radius(6).Border(1, hairline).Background(barFill).Children(func() {
			ui.Text(tr("Preview:")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
			ui.Text(preview).FontSize(12).Mono().Ellipsis()
		})
	})
	return submitted
}
