package main

import (
	"errors"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// newKeyDialog creates a key of any type.
type newKeyDialog struct {
	open    bool
	saving  bool
	name    string
	kind    string
	raw     bool // one value as it is typed, instead of a list of entries
	value   string
	field   string
	score   string
	id      string // of the entry of a stream
	entries []newEntry
	written bool // some entries are on the server already
	fields  expiryFields
	failure string
	json    jsonSupport
}

type newEntry struct{ field, value, score string }

// jsonSupport is whether the server has the module for JSON.
type jsonSupport uint8

const (
	jsonUnknown jsonSupport = iota
	jsonAsked
	jsonThere
	jsonMissing
)

var newKeyTypes = words{{"string", "String"}, {"hash", "Hash"}, {"list", "List"}, {"set", "Set"}, {"zset", "Sorted Set"}, {"stream", "Stream"}, {"json", "JSON"}}

var newKeyAbout = map[string]string{
	"string": "Single binary-safe value up to 512 MB. Best for cached values, counters, flags, and simple serialized data.",
	"hash":   "Flat field-value map. Efficient for individual fields, but reading a large hash in full is O(N).",
	"list":   "Ordered sequence. Head and tail operations are efficient; random access in the middle is linear in the list length.",
	"set":    "Unordered collection of unique members. Single-member operations are O(1), while enumerating or combining large sets is linear.",
	"zset":   "Unique members ordered by floating-point scores. Writes are O(log N); members with equal scores are ordered lexicographically.",
	"stream": "Append-only event log. Consumer groups need XACK and pending-entry handling; trim the stream to control retention and memory.",
	"json":   "Path-addressable JSON document. Requires RedisJSON/Redis Stack JSON.* support and usually has more overhead than String or Hash.",
}

func (d *newKeyDialog) begin(p *redisPage, name string) {
	*d = newKeyDialog{open: true, name: name, fields: newExpiryFields()}
	d.use(p, "string")
}

func (d *newKeyDialog) use(p *redisPage, kind string) {
	d.kind, d.raw, d.id, d.score, d.failure = kind, false, "*", "0", ""
	d.entries = []newEntry{{score: "0"}}
	if kind != "json" || d.json == jsonThere || d.json == jsonAsked {
		return
	}
	d.json = jsonAsked
	w, place := p.workspace, redisPlaceOf(p.at)
	w.background.run(func() func() {
		var there bool
		err := w.core.call("redis.hasJson", place, &there)
		return func() {
			d.json = jsonThere
			if err != nil || !there {
				d.json = jsonMissing
				if d.kind == "json" {
					d.failure = tr("ReJSON module is not loaded on this Redis server")
				}
			}
		}
	})
}

// single reports whether the form has one field for the value.
func (d *newKeyDialog) single() bool { return d.kind == "string" || d.kind == "json" || d.raw }

// changes are the changes that write the key. Those of a list of entries come one by one,
// each with the entry it is of, so that one that fails can be mended.
func (d *newKeyDialog) changes() (changes []map[string]any, of []int, err error) {
	one := func(kind string, fields map[string]any) ([]map[string]any, []int, error) {
		fields["kind"] = kind
		return []map[string]any{fields}, []int{-1}, nil
	}
	if d.single() {
		switch d.kind {
		case "string":
			return one("setString", map[string]any{"value": d.value})
		case "json":
			return one("setJson", map[string]any{"value": d.value})
		case "hash":
			return one("setField", map[string]any{"field": d.field, "value": d.value})
		case "list":
			return one("push", map[string]any{"value": d.value})
		case "set":
			return one("addMember", map[string]any{"member": d.value})
		}
		score, err := checkScore(d.score)
		if err != nil {
			return nil, nil, err
		}
		return one("addScored", map[string]any{"member": d.value, "score": score})
	}
	if d.kind == "stream" {
		var fields [][2]string
		for _, entry := range d.entries {
			if name := strings.TrimSpace(entry.field); name != "" {
				fields = append(fields, [2]string{name, entry.value})
			}
		}
		if len(fields) == 0 {
			return nil, nil, errors.New("Enter a field name")
		}
		return one("addEntry", map[string]any{"id": firstText(strings.TrimSpace(d.id), "*"), "fields": fields})
	}
	for i, entry := range d.entries {
		var change map[string]any
		switch {
		case d.kind == "hash" && strings.TrimSpace(entry.field) != "":
			change = map[string]any{"kind": "setField", "field": entry.field, "value": entry.value}
		case d.kind == "hash" || entry.value == "":
			continue
		case d.kind == "list":
			change = map[string]any{"kind": "push", "value": entry.value}
		case d.kind == "set":
			change = map[string]any{"kind": "addMember", "member": entry.value}
		default:
			score, err := checkScore(entry.score)
			if err != nil {
				return nil, nil, err
			}
			change = map[string]any{"kind": "addScored", "member": entry.value, "score": score}
		}
		changes, of = append(changes, change), append(of, i)
	}
	if len(changes) == 0 {
		if d.kind == "hash" {
			return nil, nil, errors.New("Enter a field name")
		}
		return nil, nil, errors.New("Enter a value")
	}
	return changes, of, nil
}

// checkScore is a score as it is sent, once it is known to be a number.
func checkScore(text string) (string, error) {
	text = firstText(strings.TrimSpace(text), "0")
	if score, err := strconv.ParseFloat(text, 64); err != nil || math.IsNaN(score) || math.IsInf(score, 0) {
		return "", errors.New("Enter a valid score")
	}
	return text, nil
}

// save writes the key and then its expiry. A key that was written stays when the expiry
// fails.
func (d *newKeyDialog) save(p *redisPage) {
	name := strings.TrimSpace(d.name)
	policy, err := d.fields.value(time.Now())
	if name == "" {
		err = errors.New("Enter a key name")
	}
	var changes []map[string]any
	var of []int
	if err == nil {
		changes, of, err = d.changes()
	}
	if err != nil {
		d.failure = err.Error()
		return
	}
	d.failure = ""
	key := rawKey(name)
	p.guard(key, append(slices.Clone(changes), policy.change()), func() { d.write(p, key, changes, of, policy) }, nil)
}

func (d *newKeyDialog) write(p *redisPage, key string, changes []map[string]any, of []int, policy expiry) {
	d.saving = true
	w, place := p.workspace, redisPlaceOf(p.at)
	w.background.run(func() func() {
		wrote, err := 0, error(nil)
		for _, change := range changes {
			if err = w.core.changeRedis(place, key, change); err != nil {
				break
			}
			wrote++
		}
		later := err == nil
		if later {
			err = w.core.changeRedis(place, key, policy.change())
		}
		return func() {
			d.saving = false
			if wrote > 0 {
				p.keyWritten(key)
			}
			if err == nil {
				d.open = false
				return
			}
			if later || wrote == 0 || d.single() || d.kind == "stream" {
				if d.failure = err.Error(); wrote > 0 {
					d.open = false
					w.report(err)
				}
				return
			}
			done := of[:wrote]
			var left []newEntry
			for i, entry := range d.entries {
				if !slices.Contains(done, i) {
					left = append(left, entry)
				}
			}
			d.entries, d.written = left, true
			d.failure = err.Error() + " " + tr("Some entries were written. Fix the error and create again to write the remaining entries.")
		}
	})
}

func (d *newKeyDialog) declare(p *redisPage) {
	if !d.open {
		return
	}
	cancelled, submitted := false, false
	fixed := d.saving || d.written // the name and the type are on the server
	dismissed, closed := dialog{title: tr("Create key"), width: 448, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			keyField("Key", func() {
				submitted = ui.TextField(&d.name, tr("Key"), tr("user:1")).FillWidth().Mono().Disabled(fixed).AutoFocus().Submitted()
			})
			keyField("Type", func() {
				ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
					kind, box := choose("Type", d.kind, newKeyTypes.options())
					enabled(box.FontSize(12), !fixed)
					if kind != d.kind {
						d.use(p, kind)
						ui.Canvas().RequestFrame()
					}
					help(newKeyAbout[d.kind])
				})
			})
			if d.raw && d.kind == "hash" {
				keyField("Field", func() { d.text(&d.field, "Field", "name").FillWidth() })
			}
			if d.raw && d.kind == "zset" {
				keyField("Score", func() { d.text(&d.score, "Score", "0").FillWidth() })
			}
			submitted = d.fields.declare(d.saving) || submitted
			d.declareValue()
			if d.failure != "" {
				ui.Wrap(d.failure).FontSize(12).LineHeight(16).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancelled = enabled(textButton("Cancel", quietButton, nil), !d.saving).Clicked()
		ready := !d.saving && (d.kind != "json" || d.json == jsonThere)
		submitted = enabled(textButton("Create", primaryButton, &lucide.Plus), ready).Clicked() || submitted && ready
	})
	switch {
	case submitted:
		ui.After(func() { d.save(p) })
	case (cancelled || dismissed || closed) && !d.saving:
		d.open = false
	}
}

