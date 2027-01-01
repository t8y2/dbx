package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// What writing a key to another server would do, or has done.
const (
	keyCreated   = "create"
	keyUpdated   = "update"
	keyUnchanged = "unchanged"
	keySkipped   = "skipped"
	keyApplied   = "applied"
)

// What happens to keys that have another value there.
const (
	stopAtConflict = "ABORT"
	skipConflicts  = "SKIP"
	overwriteThem  = "OVERWRITE"
)

const (
	keysSyncMost = 10_000
	keyLookups   = 8 // at a time
)

type keyTransferRow struct {
	entry  bundleEntry
	name   string
	before *keyFacts // of the key that is there
	does   string
	reason string
	chosen bool
}

// keysTransfer writes the keys of a file, or of this server, to a server, after showing what
// would change. It never deletes a key.
type keysTransfer struct {
	open   bool
	sync   bool // from this server, else from a file
	target string
	policy string
	every  bool // all keys, else those of the prefix
	prefix string

	bundle   *keysBundle
	rows     []keyTransferRow
	ready    bool // the rows are of what is chosen
	setting  bool // what is chosen can be changed, though it is ready
	reading  bool
	stop     context.CancelFunc
	progress string
	applying bool
	problem  string
	round    int
	filter   string
	list     ui.ListState
}

// readBundle reads a file that the web client or this one wrote.
func readBundle(data []byte) (*keysBundle, error) {
	var bundle keysBundle
	if err := json.Unmarshal(data, &bundle); err != nil {
		return nil, err
	}
	if bundle.Format != "dbx-etcd-bundle" || bundle.Version != 1 || bundle.Entries == nil {
		return nil, errors.New(tr("Unsupported etcd bundle. Expected DBX etcd bundle v1."))
	}
	known := func(v *keyValue) bool {
		if v == nil || v.Encoding != "utf8" && v.Encoding != "base64" {
			return false
		}
		_, _, ok := v.readable()
		return ok
	}
	for i := range bundle.Entries {
		if !known(bundle.Entries[i].Key) || !known(bundle.Entries[i].Value) {
			return nil, errors.New(tr("Invalid etcd bundle entry."))
		}
	}
	return &bundle, nil
}

func (e *bundleEntry) leased() bool {
	return e.Facts != nil && e.Facts.Lease != nil && *e.Facts.Lease != "0" && *e.Facts.Lease != ""
}

// compareKey says what writing an entry does to the key that is there.
func compareKey(entry *bundleEntry, there *keyReply, access *keysAccess) keyTransferRow {
	row := keyTransferRow{entry: *entry, name: entry.Key.shown()}
	switch {
	case entry.leased():
		row.does, row.reason = keySkipped, "Leased keys are skipped by default."
	case !access.covers(row.name, entry.Key):
		row.does, row.reason = keySkipped, "The target connection does not have permission to write this Key."
	case !there.Found:
		row.does, row.chosen = keyCreated, true
	case bytes.Equal(entry.Value.bytes(), there.Value.bytes()):
		row.does = keyUnchanged
	default:
		row.does, row.before = keyUpdated, there.Facts
	}
	return row
}

func (t *keysTransfer) selectable(row *keyTransferRow) bool {
	return row.does == keyCreated || row.does == keyUpdated && (!t.sync || t.policy == overwriteThem)
}

func (t *keysTransfer) count(does string) int {
	count := 0
	for i := range t.rows {
		if t.rows[i].does == does {
			count++
		}
	}
	return count
}

func (t *keysTransfer) chosen() []int {
	var chosen []int
	for i := range t.rows {
		if t.rows[i].chosen && t.selectable(&t.rows[i]) {
			chosen = append(chosen, i)
		}
	}
	return chosen
}

// choose marks what the policy allows.
func (t *keysTransfer) choose() {
	for i := range t.rows {
		t.rows[i].chosen = t.selectable(&t.rows[i])
	}
}

func (t *keysTransfer) blocked() bool {
	return t.sync && t.policy == stopAtConflict && t.count(keyUpdated) > 0
}

