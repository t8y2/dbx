package main

import (
	"errors"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datepicker"
	"github.com/vivaui/viva/ui/timepicker"
)

// expiryMode is one of the ways to say how long a key lives.
type expiryMode string

const (
	neverExpires expiryMode = "none"
	expiresAfter expiryMode = "ttl"
	expiresAt    expiryMode = "at"
)

func expiryModes() options {
	return options{{string(neverExpires), tr("No expiry")}, {string(expiresAfter), tr("TTL (seconds)")}, {string(expiresAt), tr("Expiration time (local)")}}
}

// expiryFields are the fields for how long a key lives.
type expiryFields struct {
	mode    expiryMode
	seconds string
	day     time.Time
	clock   timepicker.Value
	days    *datepicker.DatePicker
	clocks  *timepicker.TimePicker
}

func newExpiryFields() expiryFields {
	return expiryFields{mode: neverExpires, days: datepicker.New(), clocks: timepicker.New().Seconds()}
}

// expiryFieldsOf start with what a key has.
func expiryFieldsOf(ttl int64) expiryFields {
	f := newExpiryFields()
	if ttl > 0 {
		f.mode, f.seconds = expiresAfter, strconv.FormatInt(ttl, 10)
	}
	return f
}

// expiry is how long a key lives, checked: seconds from now or since 1970, or neither.
type expiry struct {
	TTL *int64 `json:"ttl,omitempty"`
	At  *int64 `json:"at,omitempty"`
}

// value reads the fields.
func (f *expiryFields) value(now time.Time) (expiry, error) {
	switch f.mode {
	case expiresAfter:
		text := strings.TrimSpace(f.seconds)
		seconds, err := strconv.ParseInt(text, 10, 64)
		if err != nil || seconds <= 0 || seconds > 1<<53-1 || text[0] == '+' || text[0] == '0' {
			return expiry{}, errors.New("Enter a positive whole-number TTL in seconds")
		}
		return expiry{TTL: &seconds}, nil
	case expiresAt:
		if f.day.IsZero() || !f.clock.Valid {
			return expiry{}, errors.New("Select a valid expiration time")
		}
		at := time.Date(f.day.Year(), f.day.Month(), f.day.Day(), f.clock.Hour, f.clock.Minute, f.clock.Second, 0, time.Local)
		if !at.After(now) {
			return expiry{}, errors.New("Expiration time must be in the future")
		}
		seconds := at.Unix()
		return expiry{At: &seconds}, nil
	}
	never := int64(noExpiry)
	return expiry{TTL: &never}, nil
}

// left is the TTL a key has once the expiry is set.
func (e expiry) left(now time.Time) int64 {
	if e.At != nil {
		return *e.At - int64(math.Ceil(float64(now.UnixMilli())/1000))
	}
	return *e.TTL
}

// change is the change of a key that sets the expiry.
func (e expiry) change() map[string]any {
	if e.At != nil {
		return map[string]any{"kind": "expireAt", "at": *e.At}
	}
	return map[string]any{"kind": "ttl", "ttl": *e.TTL}
}

// setTime is a moment in the fields for the day and the time.
func (f *expiryFields) setTime(at time.Time) {
	f.day = at
	f.clock = timepicker.Value{Hour: at.Hour(), Minute: at.Minute(), Second: at.Second(), Valid: true}
}

// declareInline are the fields in a row, without labels.
func (f *expiryFields) declareInline(busy bool) (submitted bool) {
	mode, box := choose("Expiration", string(f.mode), expiryModes())
	enabled(box.FontSize(11), !busy)
	f.mode = expiryMode(mode)
	switch f.mode {
	case expiresAfter:
		submitted = ui.TextField(&f.seconds, tr("TTL (seconds)"), tr("positive whole seconds")).Width(112).Height(24).FontSize(12).AutoFocus().Disabled(busy).Submitted()
	case expiresAt:
		f.days.View("Day", &f.day).Width(130).Disabled(busy)
		f.clocks.View("Time", &f.clock).Width(126).Disabled(busy)
		if f.days.Changed() && !f.clock.Valid {
			f.clock = timepicker.Value{Valid: true}
		}
	}
	return submitted
}

func (f *expiryFields) declare(busy bool) (submitted bool) {
	keyField("Expiration", func() {
		ui.Row().Children(func() {
			mode, box := choose("Expiration", string(f.mode), expiryModes())
			enabled(box.FontSize(12), !busy)
			f.mode = expiryMode(mode)
		})
	})
	switch f.mode {
	case expiresAfter:
		keyField("TTL (seconds)", func() {
			field := ui.TextField(&f.seconds, tr("TTL (seconds)"), tr("positive whole seconds")).FillWidth().Mono().FontSize(12).Disabled(busy)
			submitted = field.Submitted()
		})
	case expiresAt:
		keyField("Expiration time (local)", func() {
			ui.Row().FillWidth().Gap(8).Children(func() {
				f.days.View("Day", &f.day).Basis(0).Grow(1).Disabled(busy)
				f.clocks.View("Time", &f.clock).Basis(0).Grow(1).Disabled(busy)
			})
		})
		if f.days.Changed() && !f.clock.Valid {
			f.clock = timepicker.Value{Valid: true}
		}
	}
	return submitted
}

