package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// prettyKey lays out a value that is JSON.
func prettyKey(text string) (laid string, ok bool) {
	trimmed := strings.TrimSpace(text)
	if !strings.HasPrefix(trimmed, "{") && !strings.HasPrefix(trimmed, "[") {
		return "", false
	}
	var out bytes.Buffer
	if json.Indent(&out, []byte(trimmed), "", "  ") != nil {
		return "", false
	}
	return out.String(), true
}

const (
	kvPlain  = "text"
	kvJSON   = "json"
	kvBinary = "base64"

	forGood   = "permanent"
	forATime  = "ttl"
	withLease = "lease"
)

// keyEditor creates a key or changes its value.
type keyEditor struct {
	open     bool
	creating bool
	key      string
	text     string
	code     codeText // the text while it is edited
	shown    bool     // the code has the text
	format   string
	mode     string // of a new node of ZooKeeper
	expiry   string
	seconds  string
	lease    string
	flags    string // of Consul
	problem  string
	saving   bool
	before   *keyReply
	bytes    *keyValue
	fields   fieldStates
}

func (p *keysPage) create(parent string) {
	if p.readOnly() {
		return
	}
	key := p.server().clean(parent)
	if key != "" && !strings.HasSuffix(key, "/") {
		key += "/"
	}
	p.editor = keyEditor{open: true, creating: true, key: key, format: kvPlain, mode: "persistent", expiry: forGood, flags: "0"}
}

func (p *keysPage) edit() {
	if p.reply == nil || !p.reply.Found || !p.editable() {
		return
	}
	e := keyEditor{open: true, key: p.path, before: p.reply, bytes: p.bytes, expiry: forGood, flags: "0"}
	if p.reply.Facts != nil && p.reply.Facts.Flags != nil {
		e.flags = *p.reply.Facts.Flags
	}
	e.take(p.reply.Value)
	if lease := p.reply.Facts.lease(); lease != "" {
		e.expiry, e.lease = withLease, lease
	}
	p.editor = e
}

func (p *keysPage) clone() {
	e := keyEditor{open: true, creating: true, key: p.path, mode: "persistent", expiry: forGood}
	e.take(p.reply.Value)
	p.editor = e
}

// take puts a value into the editor.
func (e *keyEditor) take(value *keyValue) {
	if value != nil {
		e.text = value.Data
	}
	e.format = keyFormat(value)
}

func (e *keyEditor) size() int {
	if e.format == kvBinary {
		return base64.StdEncoding.DecodedLen(len(strings.Join(strings.Fields(e.text), ""))) - strings.Count(e.text, "=")
	}
	return len(e.text)
}

// change is what is asked of the server, or what is wrong with it.
func (e *keyEditor) change(server *keyServer, expires bool) (key string, value keyValue, change keyChange, problem string) {
	key, value = strings.TrimSpace(e.key), keyValue{"utf8", e.text}
	tree := server.isTree()
	switch {
	case key == "" && tree:
		return key, value, change, tr("Znode path is required")
	case key == "":
		return key, value, change, tr(keyIsMissing)
	case tree && keyPathOf(key) == "/":
		return key, value, change, tr("Root znode cannot be modified. Enter a child znode path.")
	}
	if problem := valueProblem(e.text, e.format); problem != "" {
		return key, value, change, problem
	}
	if e.format == kvBinary {
		value = keyValue{"base64", strings.Join(strings.Fields(e.text), "")}
	}
	if server.most > 0 && e.size() > server.most {
		return key, value, change, tr("Consul KV values cannot exceed 512 KiB.")
	}
	if server.flags {
		change.Flags = strings.TrimSpace(e.flags)
		if _, err := strconv.ParseUint(change.Flags, 10, 64); err != nil {
			return key, value, change, tr("Flags must be a whole number from 0 to 18446744073709551615")
		}
	}
	if tree {
		if key, change.Write = keyPathOf(key), "update"; e.creating {
			change.Write, change.Mode = "create", e.mode
		}
		return key, value, change, ""
	}
	if change.Created = "0"; !e.creating {
		change.Created, change.Bytes = "", e.bytes
		if e.before.Facts != nil {
			change.Modified = given(e.before.Facts.Modified)
		}
	}
	switch e.expiry {
	case forATime:
		seconds, err := strconv.ParseInt(strings.TrimSpace(e.seconds), 10, 64)
		if err != nil || seconds <= 0 || !expires {
			return key, value, change, tr("TTL must be a positive integer")
		}
		change.TTL = seconds
	case withLease:
		lease, err := strconv.ParseInt(strings.TrimSpace(e.lease), 10, 64)
		if err != nil || lease <= 0 {
			return key, value, change, tr("Lease ID must be a valid positive 64-bit integer")
		}
		change.Lease = strconv.FormatInt(lease, 10)
	}
	return key, value, change, ""
}

