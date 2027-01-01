package main

import (
	"errors"
	"fmt"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// memberDialog shows an entry of a value as a whole, and changes it.
type memberDialog struct {
	open  bool
	title string
	kind  string // of the value it is in, "stream" for what cannot be changed
	item  valueItem
	field string // the name of the field of a hash, as it is typed
	named string // as it is
	text  valueText
	runs  int
}

func (d *memberDialog) begin(r *valueRows, item *valueItem) {
	v := r.viewer
	name, writable := r.name(item)
	blob, title := item.Value, ""
	switch r.kind {
	case "list":
		title = fmt.Sprintf("#%d", item.Index)
	case "hash":
		title = displayBytes(item.Field.bytes())
	case "zset":
		blob, title = item.Member, item.Score
	default:
		blob, title = item.Member, tr("Member")
	}
	d.start(v, r.kind, title, blob.bytes(), writable && !v.page.readOnly())
	d.item, d.field, d.named = *item, name, name
}

// start opens the dialog. The value is examined beside the UI, as it can be large.
func (d *memberDialog) start(v *keyViewer, kind, title string, data []byte, writable bool) {
	w := v.page.workspace
	*d = memberDialog{open: true, title: title, kind: kind, runs: d.runs + 1, text: valueText{workspace: w, about: redisAbout{redisPlaceOf(v.page.at).DB, v.raw, kind}, runs: d.text.runs + 1}}
	run := d.runs
	w.background.run(func() func() {
		facts := examine(data, true)
		return func() {
			if d.runs == run && d.open {
				d.text.show(facts, writable, false, false)
			}
		}
	})
}

func (d *memberDialog) changed() bool {
	return d.open && (d.text.changed() || d.kind == "hash" && d.field != d.named)
}

func (d *memberDialog) declare(v *keyViewer) {
	if !d.open {
		return
	}
	w := v.page.workspace
	discarded, saved := false, false
	changed := d.changed()
	dismissed, closed := dialog{name: "Redis member", title: firstText(onOneLine(firstPart(d.title)), tr("Member detail")), width: 960, height: min(760, w.height*0.85), stays: true}.declare(func() {
		ui.Column().FillWidth().FillHeight().Children(func() {
			if d.text.facts == nil {
				ui.Row().Fill().Center().Children(func() { ui.Spinner().Size(16, 16) })
				return
			}
			if d.kind == "hash" && d.text.writable {
				ui.Row().FillWidth().Shrink(0).PadY(8).Gap(8).Items(ui.Center).Children(func() {
					ui.Text(tr("Field")).FontSize(12).Color(mutedInk)
					ui.TextField(&d.field, tr("Field"), "").Basis(0).Grow(1).Height(28).FontSize(13).Mono().Disabled(v.saving)
				})
			}
			d.text.declareTools(0)
			d.text.declare(13, func() { d.save(v, nil) })
		})
	}, func() {
		if d.text.facts == nil {
			return
		}
		ui.Spacer()
		if d.text.writable {
			discarded = enabled(textButton("Discard", quietButton, nil), changed && !v.saving).Clicked()
			saved = enabled(textButton("Save", primaryButton, &lucide.Save), changed && !v.saving).Clicked()
		}
		if textButton("Copy member", outlineButton, &lucide.Copy).Clicked() {
			w.copyText(d.text.copied())
		}
	})
	switch {
	case discarded:
		ui.After(func() {
			d.field = d.named
			d.text.discard()
		})
	case saved:
		ui.After(func() { d.save(v, nil) })
	case (dismissed || closed) && !v.saving:
		if !changed {
			d.open = false
			return
		}
		ui.After(func() {
			w.redis.question.ask(redisQuestion{
				title: "Unsaved changes", message: "The changes of this entry were not saved. Discard them?", details: d.title, action: "Discard",
				proceed: func() { d.open = false },
			})
		})
	}
}

// save writes the entry. It stays open for more.
func (d *memberDialog) save(v *keyViewer, done func(ok bool)) {
	if done == nil {
		done = func(bool) {}
	}
	if !d.changed() || !v.writable() {
		done(!d.changed())
		return
	}
	text, err := d.text.result()
	if err == nil && d.kind == "hash" && d.field == "" {
		err = errors.New("Enter a field name")
	}
	if err != nil {
		v.page.workspace.report(err)
		done(false)
		return
	}
	var changes []map[string]any
	switch d.kind {
	case "list":
		changes = append(changes, map[string]any{"kind": "setItem", "index": d.item.Index, "value": text})
	case "hash":
		changes = append(changes, map[string]any{"kind": "updateField", "from": d.named, "field": d.field, "value": text})
	case "set":
		if text == d.named { // JSON that was only laid out in another way
			d.text.discard()
			done(true)
			return
		}
		// The new one first: when that fails, nothing is lost.
		changes = append(changes, map[string]any{"kind": "addMember", "member": text}, map[string]any{"kind": "removeMember", "member": d.named})
	case "zset":
		changes = append(changes, map[string]any{"kind": "updateScored", "from": d.named, "expectedScore": d.item.Score, "member": text, "score": d.item.Score})
	}
	runs := d.runs
	v.change(func(ok bool) {
		if ok && d.runs == runs {
			if d.kind != "hash" {
				d.field = text
			}
			d.named = d.field
			if d.kind == "hash" {
				d.title = d.field
			}
			d.runs++
			d.text.saved(examine([]byte(text), true))
		}
		done(ok)
	}, changes...)
}