func (d *newKeyDialog) text(value *string, label, hint string) ui.Box {
	return ui.TextField(value, tr(label), tr(hint)).Mono().FontSize(12).Disabled(d.saving)
}

func (d *newKeyDialog) declareValue() {
	if d.kind != "string" && d.kind != "stream" && d.kind != "json" {
		ui.Row().FillWidth().Gap(6).Items(ui.Center).Justify(ui.End).Children(func() {
			ui.Text(tr("Raw input")).FontSize(12).Color(mutedInk)
			settingSwitch("Raw input", &d.raw, 28, 16).Disabled(d.saving || d.written)
		})
	}
	if d.single() {
		label := "Value"
		if d.kind == "set" || d.kind == "zset" {
			label = "Member"
		}
		keyField(label, func() {
			ui.TextArea(&d.value, tr(label), tr("value")).Mono().FillWidth().Height(112).Disabled(d.saving)
		})
		return
	}
	if d.kind == "stream" {
		keyField("Entry ID", func() { d.text(&d.id, "Entry ID", "*").FillWidth() })
	}
	ui.Column().FillWidth().Gap(8).Children(func() {
		ui.Row().FillWidth().Items(ui.Center).Children(func() {
			ui.Text(tr("Entries")).FontSize(12).Color(ink)
			ui.Spacer()
			if enabled(xsButton("Add entry", &lucide.Plus).Height(24), !d.saving).Clicked() {
				d.entries = append(d.entries, newEntry{score: "0"})
				ui.Canvas().RequestFrame()
			}
		})
		ui.Scroll().FillWidth().MaxHeight(240).Children(func() {
			ui.Column().FillWidth().Gap(8).Children(func() {
				for i := range d.entries {
					ui.KeyInt(i)
					d.declareEntry(i)
				}
			})
		})
	})
}

