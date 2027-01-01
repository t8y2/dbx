package main

import (
	"bytes"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// keyViewer shows the key that is chosen in the list: what it is, how long it lives and
// what is in it, to read and to change (RedisValueViewer.vue).
type keyViewer struct {
	page    *redisPage
	raw     string // the key that is shown, "" for none
	loads   int
	limit   int // bytes of a string that were asked for
	loading bool
	failure string
	value   *redisValue
	seen    time.Time // when the value was read

	text   valueText // of a value that is one text
	rows   valueRows // of one with entries
	stream streamPane

	timing bool // the expiry is edited
	saving bool
	expiry expiryFields
	rename renameDialog
	export keyExport

	refreshing bool // the list of times to refresh is open
}

type redisValue struct {
	Display string    `json:"key_display"`
	Raw     string    `json:"key_raw"`
	TTL     int64     `json:"ttl"`
	Type    string    `json:"redis_type"`
	Data    valueData `json:"data"`
}

type valueData struct {
	Kind      string    `json:"kind"`
	Content   redisBlob `json:"content"`
	Bytes     *uint64   `json:"total_bytes"`
	Truncated bool      `json:"truncated"`
	Value     string    `json:"value"` // of JSON
	Total     *uint64   `json:"total"`
	SetBits   *uint64   `json:"set_bits"`
	Count     *uint64   `json:"count"` // of a HyperLogLog
	valuePart
}

type redisKeyRef struct {
	redisPlace
	Key string `json:"key"`
}

func (v *keyViewer) ref() redisKeyRef { return redisKeyRef{redisPlaceOf(v.page.at), v.raw} }

func (v *keyViewer) prefs() *valuePrefs { return &v.page.workspace.panes.layout.RedisValues }

// writable reports whether the value can be changed now.
func (v *keyViewer) writable() bool { return !v.page.readOnly() && !v.saving }

// changed reports whether something was edited and not saved.
func (v *keyViewer) changed() bool { return v.text.changed() || v.rows.changed() }

// show follows the choice in the list. Edits that were not saved keep it from going on.
func (v *keyViewer) show(raw string) {
	if v.raw == raw {
		return
	}
	if v.saving || v.changed() {
		v.page.showKey(v.raw)
		if !v.saving && raw != "" {
			ui.After(func() {
				v.page.workspace.redis.question.ask(redisQuestion{
					title: "Unsaved changes", message: "The changes of this key were not saved. Discard them?", details: v.value.Display, action: "Discard",
					proceed: func() { v.page.showKey(raw); v.open(raw) },
				})
			})
		}
		return
	}
	v.open(raw)
}

func (v *keyViewer) open(raw string) {
	w := v.page.workspace
	v.raw, v.loads, v.value, v.failure, v.loading = raw, v.loads+1, nil, "", false
	v.timing, v.saving, v.refreshing = false, false, false
	v.rename, v.export = renameDialog{}, keyExport{loads: v.export.loads + 1}
	v.text = valueText{workspace: w, runs: v.text.runs + 1}
	v.rows = valueRows{viewer: v, runs: v.rows.runs + 1, fieldWidth: ui.SplitterState{Pos: 280}, scoreWidth: ui.SplitterState{Pos: 220}}
	v.stream = streamPane{viewer: v, runs: v.stream.runs + 1}
	if raw != "" {
		v.load(nil)
	}
}

// load reads the start of the value. What is shown stays until it is there.
func (v *keyViewer) load(then func()) {
	v.loads++
	v.loading, v.failure = true, ""
	w, load, ref := v.page.workspace, v.loads, v.ref()
	descending, newest, limit := v.rows.descending, v.stream.newest, prefs.RedisPreview<<10
	v.limit = limit
	w.background.run(func() func() {
		value := &redisValue{}
		err := w.core.call("redis.value", struct {
			redisKeyRef
			Limit int `json:"limit"`
		}{ref, limit}, value)
		data := &value.Data
		var facts *valueFacts
		switch {
		case err != nil:
		case data.Kind == "string" || data.Kind == "bitmap":
			facts = examine(data.Content.bytes(), data.Kind == "string" && !data.Truncated)
		case data.Kind == "json":
			facts = examine([]byte(data.Value), true)
		case data.Kind == "zset" && descending:
			data.valuePart, err = w.core.moreOfRedis(ref, data.Kind, "0", "", descending)
		case data.Kind == "stream" && newest:
			data.valuePart, err = w.core.entriesOfRedis(ref, "", newest)
		}
		seen := time.Now()
		return func() {
			if v.loads != load {
				return
			}
			v.loading = false
			if err != nil {
				v.failed(err)
				return
			}
			v.value, v.seen = value, seen
			v.text.about = redisAbout{redisPlaceOf(v.page.at).DB, v.raw, data.Kind}
			if old := v.text.facts; facts != nil && (old == nil || v.text.part != data.Truncated || !bytes.Equal(old.data, facts.data)) {
				v.text.show(facts, data.Kind != "bitmap" && !v.page.readOnly(), data.Truncated, data.Kind == "json")
			}
			v.rows.show(data)
			v.stream.show(data)
			v.page.keys.keep(&redisKey{Raw: v.raw, Type: value.Type, TTL: value.TTL, seen: seen})
			if then != nil {
				then()
			}
		}
	})
}

// saveAll stores everything that was edited here, one after the other.
func (v *keyViewer) saveAll(done func(ok bool)) {
	next := func(ok bool) {
		if !ok {
			done(false)
			return
		}
		v.saveAll(done)
	}
	switch {
	case !v.changed():
		done(true)
	case v.page.readOnly() || v.saving:
		done(false)
	case v.text.changed():
		v.saveText(next)
	case v.rows.edit != nil:
		v.rows.saveScore(next)
	default:
		v.rows.member.save(v, next)
	}
}

func (v *keyViewer) discard() {
	v.text.discard()
	v.rows.edit, v.rows.member.open = nil, false
}

func keyMissing(err error) bool {
	return strings.HasPrefix(err.Error(), "Redis key no longer exists") || strings.HasPrefix(err.Error(), "RedisJSON key no longer exists")
}

// failed shows why the value could not be read. A key that is gone leaves the list.
func (v *keyViewer) failed(err error) {
	if keyMissing(err) {
		raw := v.raw
		v.page.countChanged(-1)
		v.page.keys.remove(func(key *redisKey) bool { return key.Raw == raw })
		v.page.keyGone(raw)
		return
	}
	if v.failure = err.Error(); v.value != nil {
		v.page.workspace.report(err)
	}
}

// change writes to the key and reads it again. done tells whether it was written.
func (v *keyViewer) change(done func(ok bool), changes ...map[string]any) {
	raw := v.raw
	v.page.guard(raw, changes, func() { v.write(raw, done, changes) }, func() {
		if done != nil {
			done(false)
		}
	})
}

func (v *keyViewer) write(raw string, done func(ok bool), changes []map[string]any) {
	w, place := v.page.workspace, redisPlaceOf(v.page.at)
	v.saving = true
	w.background.run(func() func() {
		var err error
		unchecked := false
		for _, change := range changes {
			var answer struct {
				Unchecked bool `json:"unchecked"`
			}
			if err = w.core.changeRedisAnswer(place, raw, change, &answer); err != nil {
				break
			}
			unchecked = unchecked || answer.Unchecked
		}
		return func() {
			v.saving = false
			w.report(err)
			if unchecked {
				w.toast(tr("The change was saved using ACL compatibility mode; concurrent score changes could not be checked."))
			}
			if v.raw != raw {
				return
			}
			if done != nil {
				done(err == nil)
			}
			if err == nil || len(changes) > 1 { // the first of them can have been made
				v.load(v.rows.again)
			}
		}
	})
}

var errInvalidJSON = errors.New("Invalid JSON format")

// saveText stores the text that was edited.
func (v *keyViewer) saveText(done func(ok bool)) {
	if done == nil {
		done = func(bool) {}
	}
	if !v.text.changed() || !v.writable() {
		done(!v.text.changed())
		return
	}
	text, err := v.text.result()
	if err != nil {
		v.page.workspace.report(err)
		done(false)
		return
	}
	kind := "setString"
	if v.value.Data.Kind == "json" {
		kind = "setJson"
	}
	v.change(func(ok bool) {
		if ok { // the value is read again, but whoever waits for this goes on now
			v.text.saved(examine([]byte(text), true))
		}
		done(ok)
	}, map[string]any{"kind": kind, "value": text})
}

func (v *keyViewer) left() int64 {
	return (&redisKey{TTL: v.value.TTL, seen: v.seen}).left(time.Now())
}

// refreshNow reads the value again from time to time, unless the user is at work on it.
func (v *keyViewer) refreshNow() {
	p := v.prefs()
	if !p.Refresh || v.value == nil {
		return
	}
	left := v.seen.Add(time.Duration(v.every()) * time.Second).Sub(time.Now())
	if left > 0 {
		ui.Canvas().RequestFrameIn(left)
		return
	}
	ui.Canvas().RequestFrameIn(time.Second)
	if !v.loading && !v.saving && !v.timing && !v.changed() && !v.rows.occupied() && !v.export.open && v.failure == "" {
		v.load(nil)
	}
}

const refreshSeconds = 5

func (v *keyViewer) every() int {
	if every := v.prefs().Every; every > 0 {
		return every
	}
	return refreshSeconds
}

func (v *keyViewer) declare() {
	ui.Key(v.raw)
	switch {
	case v.raw == "":
		declareSmallNotice(tr("Select a key to view details"))
	case v.value == nil && v.failure != "":
		ui.Column().Fill().Pad(24).Gap(12).Center().Children(func() {
			ui.Wrap(v.failure).FontSize(14).Color(danger).TextCenter()
			if enabled(xsButton("Refresh", nil), !v.loading).Clicked() {
				ui.After(func() { v.load(nil) })
			}
		})
	case v.value == nil:
		ui.Row().Fill().Center().Children(func() { ui.Text(tr("Loading...")).FontSize(14).Color(mutedInk) })
	default:
		v.refreshNow()
		if v.value != nil && v.limit != prefs.RedisPreview<<10 && !v.loading && !v.saving && !v.changed() { // the setting was changed
			v.load(nil)
		}
		ui.Column().Fill().Children(func() {
			v.declareHeader()
			v.declareValue()
		})
	}
	v.rename.declare(v)
	v.export.declare(v)
	v.rows.declareDialogs()
}

func (v *keyViewer) declareHeader() {
	writes := v.writable()
	ui.Column().FillWidth().Shrink(0).PadBottom(5).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().FillWidth().Height(36).PadX(16).Gap(4).Items(ui.Center).Children(func() {
			ui.Text(v.value.Display).FontSize(14).Weight(gfx.WeightSemibold).Mono().Color(ink).Ellipsis().EllipsisTooltip(true).Basis(0).Grow(1).MinWidth(0)
			if kind := v.value.Data.Kind; kind == "list" || kind == "zset" {
				if enabled(headerIcon("Run in the command line", lucide.SquareTerminal, ink), !v.changed() && !v.timing).Clicked() {
					ui.After(func() { v.query() })
				}
			}
			v.declareRefresh()
			whole := !v.value.Data.Truncated
			const refused = "Large-value previews cannot be copied, decoded, or used to generate insert statements"
			tool := func(label string, icon gfx.Icon) ui.Box {
				button := headerIcon(label, icon, ink)
				if !whole {
					button.Tooltip(tr(refused))
				}
				return enabled(button, whole)
			}
			if tool("Copy value", lucide.Copy).Clicked() {
				v.page.workspace.copyText(v.copied())
			}
			if tool("Copy Insert Statement", lucide.ClipboardCopy).Clicked() {
				v.copyInsert()
			}
			if whole {
				label := "Download this key"
				if v.unloaded() {
					label = "Download this key (not all items loaded)"
				}
				if headerIcon(label, lucide.Download, ink).Clicked() {
					ui.After(func() { v.export.begin() })
				}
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
			if size := v.value.Data.Bytes; size != nil {
				valueBadge(func() { badgeText(trf("Size: %s", redisSize(*size))) })
			} else if total := v.value.Data.Total; total != nil {
				valueBadge(func() { badgeText(trf("Size: %d", *total)) })
			}
			if v.timing {
				v.declareExpiry()
				return
			}
			text := tr("no expiry")
			if v.value.TTL != noExpiry {
				text = trf("TTL: %s", firstText(ttlText(v.left()), tr("expired")))
				if v.left() > 0 {
					ui.Canvas().RequestFrameIn(time.Second)
				}
			}
			badge := ui.ButtonBase(tr("Expiration")).Height(20).PadX(8).Radius(10).Border(1, hairline).Items(ui.Center).Shrink(0).Hover(ui.Look{}.Background(accent)).Focus(focusLook())
			badge.Children(func() { badgeText(text) })
			if enabled(badge, writes).Clicked() {
				v.expiry, v.timing = expiryFieldsOf(v.left()), true
				ui.Canvas().RequestFrame()
			}
		})
	})
}

