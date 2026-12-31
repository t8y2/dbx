package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const (
	stringPreviewBytes = 1024 * 1024 // of a string that are read at once
	valueRowsPerPage   = 200
	valueRowHeight     = 32
)

// keyViewer shows the key that is chosen in the list: what it is, how long it lives and
// what is in it (RedisValueViewer.vue).
type keyViewer struct {
	page    *redisPage
	raw     string // the key that is shown, "" for none
	loads   int
	loading bool
	more    bool // the next part is on its way
	failure string
	value   *redisValue
	seen    time.Time // when the TTL was read

	text  *codeeditor.Editor
	style components.CodeEditorStyle
	rows  []valueRow
	next  string // where the next part starts, "" at the end
	list  ui.ListState

	timing bool // the expiry is edited
	saving bool
	expiry expiryFields
	rename renameDialog
}

type redisValue struct {
	Display string `json:"key_display"`
	TTL     int64  `json:"ttl"`
	Type    string `json:"redis_type"`
	Data    struct {
		Kind      string    `json:"kind"`
		Content   redisBlob `json:"content"`
		Bytes     *uint64   `json:"total_bytes"`
		Truncated bool      `json:"truncated"`
		Value     string    `json:"value"` // of JSON
		Total     *uint64   `json:"total"`
		SetBits   *uint64   `json:"set_bits"`
		valuePart
	} `json:"data"`
}

// valuePart is some of the entries of a value that has many.
type valuePart struct {
	Items   []valueItem   `json:"items"`
	Cursor  *uint64       `json:"scan_cursor"`
	Entries []streamEntry `json:"entries"`
	After   *string       `json:"next_cursor"`
}

type valueItem struct {
	Index  uint64    `json:"index"`
	Score  string    `json:"score"`
	Field  redisBlob `json:"field"`
	Value  redisBlob `json:"value"`
	Member redisBlob `json:"member"`
}

type streamEntry struct {
	ID     string `json:"id"`
	Fields []struct {
		Field string `json:"field"`
		Value string `json:"value"`
	} `json:"fields"`
}

// next is where the part after this one starts.
func (p valuePart) next() string {
	switch {
	case p.After != nil:
		return *p.After
	case p.Cursor != nil && *p.Cursor > 0:
		return fmt.Sprint(*p.Cursor)
	}
	return ""
}

// valueRow is an entry of a value: what it goes by, and what it holds.
type valueRow struct{ name, text string }

func (p valuePart) rows(kind string, from int) []valueRow {
	var rows []valueRow
	for i, item := range p.Items {
		switch kind {
		case "list":
			rows = append(rows, valueRow{fmt.Sprint(item.Index), displayBytes(item.Value.bytes())})
		case "set":
			rows = append(rows, valueRow{fmt.Sprint(from + i + 1), displayBytes(item.Member.bytes())})
		case "zset":
			rows = append(rows, valueRow{item.Score, displayBytes(item.Member.bytes())})
		default:
			rows = append(rows, valueRow{displayBytes(item.Field.bytes()), displayBytes(item.Value.bytes())})
		}
	}
	for _, entry := range p.Entries {
		var fields []string
		for _, field := range entry.Fields {
			fields = append(fields, field.Field+"="+field.Value)
		}
		rows = append(rows, valueRow{entry.ID, strings.Join(fields, "  ")})
	}
	return rows
}

// The names of the columns, by the kind of the value.
var valueColumns = map[string][2]string{
	"list": {"#", "Value"}, "set": {"#", "Member"}, "zset": {"Score", "Member"}, "hash": {"Field", "Value"}, "stream": {"Entry ID", "Fields"},
}

// onOneLine keeps a value that has several lines on the one of its row.
var onOneLine = strings.NewReplacer("\r\n", " ↵ ", "\r", " ↵ ", "\n", " ↵ ")

type redisKeyRef struct {
	redisPlace
	Key string `json:"key"`
}

func (v *keyViewer) ref() redisKeyRef { return redisKeyRef{redisPlaceOf(v.page.at), v.raw} }

// show follows the choice in the list.
func (v *keyViewer) show(raw string) {
	if v.raw == raw || v.saving {
		return
	}
	*v = keyViewer{page: v.page, raw: raw, loads: v.loads + 1}
	if raw != "" {
		v.load(nil)
	}
}