func (p *keysPage) store() {
	e := &p.editor
	key, value, change, problem := e.change(p.server(), p.expires && p.isAdmin())
	if problem == "" && !p.canWrite(key, change.Bytes) {
		problem = tr("Read-only")
	}
	if e.problem = problem; problem != "" {
		return
	}
	before := ""
	if !e.creating && e.before.Value != nil {
		before = e.before.Value.Data
	}
	review := func() {
		p.review.show("Review value changes", "Save", before, value.Data, func() { p.write(key, value, change) })
	}
	if e.format != "yaml" && e.format != "kubernetes" {
		review()
		return
	}
	e.saving = true
	w := p.workspace
	w.background.run(func() func() {
		problem, err := w.core.yamlProblem(value.Data)
		return func() {
			if e.saving = false; err != nil {
				problem = err.Error()
			}
			if e.problem = problem; problem == "" {
				review()
			}
		}
	})
}

// change runs work, which writes to the server, once the user has agreed to what there is to
// agree to on production. busy is set while it runs.
func (p *keysPage) change(action, about string, busy *bool, work func() func()) {
	p.changeAt(p.at.ConnectionID, action, about, busy, work)
}

// changeAt is change for another connection.
func (p *keysPage) changeAt(connectionID, action, about string, busy *bool, work func() func()) {
	w := p.workspace
	w.gate.ask(w, target{ConnectionID: connectionID}, "Database administration", tr(action)+"\n"+about, func() {
		*busy = true
		w.background.run(work)
	})
}

// write stores what the user saw in the review.
func (p *keysPage) write(key string, value keyValue, change keyChange) {
	e := &p.editor
	w, id, creating := p.workspace, p.at.ConnectionID, e.creating
	p.change(p.words().edit, key, &e.saving, func() func() {
		var reply struct {
			Key     *string `json:"key"`
			Created *string `json:"createdKey"` // with the number of a sequence
		}
		err := w.core.keys("put", id, map[string]any{"key": key, "value": value, "options": change}, &reply)
		return func() {
			p.review.open = false
			if e.saving = false; err != nil {
				e.problem = keyProblem(err, creating)
				return
			}
			e.open = false
			w.toaster.Show(tr(p.words().saved), "", ui.ToastSuccess)
			if creating {
				made := firstText(given(reply.Created), given(reply.Key), key)
				if server := p.server(); server.levels {
					for path := server.parent(made); !server.isTop(path); path = server.parent(path) {
						p.open[path] = true
					}
				}
				p.read(func() { p.choose(&keySummary{Key: made}) })
				return
			}
			p.read(nil)
		}
	})
}

func (p *keysPage) declareDialogs() {
	p.declareEditor()
	p.declareNaming()
	p.declareRemoval()
	p.declareHistory()
	p.review.declare()
	p.declareWatchForm()
	p.declareTransfer()
	p.declareGrant()
	p.question.declare()
	if p.consul != nil {
		p.consul.declareDialogs()
	}
}