// forget drops what was read, because something else is chosen now.
func (t *keysTransfer) forget() {
	t.round++
	if t.stop != nil {
		t.stop()
		t.stop = nil
	}
	t.rows, t.ready, t.reading, t.problem = nil, false, false, ""
}

// etcdTargets are the connections to etcd that keys can go to.
func (p *keysPage) etcdTargets(others bool) options {
	var targets options
	for i := range p.workspace.connections {
		c := &p.workspace.connections[i]
		if c.DatabaseType == "etcd" && !(others && c.ID == p.at.ConnectionID) {
			targets = append(targets, struct{ value, name string }{c.ID, c.Name})
		}
	}
	return targets
}

func (p *keysPage) importKeys() {
	w := p.workspace
	paths, err := app.OpenFiles(app.OpenFileOptions{Filters: []app.FileFilter{{Name: "DBX etcd Bundle", Pattern: "*.json"}}})
	path, ok := w.picked(paths, err)
	if !ok {
		return
	}
	w.background.run(func() func() {
		data, err := os.ReadFile(path)
		var bundle *keysBundle
		if err == nil {
			bundle, err = readBundle(data)
		}
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			p.transfer = keysTransfer{open: true, target: p.at.ConnectionID, policy: overwriteThem, bundle: bundle, round: p.transfer.round + 1}
			p.compareKeys()
		}
	})
}

func (p *keysPage) syncKeys() {
	t := keysTransfer{open: true, sync: true, policy: stopAtConflict, prefix: p.prefix, round: p.transfer.round + 1}
	if targets := p.etcdTargets(true); len(targets) > 0 {
		t.target = targets[0].value
	}
	p.transfer = t
}

// compareKeys reads the keys that are to go, and what is there.
func (p *keysPage) compareKeys() {
	t := &p.transfer
	bundle := t.bundle
	t.forget()
	ctx, stop := context.WithCancel(context.Background())
	t.reading, t.stop, t.progress = true, stop, ""
	w, from, to, round, sync := p.workspace, p.at.ConnectionID, t.target, t.round, t.sync
	prefix := t.prefix
	if t.every {
		prefix = ""
	}
	say := func(text string) {
		w.background.post(func() {
			if t.round == round {
				t.progress = text
			}
		})
	}
	w.background.run(func() func() {
		var access keysAccess
		err := w.core.call("etcd.access", map[string]any{"connectionId": to}, &access)
		learned := err
		if err == nil && sync {
			bundle, err = w.core.bundleOf(ctx, from, prefix, func(read int) { say(trf("%d keys read", read)) })
		}
		var rows []keyTransferRow
		if err == nil {
			rows, err = w.core.compareBundle(ctx, to, bundle, &access, func(done int) {
				say(trf("%d of %d keys compared", done, len(bundle.Entries)))
			})
		}
		return func() {
			stop()
			w.learnAccess(to, access, learned)
			if t.round != round {
				return
			}
			t.reading, t.stop = false, nil
			if err != nil {
				t.problem = keyProblem(err, false)
				return
			}
			t.rows, t.ready, t.setting = rows, true, false
			t.choose()
		}
	})
}

// bundleOf reads the keys of a server as a file would have them.
func (core *coreSession) bundleOf(ctx context.Context, connectionID, prefix string, progress func(int)) (*keysBundle, error) {
	keys, _, err := core.scanKeysUpTo(ctx, connectionID, prefix, keysSyncMost, progress)
	if err != nil {
		return nil, err
	}
	data, err := keysFile(keys, keyFileFormats[0], prefix, "", "prefix", timeZero)
	if err != nil {
		return nil, err
	}
	return readBundle(data)
}