// load reads the start of the value. What is shown stays until it is there.
func (v *keyViewer) load(then func()) {
	v.loads++
	v.loading, v.failure = true, ""
	w, load, ref := v.page.workspace, v.loads, v.ref()
	w.background.run(func() func() {
		value := &redisValue{}
		err := w.core.call("redis.value", struct {
			redisKeyRef
			Limit int `json:"limit"`
		}{ref, stringPreviewBytes}, value)
		seen := time.Now()
		return func() {
			if v.loads != load {
				return
			}
			v.loading, v.more = false, false
			if err != nil {
				v.failed(err)
				return
			}
			v.value, v.seen = value, seen
			v.rows, v.next = value.Data.rows(value.Data.Kind, 0), value.Data.next()
			v.showText()
			v.page.keys.keep(&redisKey{Raw: v.raw, Type: value.Type, TTL: value.TTL, seen: seen})
			if then != nil {
				then()
			}
		}
	})
}

// failed shows why the value could not be read. A key that is gone leaves the list.
func (v *keyViewer) failed(err error) {
	if strings.HasPrefix(err.Error(), "Redis key no longer exists") || strings.HasPrefix(err.Error(), "RedisJSON key no longer exists") {
		raw := v.raw
		v.page.keys.remove(func(key *redisKey) bool { return key.Raw == raw })
		v.page.keyGone(raw)
		v.page.workspace.report(err)
		return
	}
	if v.failure = err.Error(); v.value != nil {
		v.page.workspace.report(err)
	}
}

func (v *keyViewer) loadMore() {
	if v.next == "" || v.more || v.loading {
		return
	}
	v.more = true
	w, load, ref, kind, from, next := v.page.workspace, v.loads, v.ref(), v.value.Data.Kind, len(v.rows), v.next
	w.background.run(func() func() {
		var part valuePart
		var err error
		if kind == "stream" {
			err = w.core.call("redis.entries", struct {
				redisKeyRef
				Cursor string `json:"cursor"`
			}{ref, next}, &part)
		} else {
			err = w.core.call("redis.more", struct {
				redisKeyRef
				Type   string      `json:"keyType"`
				Cursor json.Number `json:"cursor"`
				Count  int         `json:"count"`
			}{ref, kind, json.Number(next), valueRowsPerPage}, &part)
		}
		return func() {
			if v.loads != load {
				return
			}
			v.more = false
			if err != nil {
				w.report(err)
				return
			}
			v.rows, v.next = append(v.rows, part.rows(kind, from)...), part.next()
		}
	})
}

// showText puts a value that is one text in the text view.
func (v *keyViewer) showText() {
	v.text = nil
	text := ""
	switch data := &v.value.Data; data.Kind {
	case "string", "bitmap":
		text = displayText(data.Content.bytes())
	case "json":
		text = data.Value
	default:
		return
	}
	v.text = codeeditor.New(textedit.NewEditor(text))
	v.text.Document.SetSelection(textedit.Range{})
	v.text.Snapshot = components.CodeEditorSnapshot{
		Style: &v.style, Gutter: &components.CodeEditorGutter{}, FontSize: 14, ReadOnly: true, Wrap: true,
		ScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown,
	}
}

// displayText is a value as it reads: text as it is, and other bytes with escapes.
func displayText(data []byte) string {
	if utf8.Valid(data) {
		return string(data)
	}
	return displayBytes(data)
}

func (v *keyViewer) left() int64 {
	return (&redisKey{TTL: v.value.TTL, seen: v.seen}).left(time.Now())
}

func (v *keyViewer) declare() {
	ui.Key(v.raw)
	switch {
	case v.raw == "":
		declareSmallNotice("Select a key to view details")
	case v.value == nil && v.failure != "":
		ui.Column().Fill().Pad(24).Gap(12).Center().Children(func() {
			ui.Wrap(v.failure).FontSize(14).Color(danger).TextCenter()
			if enabled(xsButton("Refresh", nil), !v.loading).Clicked() {
				ui.After(func() { v.load(nil) })
			}
		})
	case v.value == nil:
		ui.Row().Fill().Center().Children(func() { ui.Text("Loading...").FontSize(14).Color(mutedInk) })
	default:
		ui.Column().Fill().Children(func() {
			v.declareHeader()
			v.declareValue()
		})
	}
	v.rename.declare(v)
}