func (p *keysPage) declareEditor() {
	e, words := &p.editor, p.words()
	if !e.open {
		return
	}
	ui.Key("key editor")
	title, cancel := words.edit, false
	if e.creating {
		title = words.add
	}
	server := p.server()
	dismissed, closed := dialog{title: tr(title), width: 760, fills: e.creating}.declare(func() {
		ui.Column().FillWidth().Gap(14).Children(func() {
			ui.Column().FillWidth().Gap(6).Children(func() {
				ui.Text(tr(words.name)).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
				field := lineField(&e.key, words.name, words.example)
				if !e.creating {
					field.Disabled(true)
				}
				if e.key == "/registry" || strings.HasPrefix(e.key, "/registry/") {
					caution(tr("This key is under /registry/, a namespace commonly used by control-plane components. Verify the owner and impact before saving."))
				}
			})
			switch {
			case len(server.modes) > 0 && e.creating:
				ui.Column().FillWidth().Gap(6).Children(func() {
					ui.Text(tr("Create Mode")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
					var box ui.Box
					e.mode, box = choose("Create Mode", e.mode, server.modes.options())
					box.FillWidth()
				})
			case server.expiry:
				p.declareExpiry()
			case server.flags:
				ui.Column().FillWidth().Gap(6).Children(func() {
					ui.Text(tr("Flags")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
					lineField(&e.flags, "Flags", "0")
				})
			}
			ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(tr("Value content")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
				ui.Text(strconv.Itoa(e.size()) + " B").FontSize(12).Color(mutedInk)
				ui.Spacer()
				if e.format == kvJSON && compactButton("Pretty", nil).Clicked() {
					if laid, ok := prettyKey(e.text); ok {
						e.text, e.problem, e.shown = laid, "", false
					} else {
						e.problem = tr("Invalid JSON")
					}
				}
				if format, _ := choose("Value format", e.format, formatsOf(server)); format != e.format {
					e.format, e.problem = format, ""
					e.code.speak(keyGrammar(format))
				}
			})
			if !e.shown {
				e.shown = true
				e.code.show(e.text, keyGrammar(e.format))
			}
			ui.Column().FillWidth().Height(260).Radius(6).Border(1, hairline).Clip().Children(func() {
				e.code.declare(tr("Value content"))
			})
			e.text = e.code.text()
			if e.problem != "" {
				ui.Wrap(e.problem).FontSize(12).LineHeight(20).Color(danger).FillWidth()
			}
		})
	}, func() {
		if e.problem == tr(keyOutdated) && compactButton("Refresh", &lucide.RefreshCw).Clicked() {
			e.open = false
			p.fetch()
		}
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		if enabled(textButton("Save", primaryButton, nil), !e.saving).Clicked() {
			p.store()
		}
	})
	if (cancel || dismissed || closed) && !e.saving {
		e.open = false
	}
}

var createModes = words{
	{"persistent", "Persistent"}, {"ephemeral", "Ephemeral"}, {"persistent_sequential", "Persistent Sequential"}, {"ephemeral_sequential", "Ephemeral Sequential"},
}

func (p *keysPage) declareExpiry() {
	e := &p.editor
	ui.Column().FillWidth().Gap(6).Children(func() {
		ui.Text(tr("Expiry policy")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		ui.Flow().Gap(8).Children(func() {
			for _, one := range []struct {
				value, name, about string
				on                 bool
			}{
				{forGood, "Permanent", "Do not attach a lease; the key will not expire automatically", true},
				{forATime, "Time to live (TTL)", "Create a temporary lease that expires after the configured duration", p.expires && p.isAdmin()},
				{withLease, "Bind lease", "Attach the key to an existing Lease ID", p.managesLeases()},
			} {
				ui.Key(one.value)
				if enabled(choiceButton(tr(one.name), e.expiry == one.value).Tooltip(tr(one.about)), one.on).Clicked() {
					if e.expiry = one.value; one.value == withLease {
						ui.After(p.readLeases)
					}
				}
			}
		})
		switch e.expiry {
		case forATime:
			lineField(&e.seconds, "TTL (seconds)", tr("Positive integer"))
		case withLease:
			if p.leases.list != nil {
				choices := options{{"", tr("Select an existing Lease")}}
				for i := range p.leases.list {
					lease := &p.leases.list[i]
					choices = append(choices, struct{ value, name string }{string(lease.ID), fmt.Sprintf("%s · TTL %ds", lease.ID, lease.left())})
				}
				if len(choices) > 1 {
					chosen, box := choose("Select an existing Lease", e.lease, choices)
					box.FillWidth()
					e.lease = chosen
				}
			}
			lineField(&e.lease, "Lease ID", tr("Enter an existing Lease ID"))
		}
	})
}

// keyNaming gives a key another name.
type keyNaming struct {
	open    bool
	copies  bool // the value goes to another key, and the old one stays
	name    string
	problem string
	busy    bool
}

func (p *keysPage) rename() { p.naming = keyNaming{open: true, name: p.path} }
func (p *keysPage) copyAs() { p.naming = keyNaming{open: true, name: p.path, copies: true} }

func (p *keysPage) declareNaming() {
	n := &p.naming
	if !n.open {
		return
	}
	ui.Key("key name")
	action, method := "Rename", "rename"
	if n.copies {
		action, method = "Clone", "copy"
	}
	cancel, agreed := false, false
	dismissed, closed := dialog{title: tr(action), width: 480}.declare(func() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			agreed = lineField(&n.name, "Key", p.words().example).AutoFocus().Submitted()
			if n.problem != "" {
				ui.Wrap(n.problem).FontSize(12).LineHeight(20).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		agreed = enabled(textButton(action, primaryButton, nil), !n.busy).Clicked() || agreed
	})
	if (cancel || dismissed || closed) && !n.busy {
		n.open = false
		return
	}
	if !agreed || n.busy {
		return
	}
	name := strings.TrimSpace(n.name)
	if name == "" {
		n.problem = tr(keyIsMissing)
		return
	}
	if name == p.path && !n.copies {
		n.open = false
		return
	}
	if !p.canWrite(name, nil) {
		n.problem = tr("Read-only")
		return
	}
	fields := map[string]any{"key": p.path, "newKey": name}
	if p.bytes != nil {
		fields["keyBytes"] = p.bytes
	}
	if p.reply.Facts != nil && p.reply.Facts.Modified != nil {
		fields["expectedModRevision"] = *p.reply.Facts.Modified
	}
	w, id := p.workspace, p.at.ConnectionID
	p.change(action, p.path+" → "+name, &n.busy, func() func() {
		err := w.core.keys(method, id, fields, new(any))
		return func() {
			if n.busy = false; err != nil {
				n.problem = keyProblem(err, true)
				return
			}
			n.open = false
			w.toaster.Show(tr("Key saved"), "", ui.ToastSuccess)
			p.choose(nil)
			p.read(func() { p.choose(&keySummary{Key: name}) })
		}
	})
}

func (p *keysPage) askRemoval() {
	if p.canWrite(p.path, p.bytes) && p.reply != nil && p.reply.Found && !p.locked() {
		p.removal = p.reply
	}
}

func (p *keysPage) declareRemoval() {
	if p.removal == nil {
		return
	}
	ui.Key("key removal")
	cancel, agreed := false, false
	agreeID := ui.ID()
	dismissed, closed := dialog{title: tr(p.words().remove), icon: &lucide.TriangleAlert, danger: true, width: 480, focus: agreeID}.declare(func() {
		ui.Wrap(p.path).FontSize(13).Mono().Color(ink).FillWidth()
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		agreed = textButton("Delete", dangerButton, nil).Hit(agreeID, tr("Delete")).Clicked()
	})
	switch {
	case agreed:
		p.remove()
	case cancel, dismissed, closed:
		p.removal = nil
	}
}

func (p *keysPage) remove() {
	fields := map[string]any{"key": p.path}
	if p.server().guards {
		if p.bytes != nil {
			fields["keyBytes"] = p.bytes
		}
		if p.removal.Facts != nil && p.removal.Facts.Modified != nil {
			fields["expectedModRevision"] = *p.removal.Facts.Modified
		}
	}
	p.removal = nil
	w, id := p.workspace, p.at.ConnectionID
	p.change(p.words().remove, p.path, new(bool), func() func() {
		err := w.core.keys("delete", id, fields, new(any))
		return func() {
			if err != nil {
				p.problem = keyProblem(err, false)
				return
			}
			w.toaster.Show(tr(p.words().removed), "", ui.ToastSuccess)
			p.choose(nil)
			p.read(nil)
		}
	})
}

// keyHistory are the values a key had, as long as the server keeps them.
type keyHistory struct {
	open    bool
	loading bool
	events  []keyEvent
	chosen  int
	failure string
	round   int
}

func (p *keysPage) showHistory() {
	h := &p.history
	round := h.round + 1
	*h = keyHistory{open: true, loading: true, round: round}
	fields := map[string]any{"key": p.path, "limit": 100}
	if p.bytes != nil {
		fields["keyBytes"] = p.bytes
	}
	w, id := p.workspace, p.at.ConnectionID
	w.background.run(func() func() {
		var reply struct {
			Events []keyEvent `json:"events"`
		}
		err := w.core.keys("history", id, fields, &reply)
		return func() {
			if h.round != round {
				return
			}
			h.loading, h.events = false, reply.Events
			if err != nil {
				h.failure = err.Error()
			}
		}
	})
}

func (p *keysPage) declareHistory() {
	h := &p.history
	if !h.open {
		return
	}
	ui.Key("key history")
	done, restore := false, false
	var value *keyValue
	if h.chosen < len(h.events) {
		value = h.events[h.chosen].Value
		if value == nil {
			value = h.events[h.chosen].Previous
		}
	}
	dismissed, closed := dialog{title: tr("History") + " · " + p.path, width: 760}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			switch {
			case h.loading:
				ui.Row().Height(80).FillWidth().Center().Children(func() { ui.Spinner().Size(16, 16) })
				return
			case h.failure != "":
				ui.Wrap(h.failure).FontSize(12).LineHeight(20).Color(danger).FillWidth()
				return
			case len(h.events) == 0:
				hint(tr("No keys found"))
				return
			}
			ui.Scroll().Lazy().FillWidth().Height(180).Radius(6).Border(1, hairline).Children(func() {
				for i := range h.events {
					event := &h.events[i]
					ui.KeyInt(i)
					row := ui.ButtonBase(event.Revision).FillWidth().Height(30).Shrink(0).PadX(12).Gap(12).Items(ui.Center).Justify(ui.Start).Focus(focusLook())
					if i == h.chosen {
						row.Background(accent)
					} else {
						row.Hover(ui.Look{}.Background(muted))
					}
					row.Children(func() {
						tint := ink
						if event.Type == "delete" {
							tint = danger
						}
						ui.Text(event.Revision).FontSize(12).Mono().Color(ink).Width(160).Shrink(0)
						ui.Text(event.Type).FontSize(12).Color(tint).Width(80).Shrink(0)
						size := "0"
						if event.Facts != nil {
							size = factText(event.Facts.Size)
						}
						ui.Text(size + " B").FontSize(12).Color(mutedInk)
					})
					if row.Clicked() {
						h.chosen = i
					}
				}
			})
			text, _, _ := value.readable()
			ui.Scroll().FillWidth().Height(200).Pad(12).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
				ui.Wrap(text).FontSize(12).LineHeight(20).Mono().Color(ink).FillWidth()
			})
		})
	}, func() {
		ui.Spacer()
		done = textButton("Cancel", outlineButton, nil).Clicked()
		restore = enabled(textButton("Compare", primaryButton, nil), value != nil && p.reply != nil && p.canWrite(p.path, p.bytes)).Clicked()
	})
	if restore {
		ui.After(func() {
			now, _, _ := p.reply.Value.readable()
			then, _, _ := value.readable()
			p.review.show("Compare", "Restore this version", now, then, func() { p.restore(value) })
		})
	}
	if done || dismissed || closed {
		h.open = false
	}
}

// restore writes a value the key had. Its lease goes, as with the web client.
func (p *keysPage) restore(value *keyValue) {
	change := keyChange{Bytes: p.bytes}
	if p.reply != nil && p.reply.Facts != nil {
		change.Modified = given(p.reply.Facts.Modified)
	}
	w, id, path, h := p.workspace, p.at.ConnectionID, p.path, &p.history
	p.change(p.words().edit, path, new(bool), func() func() {
		err := w.core.keys("put", id, map[string]any{"key": path, "value": value, "options": change}, new(any))
		return func() {
			p.review.open = false
			if err != nil {
				h.failure = keyProblem(err, false)
				return
			}
			h.open = false
			w.toaster.Show(tr(p.words().saved), "", ui.ToastSuccess)
			p.read(nil)
		}
	})
}