// compareBundle looks up every key of a bundle on a server.
func (core *coreSession) compareBundle(ctx context.Context, connectionID string, bundle *keysBundle, access *keysAccess, progress func(int)) ([]keyTransferRow, error) {
	rows := make([]keyTransferRow, len(bundle.Entries))
	next := make(chan int)
	var lock sync.Mutex
	var failure error
	done := 0
	var workers sync.WaitGroup
	for range min(keyLookups, len(rows)) {
		workers.Go(func() {
			for i := range next {
				entry := &bundle.Entries[i]
				var there keyReply
				var err error
				if !entry.leased() && access.covers(entry.Key.shown(), entry.Key) {
					there, err = core.readKey(connectionID, entry.Key.shown(), entry.Key)
				}
				row := compareKey(entry, &there, access)
				lock.Lock()
				rows[i] = row
				if failure = cmpError(failure, err); err == nil {
					if done++; done%100 == 0 {
						progress(done)
					}
				}
				lock.Unlock()
			}
		})
	}
	failed := func() bool {
		lock.Lock()
		defer lock.Unlock()
		return failure != nil
	}
	for i := range rows {
		if ctx.Err() != nil || failed() {
			break
		}
		next <- i
	}
	close(next)
	workers.Wait()
	if failure == nil {
		failure = ctx.Err()
	}
	return rows, failure
}

func cmpError(first, second error) error {
	if first != nil {
		return first
	}
	return second
}

// applyKeys writes the chosen keys. A key that somebody changed since it was compared stops
// it, and the rest is compared again.
func (p *keysPage) applyKeys() {
	t := &p.transfer
	chosen := t.chosen()
	if len(chosen) == 0 || t.blocked() || t.applying {
		return
	}
	t.problem = ""
	rows := make([]keyTransferRow, len(chosen))
	for i, at := range chosen {
		rows[i] = t.rows[at]
	}
	w, to := p.workspace, t.target
	p.changeAt(to, "Import", trf("%d selected", len(rows)), &t.applying, func() func() {
		written := 0
		var err error
		for i := range rows {
			change := keyChange{Bytes: rows[i].entry.Key}
			if rows[i].does == keyCreated {
				change.Created = "0"
			} else if rows[i].before != nil {
				change.Modified = given(rows[i].before.Modified)
			}
			if err = w.core.keys("put", to, map[string]any{"key": rows[i].name, "value": rows[i].entry.Value, "options": change}, new(any)); err != nil {
				break
			}
			written++
		}
		return func() {
			t.applying = false
			if to == p.at.ConnectionID {
				p.read(nil)
			}
			if err == nil {
				t.open = false
				w.toaster.Show(trf("Applied %d operations", written), "", ui.ToastSuccess)
				return
			}
			p.compareKeys()
			t.problem = trf("Applied %d operations before the batch stopped: %s. The preview has been refreshed; retry only the remaining selected operations.", written, keyProblem(err, false))
		}
	})
}

var conflictPolicies = words{{stopAtConflict, "Stop at a conflict"}, {skipConflicts, "Skip conflicts"}, {overwriteThem, "Overwrite the target"}}

var conflictHints = map[string]string{
	stopAtConflict: "When a key has another value there, nothing is written.",
	skipConflicts:  "Only keys that are missing there are created.",
	overwriteThem:  "Keys with another value there get the value from here. Check the conflicts first.",
}