// query reads the start of the value with a command, to go on from.
func (v *keyViewer) query() {
	command := "LRANGE " + rawArgument(v.raw) + " 0 99"
	if v.value.Data.Kind == "zset" {
		command = "ZRANGE " + rawArgument(v.raw) + " 0 99 WITHSCORES"
	}
	v.page.showSide(consoleSide)
	v.page.console.run(command)
}

// declareRefresh is the button to read the value again, and the times at which that
// happens by itself.
func (v *keyViewer) declareRefresh() {
	p := v.prefs()
	pair := ui.Row().Shrink(0).Items(ui.Center)
	pair.Children(func() {
		if v.loading {
			ui.Row().Size(28, 28).Shrink(0).Center().Children(func() { ui.Spinner().Size(14, 14) })
		} else if enabled(headerIcon("Refresh", lucide.RefreshCw, ink), !v.timing && !v.changed() && !v.saving).Clicked() {
			ui.After(func() {
				v.load(v.rows.again)
				v.stream.refresh()
			})
		}
		label := "Auto refresh"
		if p.Refresh {
			label = fmt.Sprintf("%s: %ds", tr("Auto refresh"), v.every())
		}
		menu := ui.ButtonBase(tr(label)).Height(28).PadX(3).Gap(2).Shrink(0).Center().Radius(6).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(label))
		menu.Children(func() {
			if p.Refresh {
				ui.Text(fmt.Sprintf("%ds", v.every())).FontSize(11).Color(primaryInk)
			}
			ui.Icon(lucide.ChevronDown).Size(12, 12).Color(mutedInk)
		})
		if menu.Clicked() {
			v.refreshing = !v.refreshing
		}
		ui.Menu(menu, &v.refreshing, func(menu *ui.MenuItems) {
			menu.Align(ui.End)
			use := func(every int) {
				v.page.workspace.keepLayout(func(l *layout) {
					if l.RedisValues.Refresh = every > 0; every > 0 {
						l.RedisValues.Every = every
					}
				})
			}
			if menu.Item(tr("Off")).Checked(!p.Refresh).Clicked() {
				ui.After(func() { use(0) })
			}
			for _, every := range []int{1, 3, 5, 10} {
				if menu.Item(fmt.Sprintf("%ds", every)).Checked(p.Refresh && v.every() == every).Clicked() {
					ui.After(func() { use(every) })
				}
			}
		})
	})
}