func (v *keyViewer) declareHeader() {
	writes := !v.page.readOnly() && !v.saving
	ui.Column().FillWidth().Shrink(0).PadBottom(5).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().FillWidth().Height(36).PadX(16).Gap(8).Items(ui.Center).Children(func() {
			ui.Text(v.value.Display).FontSize(14).Weight(gfx.WeightSemibold).Mono().Color(ink).Ellipsis().EllipsisTooltip(true).Basis(0).Grow(1).MinWidth(0)
			if v.loading {
				ui.Row().Size(28, 28).Shrink(0).Center().Children(func() { ui.Spinner().Size(14, 14) })
			} else if enabled(headerIcon("Refresh", lucide.RefreshCw, ink), !v.timing).Clicked() {
				ui.After(func() { v.load(nil) })
			}
			if enabled(headerIcon("Rename Key", lucide.Pencil, ink), writes).Clicked() {
				ui.After(func() { v.rename.begin(v) })
			}
			if enabled(headerIcon("Delete key", lucide.Trash2, danger), writes && !v.page.keys.busy()).Clicked() {
				ui.After(func() { v.page.keys.askDelete(v.value.Display, []string{v.raw}, false) })
			}
		})
		ui.Row().FillWidth().MinHeight(28).PadX(16).Gap(8).Items(ui.Center).Children(func() {
			ui.Row().Height(20).PadX(8).Radius(10).Background(muted).Items(ui.Center).Shrink(0).Children(func() {
				ui.Text(strings.ToUpper(v.value.Type)).FontSize(12).Weight(gfx.WeightMedium).Mono().Color(ink)
			})
			if bytes := v.value.Data.Bytes; bytes != nil {
				valueBadge(func() { badgeText("Size: " + redisSize(*bytes)) })
			}
			if v.timing {
				v.declareExpiry()
				return
			}
			text := "no expiry"
			if v.value.TTL != noExpiry {
				text = "TTL: " + firstText(ttlText(v.left()), "expired")
				if v.left() > 0 {
					ui.Canvas().RequestFrameIn(time.Second)
				}
			}
			badge := ui.ButtonBase("Expiration").Height(20).PadX(8).Radius(10).Border(1, hairline).Items(ui.Center).Shrink(0).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
			badge.Children(func() { badgeText(text) })
			if enabled(badge, writes).Clicked() {
				v.expiry, v.timing = expiryFieldsOf(v.left()), true
				ui.Canvas().RequestFrame()
			}
		})
	})
}

func headerIcon(label string, icon gfx.Icon, tint gfx.Color) ui.Box {
	return toolIcon(label, icon, tint).Size(28, 28)
}

func valueBadge(content func()) {
	ui.Row().Height(20).PadX(8).Radius(10).Border(1, hairline).Items(ui.Center).Shrink(0).Children(content)
}

func badgeText(text string) { ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk) }

// redisSize is a number of bytes in the units of the web client's server metrics.
func redisSize(bytes uint64) string {
	if bytes < 1024 {
		return fmt.Sprintf("%d B", bytes)
	}
	units := []string{"KB", "MB", "GB", "TB"}
	value := float64(bytes) / 1024
	for value >= 1023.95 && len(units) > 1 { // it would round to the next unit
		value, units = value/1024, units[1:]
	}
	return fmt.Sprintf("%.1f %s", value, units[0])
}

// declareExpiry are the fields for the expiry in place of what it is.
func (v *keyViewer) declareExpiry() {
	mode := v.expiry.mode
	submitted := v.expiry.declareInline(v.saving)
	if v.expiry.mode == expiresAt && mode != expiresAt && v.left() > 0 { // start from what is left now
		v.expiry.setTime(time.Now().Add(time.Duration(v.left()) * time.Second))
	}
	if enabled(toolIcon("Save", lucide.Save, ink), !v.saving).Clicked() || submitted {
		ui.After(v.saveExpiry)
	}
	if enabled(toolIcon("Cancel", lucide.X, ink), !v.saving).Clicked() || ui.Shortcut(0, "escape") {
		v.timing = false
	}
}

func (v *keyViewer) saveExpiry() {
	w := v.page.workspace
	policy, err := v.expiry.value(time.Now())
	if err != nil {
		w.report(err)
		return
	}
	v.saving = true
	place, raw := redisPlaceOf(v.page.at), v.raw
	w.background.run(func() func() {
		err := w.core.changeRedis(place, raw, policy.change())
		return func() {
			v.saving = false
			w.report(err)
			if err == nil {
				v.timing = false
			}
			v.load(nil) // it can have been set although the answer got lost
		}
	})
}

