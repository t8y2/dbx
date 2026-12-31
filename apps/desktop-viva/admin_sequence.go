package main

import (
	"errors"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// sequenceProperties are those of a sequence that can be changed, as the user types them.
type sequenceProperties struct {
	Start     string `json:"start"`
	Min       string `json:"min"`
	Max       string `json:"max"`
	Increment string `json:"increment"`
	Cache     string `json:"cache"`
	Cycle     bool   `json:"cycle"`
}

type sequenceInfo struct {
	OID      string `json:"oid"`
	DataType string `json:"dataType"`
	sequenceProperties
	CanAlter     bool    `json:"canAlter"`
	LastValue    *string `json:"lastValue"`
	Called       bool    `json:"called"`
	StateFailure string  `json:"stateFailure"`
}

// sequenceDialog shows and changes the properties of a sequence. It follows
// PostgresSequenceDialog.vue.
type sequenceDialog struct {
	open     bool
	object   objectRequest
	loading  bool
	loads    int // tells the reply of the last load from one it replaced
	info     *sequenceInfo
	draft    sequenceProperties
	restarts bool
	restart  string

	written  sequenceWish // what sql changes
	writes   int
	sql      string
	mistake  string // why there is no SQL for the draft
	preview  sqlPreview
	saving   bool
	saved    bool
	unsure   bool // the change may have been made although the server did not say so
	failure  string
	question resultDialog // before changes are lost
}

type sequenceWish struct {
	sequenceProperties
	restarts bool
	restart  string
}

func (w *workspace) openSequence(object objectRequest) {
	d := &w.admin.sequence
	*d = sequenceDialog{open: true, object: object, loads: d.loads, writes: d.writes}
	d.load(w)
}

func (d *sequenceDialog) load(w *workspace) {
	d.loads++
	d.writes++
	d.loading, d.info, d.sql, d.mistake, d.failure = true, nil, "", "", ""
	d.restarts, d.restart, d.unsure = false, "", false
	load, object := d.loads, d.object
	w.background.run(func() func() {
		info, err := w.core.sequence(object)
		return func() {
			if d.loads != load {
				return
			}
			d.loading = false
			if err != nil {
				d.failure = err.Error()
				return
			}
			d.info, d.draft = info, info.sequenceProperties
			d.written = d.wish()
		}
	})
}

func (core *coreSession) sequence(object objectRequest) (*sequenceInfo, error) {
	info := &sequenceInfo{}
	return info, core.call("sequence.read", object, info)
}

func (d *sequenceDialog) wish() sequenceWish { return sequenceWish{d.draft, d.restarts, d.restart} }

func (d *sequenceDialog) changed() bool {
	return d.info != nil && (d.restarts || d.draft != d.info.sequenceProperties)
}

// write makes the statement for the draft. The core also tells what is wrong with it.
func (d *sequenceDialog) write(w *workspace) {
	d.writes++
	write := d.writes
	d.written = d.wish()
	change := struct {
		objectRequest
		DataType string             `json:"dataType"`
		Before   sequenceProperties `json:"before"`
		After    sequenceProperties `json:"after"`
		Restart  *string            `json:"restart,omitempty"`
	}{objectRequest: d.object, DataType: d.info.DataType, Before: d.info.sequenceProperties, After: d.draft}
	if restart := d.restart; d.restarts {
		change.Restart = &restart
	}
	w.background.run(func() func() {
		var sql string
		err := w.core.call("sequence.alter", change, &sql)
		return func() {
			if d.writes != write {
				return
			}
			d.sql, d.mistake = sql, ""
			if err != nil {
				d.mistake = err.Error()
			}
			d.preview.show(dialectFor(w.databaseType(d.object.target)), sql)
		}
	})
}

// save changes the sequence if it is still the one that was read.
func (d *sequenceDialog) save(w *workspace) {
	before, object, sql, load := *d.info, d.object, d.sql, d.loads
	at := target{ConnectionID: object.ConnectionID, Database: object.Database}
	w.guardChange(at, "Sequence properties", sql, func() {
		d.saving, d.saved, d.failure = true, false, ""
		w.background.run(func() func() {
			sent := false
			now, err := w.core.sequence(object)
			if err == nil && (now.OID != before.OID || now.DataType != before.DataType || now.sequenceProperties != before.sequenceProperties) {
				err = errors.New("The sequence was replaced or its parameters changed. Refresh its properties before saving.") //nolint:staticcheck // shown as it is
			}
			if err == nil {
				sent = true
				err = w.core.runStatement(at, sql, object.Name)
			}
			return func() {
				w.historyChanged()
				if d.loads != load {
					return
				}
				d.saving = false
				if err != nil {
					d.failure, d.unsure = err.Error(), sent
					return
				}
				d.load(w)
				d.saved = true
			}
		})
	})
}

// leave does what would lose changes, after asking when there are any.
func (d *sequenceDialog) leave(then func()) {
	if !d.changed() {
		then()
		return
	}
	d.question = resultDialog{open: true, title: "Unsaved changes", action: "Discard", message: tr("Discard unsaved sequence changes?"), proceed: then}
}

func (d *sequenceDialog) declare(w *workspace) {
	if !d.open {
		return
	}
	if d.info != nil && d.wish() != d.written {
		d.write(w)
	}
	closeID := dialogPart("sequence", "leave")
	refresh, leave, save := false, false, false
	dismissed, closed := dialog{title: trf("Sequence properties · %s.%s", d.object.Schema, d.object.Name), width: 672, focus: closeID}.declare(func() {
		ui.Scroll().FillWidth().MaxHeight(w.height - 169).Children(func() {
			ui.Column().FillWidth().Gap(16).Children(func() { d.declareBody() })
		})
	}, func() {
		editable := d.info != nil && d.info.CanAlter && !d.loading && !d.saving && !d.unsure
		ui.Spacer()
		refresh = enabled(textButton(tr("Refresh"), outlineButton, nil), !d.loading && !d.saving).Clicked()
		leave = enabled(textButton(tr("Close"), outlineButton, nil).Hit(closeID, tr("Close")), !d.saving).Clicked()
		save = enabled(textButton(tr("Save"), primaryButton, nil), editable && d.sql != "" && d.mistake == "" && d.wish() == d.written).Clicked()
	})
	switch {
	case save:
		ui.After(func() { d.save(w) })
	case refresh:
		ui.After(func() { d.leave(func() { d.saved = false; d.load(w) }) })
	case (leave || dismissed || closed) && !d.saving:
		ui.After(func() { d.leave(func() { d.open = false; d.loads++ }) })
	}
	d.question.declare()
}

func (d *sequenceDialog) declareBody() {
	note := func(text string, size float32) ui.Box {
		return ui.Wrap(text).FontSize(size).LineHeight(size * 4 / 3).Color(mutedInk).FillWidth()
	}
	if d.saved {
		note(tr("Sequence changes saved."), 14).Color(succeededFill)
	}
	if d.failure != "" {
		note(d.failure, 14).Color(danger)
	}
	if d.unsure {
		note(tr("The server may have applied this change. Refresh the sequence before editing again to avoid repeating a restart."), 14)
	}
	if d.loading {
		note(tr("Loading..."), 14)
	}
	info := d.info
	if info == nil {
		return
	}
	ui.Column().FillWidth().Radius(6).Border(1, hairline).Pad(12).Gap(8).Children(func() {
		line := func(name, value string, mono bool) {
			ui.Row().FillWidth().Height(20).Gap(8).Items(ui.Center).Children(func() {
				ui.Text(tr(name)).FontSize(14).Color(mutedInk).Basis(0).Grow(1)
				text := ui.Text(value).FontSize(14).Color(ink).Basis(0).Grow(1)
				if mono {
					text.Mono()
				}
			})
		}
		value, called := "—", "—"
		if info.LastValue != nil {
			value, called = *info.LastValue, map[bool]string{true: "Yes", false: "No"}[info.Called]
		}
		line("Data type", info.DataType, false)
		line("Stored value (last_value)", value, true)
		line("Called since creation / restart", tr(called), false)
	})
	note(tr("Reading does not advance the sequence. With caching, the stored value may include reserved numbers; it is not necessarily the last value returned to an application."), 12)
	if info.LastValue == nil {
		note(trf("Sequence state is unavailable. SELECT privilege on the sequence and USAGE on its schema are required. %s", info.StateFailure), 12)
	}
	if !info.CanAlter {
		note(tr("Only the sequence owner or a role with the owner's privileges can edit these properties."), 14)
	}
	locked := !info.CanAlter || d.saving || d.unsure
	field := func(label string, value *string) {
		ui.Column().Basis(0).Grow(1).Children(func() {
			ui.Text(tr(label)).FontSize(14).LineHeight(20).Color(ink)
			ui.TextField(value, tr(label), "").FillWidth().Height(32).Disabled(locked)
		})
	}
	ui.Column().FillWidth().Gap(12).Children(func() {
		pair := func(items func()) { ui.Row().FillWidth().Gap(12).Items(ui.End).Children(items) }
		pair(func() { field("Start value", &d.draft.Start); field("Minimum value", &d.draft.Min) })
		pair(func() { field("Maximum value", &d.draft.Max); field("Increment", &d.draft.Increment) })
		pair(func() {
			field("Cache size", &d.draft.Cache)
			ui.Row().Basis(0).Grow(1).Height(36).Items(ui.Center).Children(func() {
				ui.Checkbox(&d.draft.Cycle, tr("Cycle")).FontSize(14).Weight(gfx.WeightRegular).Gap(8).Disabled(locked)
			})
		})
		note(tr("Start value changes the default for future restarts, not the current value. Other sessions may still use previously cached values after parameter changes."), 12)
		ui.Divider()
		ui.Checkbox(&d.restarts, tr("Reset the next value")).FontSize(14).Weight(gfx.WeightRegular).Gap(8).Disabled(locked)
		if d.restarts {
			ui.TextField(&d.restart, tr("Reset the next value"), "").FillWidth().Height(32).Disabled(locked)
			note(tr("The next nextval will return this value. Restarting may reuse existing values and cause duplicate keys. Concurrent sequence operations may wait for this change."), 12)
		}
	})
	if d.mistake != "" {
		note(d.mistake, 14).Color(danger)
	}
	if d.sql != "" {
		ui.Column().FillWidth().Gap(4).Children(func() {
			note(tr("SQL to execute"), 12)
			d.preview.declareText(true, 140)
		})
	}
}