func (d *newKeyDialog) declareEntry(i int) {
	entry := &d.entries[i]
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		switch d.kind {
		case "hash", "stream":
			d.text(&entry.field, "Field", "name").Basis(0).Grow(2).MinWidth(0)
			d.text(&entry.value, "Value", "value").Basis(0).Grow(3).MinWidth(0)
		case "zset":
			d.text(&entry.score, "Score", "0").Width(80)
			d.text(&entry.value, "Member", "Member").Basis(0).Grow(1).MinWidth(0)
		default:
			d.text(&entry.value, "Value", "value").Basis(0).Grow(1).MinWidth(0)
		}
		remove := glyphButton("Remove entry", 32, lucide.Trash2, 14)
		if enabled(remove, !d.saving && len(d.entries) > 1).Clicked() {
			ui.After(func() { d.entries = slices.Delete(d.entries, i, i+1) })
		}
	})
}

// changeRedis changes a key; see Change in redis.rs.
func (core *coreSession) changeRedis(at redisPlace, key string, change map[string]any) error {
	return core.changeRedisAnswer(at, key, change, new(any))
}

func (core *coreSession) changeRedisAnswer(at redisPlace, key string, change map[string]any, answer any) error {
	return core.call("redis.change", struct {
		redisKeyRef
		Change map[string]any `json:"change"`
	}{redisKeyRef{at, key}, change}, answer)
}

// keyWritten shows a key that this client wrote.
func (p *redisPage) keyWritten(raw string) {
	w, l := p.workspace, p.keys
	place, epoch := redisPlaceOf(p.at), l.epoch
	w.background.run(func() func() {
		found, err := w.core.redisMetadata(redisKeys{place, []string{raw}})
		return func() {
			if err != nil || len(found) == 0 || l.epoch != epoch {
				w.report(err)
				return
			}
			entry := found[0]
			if entry.Type == "none" {
				l.remove(func(key *redisKey) bool { return key.Raw == raw })
				w.toast(tr("The key expired before it could be displayed."))
				return
			}
			key := &redisKey{Raw: raw, Display: displayName(nameOfRaw(raw)), Type: entry.Type, TTL: entry.TTL, seen: entry.seen}
			if l.known[raw] != nil {
				l.keep(key)
			} else {
				w.refreshRedisCounts(p.at.ConnectionID)
				l.total++
				if l.searches() || !l.inScope.matches(key.name()) {
					if l.searches() {
						l.load() // it is only listed when the search finds it
					}
					return
				}
				l.append([]*redisKey{key})
			}
			l.selected = raw
		}
	})
}