func headerIcon(label string, icon gfx.Icon, tint gfx.Color) ui.Box {
	return toolIcon(tr(label), icon, tint).Size(28, 28)
}

func valueBadge(content func()) {
	ui.Row().Height(20).PadX(8).Radius(10).Border(1, hairline).Items(ui.Center).Shrink(0).Children(content)
}

func badgeText(text string) { ui.Text(tr(text)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk) }

// redisSize is a number of bytes in the units of the web client's server metrics.
func redisSize(size uint64) string {
	if size < 1024 {
		return fmt.Sprintf("%d B", size)
	}
	units := []string{"KB", "MB", "GB", "TB"}
	value := float64(size) / 1024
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
	if enabled(toolIcon(tr("Save"), lucide.Save, ink), !v.saving).Clicked() || submitted {
		ui.After(v.saveExpiry)
	}
	if enabled(toolIcon(tr("Cancel"), lucide.X, ink), !v.saving).Clicked() || ui.Shortcut(0, "escape") {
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
	raw := v.raw
	v.page.guard(raw, []map[string]any{policy.change()}, func() { v.writeExpiry(raw, policy) }, nil)
}

func (v *keyViewer) writeExpiry(raw string, policy expiry) {
	w, place := v.page.workspace, redisPlaceOf(v.page.at)
	v.saving = true
	w.background.run(func() func() {
		err := w.core.changeRedis(place, raw, policy.change())
		ttl := int64(noExpiry)
		gone := w.core.call("redis.ttl", redisKeyRef{place, raw}, &ttl)
		seen := time.Now()
		return func() {
			v.saving = false
			w.report(err)
			if v.raw != raw || v.value == nil {
				return
			}
			if err == nil {
				v.timing = false
			}
			if gone != nil || ttl == unknownTTL {
				v.load(nil) // tells what happened to it
				return
			}
			// The value is not read again, as edits of it would be lost.
			v.value.TTL, v.seen = ttl, seen
			v.page.keys.keep(&redisKey{Raw: raw, Type: v.value.Type, TTL: ttl, seen: seen})
		}
	})
}

func (v *keyViewer) declareValue() {
	data := &v.value.Data
	switch data.Kind {
	case "string", "bitmap", "json":
		v.text.declareTools(16)
		v.text.declare(14, func() { v.saveText(nil) })
		v.declareTextFooter()
	case "list", "set", "hash", "zset":
		v.rows.declare()
	case "stream":
		v.stream.declare()
	case "hyperloglog":
		ui.Column().FillWidth().Basis(0).Grow(1).Pad(24).Gap(8).Center().Children(func() {
			count := "-"
			if data.Count != nil {
				count = fmt.Sprint(*data.Count)
			}
			ui.Text(count).FontSize(24).Weight(gfx.WeightSemibold).Mono().Color(ink)
			ui.Wrap(tr("kvrocks HyperLogLog: the value above is the PFCOUNT cardinality estimate; raw data is not readable")).FontSize(12).Color(mutedInk).TextCenter()
		})
	default:
		ui.Column().FillWidth().Basis(0).Grow(1).Pad(24).Gap(8).Center().Children(func() {
			ui.Wrap(trf("Viewing this Redis type is not supported yet: %s", firstText(v.value.Type, "?"))).FontSize(14).Color(ink).TextCenter()
			ui.Wrap(tr("This is a proprietary type of kvrocks-compatible servers; DBX has not adapted it yet")).FontSize(12).Color(mutedInk).TextCenter()
		})
	}
}

func (v *keyViewer) declareTextFooter() {
	data := &v.value.Data
	switch {
	case data.Truncated:
		loaded := redisSize(uint64(len(v.text.facts.data)))
		hint := trf("This value is large. Only the first %s is loaded, and the preview is read-only.", loaded)
		if data.Bytes != nil {
			hint = trf("This value is large. Only the first %s of %s is loaded, and the preview is read-only.", loaded, redisSize(*data.Bytes))
		}
		ui.Row().FillWidth().Shrink(0).PadX(16).PadY(8).Gap(8).Items(ui.Center).DrawOver(drawUpperEdge).Children(func() {
			ui.Icon(lucide.Eye).Size(14, 14).Shrink(0).Color(mutedInk)
			ui.Wrap(hint).FontSize(12).Color(mutedInk).Basis(0).Grow(1).MinWidth(0)
			if enabled(xsButton("Download full value", &lucide.Download), !v.export.running).Clicked() {
				ui.After(func() { v.export.saveWhole(v, false) })
			}
			if v.text.facts.text && data.Kind == "string" && enabled(xsButton("Download as JSON", nil), !v.export.running).Clicked() {
				ui.After(func() { v.export.saveWhole(v, true) })
			}
		})
	case !v.text.facts.text:
		valueFooter("Binary string values are shown as escaped text in read-only mode; editing raw bytes is not supported.")
	}
	if data.Kind == "bitmap" {
		bits, size := "-", "-"
		if data.SetBits != nil {
			bits = fmt.Sprint(*data.SetBits)
		}
		if data.Bytes != nil {
			size = fmt.Sprint(*data.Bytes)
		}
		valueFooter(trf("kvrocks bitmap · %s bits set · %s bytes", bits, size))
	}
	if v.text.changed() || v.text.editable() {
		discarded, saved := declareSaveBar(v.text.changed(), v.saving)
		if discarded {
			ui.After(v.text.discard)
		}
		if saved {
			ui.After(func() { v.saveText(nil) })
		}
	}
}

// declareSaveBar has the buttons for what was edited.
func declareSaveBar(changed, saving bool) (discarded, saved bool) {
	ui.Row().FillWidth().Shrink(0).PadX(16).PadY(8).Gap(8).Justify(ui.End).DrawOver(drawUpperEdge).Children(func() {
		discarded = enabled(smallButton("Discard", quietButton), changed && !saving).Clicked()
		saved = enabled(smallButton("Save", primaryButton), changed && !saving).Clicked()
	})
	return discarded, saved
}

func valueFooter(text string) {
	ui.Row().FillWidth().Shrink(0).PadX(16).PadY(8).DrawOver(drawUpperEdge).Children(func() {
		ui.Wrap(tr(text)).FontSize(12).Color(mutedInk).FillWidth()
	})
}

var lineEnds = strings.NewReplacer("\r\n", " ↵ ", "\r", " ↵ ", "\n", " ↵ ")

// onOneLine keeps a text that has several lines on the one of its row.
func onOneLine(text string) string { return lineEnds.Replace(text) }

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
	dismissed, closed := dialog{title: tr("Rename Key"), width: 448}.declare(func() {
		ui.Column().FillWidth().Gap(12).PadY(8).Children(func() {
			keyField("Key name", func() {
				field := ui.TextField(&d.name, tr("Key name"), "").FillWidth().Mono().AutoFocus().Disabled(d.saving)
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
		d.failure = tr("Enter a key name")
		return
	}
	if d.name == d.first {
		d.open = false
		return
	}
	change := map[string]any{"kind": "rename", "to": rawKey(d.name)}
	v.page.guard(v.raw, []map[string]any{change}, func() { d.write(v, change) }, nil)
}

func (d *renameDialog) write(v *keyViewer, change map[string]any) {
	d.saving, d.failure = true, ""
	v.saving = true
	w, place, from, to := v.page.workspace, redisPlaceOf(v.page.at), v.raw, rawKey(d.name)
	w.background.run(func() func() {
		err := w.core.changeRedis(place, from, change)
		return func() {
			d.saving, v.saving = false, false
			if err != nil {
				d.failure, d.again = err.Error(), true
				return
			}
			w.toast(trf("Renamed %q to %q", v.value.Display, d.name))
			d.open = false
			v.page.keys.renamed(from, to)
		}
	})
}

// renamed puts a key in the list under its new name, where the old one was.
func (l *keyList) renamed(from, to string) {
	l.page.details.rename(from, to)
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