func (v *keyViewer) declareValue() {
	data := &v.value.Data
	columns, many := valueColumns[data.Kind]
	switch {
	case v.text != nil:
		v.style = codeStyle
		v.style.ScrollPastEnd, v.style.GutterBorder, v.style.CurrentLine, v.style.TextInset = false, ui.Color{}, ui.Color{}, 0
		v.style.Background = paper
		ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Pad(16).Children(func() {
			codeeditor.View("Value", v.text).Fill()
		})
		if data.Truncated {
			hint := fmt.Sprintf("This value is large. Only the first %s is loaded, and the preview is read-only.", redisSize(uint64(len(data.Content.bytes()))))
			if data.Bytes != nil {
				hint = fmt.Sprintf("This value is large. Only the first %s of %s is loaded, and the preview is read-only.", redisSize(uint64(len(data.Content.bytes()))), redisSize(*data.Bytes))
			}
			valueFooter(hint)
		}
		if data.Kind == "bitmap" {
			bits, bytes := "-", "-"
			if data.SetBits != nil {
				bits = fmt.Sprint(*data.SetBits)
			}
			if data.Bytes != nil {
				bytes = fmt.Sprint(*data.Bytes)
			}
			valueFooter(fmt.Sprintf("kvrocks bitmap · %s bits set · %s bytes", bits, bytes))
		}
	case many:
		v.declareRows(columns)
	default:
		ui.Column().FillWidth().Basis(0).Grow(1).Pad(24).Gap(8).Center().Children(func() {
			ui.Wrap("Viewing this Redis type is not supported yet: " + firstText(v.value.Type, "?")).FontSize(14).Color(ink).TextCenter()
		})
	}
}

func valueFooter(text string) {
	ui.Row().FillWidth().Shrink(0).PadX(16).PadY(8).DrawOver(drawUpperEdge).Children(func() {
		ui.Wrap(text).FontSize(12).Color(mutedInk).FillWidth()
	})
}

func (v *keyViewer) countText() string {
	noun := map[string]string{"hash": "fields", "zset": "members", "stream": "entries"}[v.value.Data.Kind]
	noun = firstText(noun, "items")
	if total := v.value.Data.Total; total != nil && *total != uint64(len(v.rows)) {
		return fmt.Sprintf("%d of %d %s loaded", len(v.rows), *total, noun)
	}
	return fmt.Sprintf("%d %s", len(v.rows), noun)
}

func (v *keyViewer) declareRows(columns [2]string) {
	width := float32(60)
	switch v.value.Data.Kind {
	case "hash", "stream":
		width = 240
	case "zset":
		width = 160
	}
	ui.Row().FillWidth().Height(33).Shrink(0).PadX(16).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Text(v.countText()).FontSize(12).Color(mutedInk)
	})
	line := func(row ui.Box, name, value func()) {
		row.FillWidth().Items(ui.Center).DrawOver(func(d *ui.DrawContext) {
			drawLowerEdge(d)
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X + width - 1, Y: d.Rect.Y, Width: 1, Height: d.Rect.Height}, hairline)
		}).Children(func() {
			ui.Row().Width(width).Shrink(0).PadX(12).Children(name)
			ui.Row().Basis(0).Grow(1).MinWidth(0).PadX(12).Children(value)
		})
	}
	heading := func(text string) func() {
		return func() { ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk) }
	}
	line(ui.Row().Height(25).Shrink(0).Background(muted.WithAlpha(muted.Alpha*0.5)), heading(columns[0]), heading(columns[1]))
	named := v.value.Data.Kind == "hash"
	ui.List(&v.list, len(v.rows), func(listed ui.ListRow) {
		row := v.rows[listed.Index]
		element := listed.Element.Height(valueRowHeight)
		element.StateFrom(element).Hover(ui.Look{}.Background(accent.WithAlpha(accent.Alpha * 0.5)))
		cell := func(text string, size float32, tint gfx.Color) func() {
			return func() {
				ui.Text(onOneLine.Replace(firstPart(text))).FontSize(size).Mono().Color(tint).Ellipsis().EllipsisTooltip(true).Shrink(1).MinWidth(0)
			}
		}
		if named {
			line(element, cell(row.name, 14, blue500), cell(row.text, 14, mutedInk))
		} else {
			line(element, cell(row.name, 12, mutedInk), cell(row.text, 14, ink))
		}
	}).Label("Entries").FillWidth().Basis(0).Grow(1)
	if v.next != "" {
		ui.Row().FillWidth().Shrink(0).Pad(8).DrawOver(drawUpperEdge).Children(func() {
			label := "Fetch more keys" // as the web client says for entries too
			if v.value.Data.Kind == "stream" {
				label = "Load more entries"
			}
			if enabled(xsButton(label, nil), !v.more && !v.loading).FillWidth().Clicked() {
				ui.After(v.loadMore)
			}
		})
	}
}