// keyField is a control below its label, as in the small forms about keys.
func keyField(label string, control func()) {
	ui.Column().FillWidth().Gap(6).Children(func() {
		ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		control()
	})
}

// batchExpiry sets how long the chosen keys live.
type batchExpiry struct {
	open   bool
	saving bool
	keys   []string // as they were chosen when it opened
	fields expiryFields
}

func (d *batchExpiry) begin(keys []string) {
	if len(keys) > 0 {
		*d = batchExpiry{open: true, keys: keys, fields: newExpiryFields()}
	}
}

func (d *batchExpiry) declare(p *redisPage) {
	if !d.open {
		return
	}
	cancelled, applied := false, false
	dismissed, closed := dialog{title: tr("Batch expiration"), width: 420}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Text(trf("Selected %d keys", len(d.keys))).FontSize(12).Color(mutedInk)
			applied = d.fields.declare(d.saving)
		})
	}, func() {
		ui.Spacer()
		cancelled = enabled(textButton("Cancel", quietButton, nil), !d.saving).Clicked()
		applied = enabled(textButton("Apply", primaryButton, nil), !d.saving).Clicked() || applied
	})
	switch {
	case applied && !d.saving:
		ui.After(func() { d.apply(p) })
	case (cancelled || dismissed || closed) && !d.saving:
		d.open = false
	}
}

func (d *batchExpiry) apply(p *redisPage) {
	w := p.workspace
	policy, err := d.fields.value(time.Now())
	if err != nil {
		w.report(err)
		return
	}
	commands := ""
	if w.redisProduction(p.at) {
		lines := make([]string, len(d.keys))
		for i, raw := range d.keys {
			lines[i] = redisChangeCommands(raw, []map[string]any{policy.change()})
		}
		commands = p.selecting() + strings.Join(lines, "\n")
	}
	w.guardRedis(p.at, fromRedisKeys, commands, func() { d.write(p, policy) }, nil)
}

func (d *batchExpiry) write(p *redisPage, policy expiry) {
	d.saving = true
	w, place, keys, epoch := p.workspace, redisPlaceOf(p.at), d.keys, p.keys.epoch
	w.background.run(func() func() {
		applied, failed, err := w.core.expireRedis(place, keys, policy)
		return func() {
			*d = batchExpiry{}
			if p.keys.epoch == epoch {
				p.keys.expired(keys, failed, policy)
			}
			if len(failed) > 0 {
				w.toast(trf("%d applied, %d not applied", applied, len(failed)))
			} else {
				w.toast(trf("Expiration applied to %d keys", applied))
			}
			w.report(err)
		}
	})
}

// expireRedis sets the expiry of keys, some at a time. Keys that are gone and those of a
// batch that failed are returned.
func (core *coreSession) expireRedis(at redisPlace, keys []string, policy expiry) (applied int, failed []string, problem error) {
	for start := 0; start < len(keys); start += keyMutationBatch {
		batch := keys[start:min(start+keyMutationBatch, len(keys))]
		var result struct {
			Applied int      `json:"applied"`
			Missing []string `json:"missing_key_raws"`
		}
		err := core.call("redis.expire", struct {
			redisKeys
			expiry
		}{redisKeys{at, batch}, policy}, &result)
		if err != nil {
			failed = append(failed, batch...)
			if problem == nil {
				problem = err
			}
			continue
		}
		applied += result.Applied
		failed = append(failed, result.Missing...)
	}
	return applied, failed, problem
}

// expired shows the expiry that keys got. Those that did not get it stay chosen, to be
// tried again.
func (l *keyList) expired(keys, failed []string, policy expiry) {
	missed := map[string]bool{}
	for _, raw := range failed {
		missed[raw] = true
	}
	now := time.Now()
	left := policy.left(now)
	for _, raw := range keys {
		if key := l.known[raw]; key != nil && !missed[raw] {
			key.TTL, key.seen = left, now
			l.tree.choose(raw, false)
			delete(l.chosen, raw)
		}
	}
	if policy.At != nil && left <= 0 {
		done := map[string]bool{}
		for _, raw := range keys {
			done[raw] = !missed[raw]
		}
		l.remove(func(key *redisKey) bool { return done[key.Raw] })
		return
	}
	if l.persistent {
		l.arrange()
	}
}