func (p *keysPage) declareTransfer() {
	t := &p.transfer
	if !t.open {
		return
	}
	ui.Key("keys transfer")
	title := "Import preview"
	if t.sync {
		title = "Sync keys to another connection"
	}
	busy := t.reading || t.applying
	targets := p.etcdTargets(t.sync)
	target := p.workspace.connection(t.target)
	refused := target != nil && target.ReadOnly || t.ready && !t.reading && len(t.rows) > 0 && p.cannotWrite(t.target)
	cancel, preview, apply := false, false, false
	room := ui.PageBounds()
	dismissed, closed := dialog{title: tr(title), width: min(room.Width*0.96, 980), height: float32(int(min(room.Height*0.86, 760)))}.declare(func() {
		ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Gap(12).Children(func() {
			if t.sync {
				ui.Column().FillWidth().Shrink(0).Children(func() {
					hint("Keys are copied from here to there. Nothing is deleted on either side.")
				})
				p.declareSyncChoices(targets, busy)
			} else if chosen, box := choose("Select target etcd connection", t.target, targets); true {
				if box.FillWidth().Disabled(busy); chosen != t.target {
					t.target = chosen
					ui.After(p.compareKeys)
				}
			}
			if t.problem != "" {
				ui.Wrap(t.problem).FontSize(12).LineHeight(20).Color(danger).FillWidth().Shrink(0)
			}
			if refused {
				caution("The target connection is read-only; import and sync operations cannot be applied.")
			}
			ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Radius(6).Border(1, hairline).Clip().Children(p.declareTransferRows)
		})
	}, func() {
		chosen := len(t.chosen())
		ui.Text(trf("%d operations selected", chosen)).FontSize(12).Color(mutedInk)
		if t.blocked() {
			ui.Text(tr("Resolve the conflicts or choose another policy.")).FontSize(12).Color(danger)
		}
		ui.Spacer()
		cancel = enabled(textButton("Cancel", outlineButton, nil), !t.applying).Clicked()
		if t.sync && !t.ready {
			preview = enabled(textButton("Preview", primaryButton, nil), !busy && t.target != "" && (t.every || t.prefix != "")).Clicked()
			return
		}
		kind := primaryButton
		if t.sync && t.policy == overwriteThem && t.count(keyUpdated) > 0 {
			kind = dangerButton
		}
		apply = enabled(textButton("Apply operations", kind, nil), !busy && !refused && chosen > 0 && !t.blocked()).Clicked()
	})
	switch {
	case preview:
		ui.After(p.compareKeys)
	case apply:
		ui.After(p.applyKeys)
	case (cancel || dismissed || closed) && !t.applying:
		t.forget()
		t.open = false
	}
}

func (p *keysPage) cannotWrite(connectionID string) bool {
	access := p.workspace.keysAccess[connectionID]
	return !access.writable()
}