// firstPart is as much of a text as a row can show, so that a long one costs nothing.
func firstPart(text string) string {
	const most = 2000
	if len(text) <= most {
		return text
	}
	end := most
	for !utf8.RuneStart(text[end]) {
		end--
	}
	return text[:end] + "…"
}

// renameDialog gives a key another name, unless one has that already.
type renameDialog struct {
	open    bool
	saving  bool
	name    string
	first   string // as it opened
	again   bool   // the field takes the keyboard back, which it lost while it was saved
	failure string
}

func (d *renameDialog) begin(v *keyViewer) {
	name := nameOfRaw(v.raw)
	if !utf8.ValidString(name) {
		name = v.value.Display
	}
	*d = renameDialog{open: true, name: name, first: name}
}

func (d *renameDialog) declare(v *keyViewer) {
	if !d.open {
		return
	}
	cancelled, submitted := false, false
	dismissed, closed := dialog{title: "Rename Key", width: 448}.declare(func() {
		ui.Column().FillWidth().Gap(12).PadY(8).Children(func() {
			keyField("Key name", func() {
				field := ui.TextField(&d.name, "Key name", "").FillWidth().Mono().AutoFocus().Disabled(d.saving)
				if submitted = field.Submitted(); d.again && !d.saving {
					d.again = false
					field.RequestFocus()
				}
			})
			if d.failure != "" {
				ui.Wrap(d.failure).FontSize(12).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancelled = enabled(textButton("Cancel", quietButton, nil), !d.saving).Clicked()
		submitted = enabled(textButton("Rename Key", primaryButton, &lucide.Pencil), !d.saving && d.name != "").Clicked() || submitted
	})
	switch {
	case submitted && !d.saving:
		ui.After(func() { d.save(v) })
	case (cancelled || dismissed || closed) && !d.saving:
		d.open = false
	}
}

func (d *renameDialog) save(v *keyViewer) {
	if d.name == "" {
		d.failure = "Enter a key name"
		return
	}
	if d.name == d.first {
		d.open = false
		return
	}
	d.saving, d.failure = true, ""
	v.saving = true
	w, place, from, to := v.page.workspace, redisPlaceOf(v.page.at), v.raw, rawKey(d.name)
	w.background.run(func() func() {
		err := w.core.changeRedis(place, from, map[string]any{"kind": "rename", "to": to})
		return func() {
			d.saving, v.saving = false, false
			if err != nil {
				d.failure, d.again = err.Error(), true
				return
			}
			w.toast(fmt.Sprintf("Renamed %q to %q", v.value.Display, d.name))
			d.open = false
			v.page.keys.renamed(from, to)
		}
	})
}

// renamed puts a key in the list under its new name, where the old one was.
func (l *keyList) renamed(from, to string) {
	old := l.known[from]
	if old == nil || l.limited() { // it can be out of what was searched for
		l.selected = ""
		l.load()
		return
	}
	key := *old
	key.Raw, key.Display = to, displayName(nameOfRaw(to))
	chosen := l.chosen[from]
	for i, other := range l.all {
		if other == old {
			l.all = append(append(append([]*redisKey(nil), l.all[:i]...), &key), l.all[i+1:]...)
			break
		}
	}
	delete(l.known, from)
	delete(l.chosen, from)
	if l.known[to] = &key; chosen {
		l.chosen[to] = true
	}
	if l.selected == from {
		l.selected = to
	}
	l.arrange()
}

// displayName is the name of a key as the core writes it.
func displayName(name string) string { return strings.ReplaceAll(name, `\`, `\\`) }