func (p *keysPage) declareSyncChoices(targets options, busy bool) {
	t := &p.transfer
	changed := false
	ui.Row().FillWidth().Shrink(0).Gap(16).Items(ui.Start).Children(func() {
		field := func(label string, width float32, body func()) {
			box := ui.Column().Gap(6)
			if width > 0 {
				box.Width(width).Shrink(0)
			} else {
				box.Basis(0).Grow(1).MinWidth(0)
			}
			box.Children(func() {
				ui.Text(tr(label)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
				body()
			})
		}
		field("Target connection", 240, func() {
			chosen, box := choose("Target connection", t.target, targets)
			box.FillWidth().Disabled(busy)
			changed = chosen != t.target
			t.target = chosen
		})
		field("Keys", 200, func() {
			ui.Row().Height(32).Gap(8).Items(ui.Center).Children(func() {
				if enabled(choiceButton(tr("Prefix"), !t.every), !busy).Clicked() && t.every {
					t.every, changed = false, true
				}
				if enabled(choiceButton(tr("All Keys"), t.every), !busy).Clicked() && !t.every {
					t.every, changed = true, true
				}
			})
		})
		if t.every {
			field("Prefix", 0, func() {
				ui.Row().Height(32).Items(ui.Center).Children(func() {
					ui.Text(trf("All keys, at most %d", keysSyncMost)).FontSize(12).Color(mutedInk)
				})
			})
		} else {
			field("Prefix", 0, func() {
				box := ui.TextField(&t.prefix, tr("Prefix"), "/apps/").Icon(lucide.Search).FillWidth().Height(32).Disabled(busy)
				changed = box.Changed() || changed
				if box.Submitted() && t.target != "" && t.prefix != "" {
					ui.After(p.compareKeys)
				}
			})
		}
	})
	ui.Row().FillWidth().Shrink(0).Gap(12).Items(ui.Center).Children(func() {
		ui.Text(tr("Conflicts")).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Shrink(0)
		for _, policy := range conflictPolicies {
			ui.Key(policy.value)
			if enabled(choiceButton(tr(policy.text), t.policy == policy.value), !busy).Clicked() {
				t.policy = policy.value
				t.choose()
			}
		}
		tint := mutedInk
		if t.policy == overwriteThem {
			tint = danger
		}
		ui.Wrap(tr(conflictHints[t.policy])).FontSize(12).LineHeight(18).Color(tint).Basis(0).Grow(1).MinWidth(0)
	})
	if changed {
		ui.After(t.forget)
	}
}

var transferWords = map[string]string{keyCreated: "Create", keyUpdated: "Overwrite", keyUnchanged: "Unchanged", keySkipped: "Skipped", keyApplied: "Applied successfully"}

func (p *keysPage) declareTransferRows() {
	t := &p.transfer
	switch {
	case t.reading:
		ui.Column().Fill().Gap(8).Center().Children(func() {
			ui.Spinner().Size(16, 16)
			ui.Text(firstText(t.progress, tr("Loading keys..."))).FontSize(12).Color(mutedInk)
		})
		return
	case !t.ready:
		declareNotice(tr("Choose where the keys go and which ones, then preview the changes."), mutedInk, false)
		return
	}
	query := strings.ToLower(strings.TrimSpace(t.filter))
	shown := make([]int, 0, len(t.rows))
	for i := range t.rows {
		if query == "" || strings.Contains(strings.ToLower(t.rows[i].name), query) {
			shown = append(shown, i)
		}
	}
	ui.Row().FillWidth().Height(44).Shrink(0).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.TextField(&t.filter, tr("Filter keys"), tr("Filter keys")).Icon(lucide.Search).Basis(0).Grow(1).MinWidth(0).Height(28)
		for _, fact := range []struct {
			does string
			tint gfx.Color
		}{{keyCreated, newLineInk}, {keyUpdated, changedLineInk}, {keyUnchanged, mutedInk}, {keySkipped, mutedInk}} {
			if count := t.count(fact.does); count > 0 {
				pill(fmt.Sprintf("%s %d", tr(t.word(fact.does)), count), fact.tint)
			}
		}
	})
	can := slices.DeleteFunc(slices.Clone(shown), func(i int) bool { return !t.selectable(&t.rows[i]) })
	marked := 0
	for _, i := range can {
		if t.rows[i].chosen {
			marked++
		}
	}
	ui.Row().FillWidth().Height(30).Shrink(0).PadX(12).Gap(10).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.4)).DrawOver(drawLowerEdge).Children(func() {
		every := len(can) > 0 && marked == len(can)
		if ui.Checkbox(&every, tr("Select all")).Size(14, 14).Shrink(0).Mixed(marked > 0 && marked < len(can)).Disabled(len(can) == 0 || t.applying).Changed() {
			for _, i := range can {
				t.rows[i].chosen = every
			}
		}
		ui.Text(tr("Key")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Basis(0).Grow(1).MinWidth(0)
		ui.Text(tr("Operation")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Width(260).Shrink(0)
	})
	if len(shown) == 0 {
		declareNotice(tr("No keys found"), mutedInk, false)
		return
	}
	ui.List(&t.list, len(shown), func(listed ui.ListRow) {
		row := &t.rows[shown[listed.Index]]
		listed.Element.FillWidth().Height(30).PadX(12).Gap(10).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
			can := t.selectable(row)
			on := row.chosen && can
			if ui.Checkbox(&on, row.name).Size(14, 14).Shrink(0).Disabled(!can || t.applying).Changed() {
				row.chosen = on
			}
			ui.Text(row.name).FontSize(12).Mono().Color(ink).Ellipsis().Basis(0).Grow(1).MinWidth(0)
			tint := mutedInk
			switch row.does {
			case keyCreated:
				tint = newLineInk
			case keyUpdated:
				tint = changedLineInk
			}
			ui.Row().Width(260).Shrink(0).Gap(8).Items(ui.Center).Children(func() {
				pill(tr(t.word(row.does)), tint)
				if row.reason != "" {
					ui.Text(tr(row.reason)).FontSize(11).Color(mutedInk).Ellipsis().EllipsisTooltip(true)
				}
			})
		})
	}).Label(tr("Key")).FillWidth().Basis(0).Grow(1)
}

// word is what a row does. A key with another value is a conflict unless it is overwritten.
func (t *keysTransfer) word(does string) string {
	if does == keyUpdated && t.sync && t.policy != overwriteThem {
		return "Conflict"
	}
	return transferWords[does]
}
