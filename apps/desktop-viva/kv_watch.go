package main

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const (
	watchesMost     = 4 // that the agent runs for a connection
	watchEventsMost = 500
	watchPause      = 500 * time.Millisecond
)

// etcdNumber is a number of 64 bits, which comes as text or as a number.
type etcdNumber string

func (n *etcdNumber) UnmarshalJSON(data []byte) error {
	if *n = etcdNumber(strings.Trim(string(data), `"`)); *n == "null" {
		*n = ""
	}
	return nil
}

type watchEvent struct {
	Type     string     `json:"eventType"` // put or delete
	Revision etcdNumber `json:"revision"`
	Key      string     `json:"key"`
	Previous *keyValue  `json:"previousValue"`
}

// change is what happened to the key.
func (e *watchEvent) change() string {
	switch {
	case e.Type == "delete":
		return "delete"
	case e.Previous != nil:
		return "update"
	}
	return "create"
}

// keyWatch hears what happens to a key, or to all that begin with a prefix.
type keyWatch struct {
	number  int
	key     string
	bytes   *keyValue
	prefix  bool
	stop    context.CancelFunc // while it runs or starts
	running bool
	problem string
	events  []watchEvent // the last one first
	then    func()       // once it has stopped
}

func (m *keyWatch) cancel() {
	if m.stop != nil {
		m.stop()
	}
}

type keyWatches struct {
	all    []*keyWatch
	chosen *keyWatch
	number int
	query  string
	hidden [3]bool // kinds of changes
	form   watchForm
}

type watchForm struct {
	open    bool
	edits   *keyWatch
	field   redisNameField
	prefix  bool
	busy    bool
	problem string
}

func (s *keyWatches) active() int {
	count := 0
	for _, m := range s.all {
		if m.stop != nil {
			count++
		}
	}
	return count
}

// stopAll ends the watches. They take a place at the server.
func (s *keyWatches) stopAll() {
	for _, m := range s.all {
		m.then = nil
		m.cancel()
	}
}

// startWatch runs a watch until it is stopped or the server ends it. started tells how it
// began.
func (p *keysPage) startWatch(m *keyWatch, started func(err error)) {
	w, id := p.workspace, p.at.ConnectionID
	ctx, stop := context.WithCancel(context.Background())
	m.stop, m.problem, m.events = stop, "", nil
	scope := "key"
	if m.prefix {
		scope = "prefix"
	}
	fields := map[string]any{"connectionId": id, "key": m.key, "scope": scope, "includePrevKv": true}
	if m.bytes != nil {
		fields["keyBytes"] = m.bytes
	}
	w.background.run(func() func() {
		var begun struct {
			ID string `json:"watchId"`
		}
		err := w.core.call("etcd.watchStart", fields, &begun)
		if err != nil {
			return func() {
				stop()
				m.stop = nil
				m.problem = keyProblem(err, false)
				started(err)
			}
		}
		w.background.post(func() {
			m.running = true
			started(nil)
		})
		problem := w.core.followWatch(ctx, id, begun.ID, func(events []watchEvent) {
			w.background.post(func() {
				slices.Reverse(events)
				m.events = append(events, m.events...)
				m.events = m.events[:min(len(m.events), watchEventsMost)]
			})
		})
		return func() {
			stop()
			m.stop, m.running, m.problem = nil, false, problem
			if then := m.then; then != nil {
				m.then = nil
				then()
			}
		}
	})
}

// followWatch hands over what a watch hears until ctx ends or the watch does, and says why it
// did.
func (core *coreSession) followWatch(ctx context.Context, connectionID, watchID string, hear func([]watchEvent)) (problem string) {
	at := map[string]any{"connectionId": connectionID, "watchId": watchID}
	defer func() { _ = core.call("etcd.watchStop", at, new(any)) }() // one that ended by itself is gone already
	tick := time.NewTicker(watchPause)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return ""
		case <-tick.C:
		}
		var news struct {
			Batches []struct {
				Events []watchEvent `json:"events"`
			} `json:"batches"`
			End *struct {
				Reason  string `json:"reason"`
				Message string `json:"message"`
			} `json:"terminal"`
		}
		if err := core.call("etcd.watchPoll", at, &news); err != nil {
			return keyProblem(err, false)
		}
		for _, batch := range news.Batches {
			if len(batch.Events) > 0 {
				hear(batch.Events)
			}
		}
		if news.End != nil {
			return firstText(news.End.Message, news.End.Reason)
		}
	}
}

func (p *keysPage) openWatchForm(edits *keyWatch, key string, prefix bool) {
	f := watchForm{open: true, edits: edits, prefix: prefix, field: redisNameField{hint: "For example /apps/payment/config", names: p.keyNames}}
	f.field.field.SetText(key)
	p.watches.form = f
}

// keyNames are the keys that were read, for a field that wants one.
func (p *keysPage) keyNames() []string {
	names := make([]string, 0, len(p.keys))
	for i := range p.keys {
		if !p.keys[i].Bytes.binary() {
			names = append(names, p.keys[i].Key)
		}
	}
	return names
}

func (p *keysPage) storeWatch() {
	s := &p.watches
	f := &s.form
	key := strings.TrimSpace(f.field.text())
	if key == "" {
		return
	}
	if m := f.edits; m != nil {
		apply := func() {
			if m.key != key {
				m.bytes = nil
			}
			m.key, m.prefix, m.events, m.problem = key, f.prefix, nil, ""
		}
		f.open = false
		if m.stop == nil {
			apply()
			return
		}
		m.then = func() { apply(); p.startWatch(m, p.workspace.report) }
		m.cancel()
		return
	}
	if s.active() >= watchesMost {
		f.problem = tr(watchesHint)
		return
	}
	s.number++
	m := &keyWatch{number: s.number, key: key, prefix: f.prefix}
	f.busy = true
	p.startWatch(m, func(err error) {
		if f.busy = false; err != nil {
			f.problem = m.problem
			return
		}
		f.open = false
		s.all = slices.Insert(s.all, 0, m)
		s.chosen, p.mode = m, watchMode
	})
}

func (p *keysPage) resumeWatch(m *keyWatch) {
	if p.watches.active() >= watchesMost {
		p.workspace.toaster.Show(tr(watchesHint), "", ui.ToastError)
		return
	}
	p.startWatch(m, p.workspace.report)
}

func (p *keysPage) dropWatch(m *keyWatch) {
	s := &p.watches
	m.cancel()
	s.all = slices.DeleteFunc(s.all, func(other *keyWatch) bool { return other == m })
	if s.chosen == m {
		if s.chosen = nil; len(s.all) > 0 {
			s.chosen = s.all[0]
		}
	}
}

const watchesHint = "Watches run only in this connection session and stop when the connection is closed or the etcd page is left. A connection can run up to four watches."

// heading is a title with what it is about and the buttons beside it.
func declareHeading(title, about string, facts, actions func()) {
	ui.Row().FillWidth().Shrink(0).Gap(12).Items(ui.Center).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
				if facts != nil {
					facts()
				}
			})
			hint(about)
		})
		ui.Row().Shrink(0).Gap(8).Items(ui.Center).Children(actions)
	})
}

func (p *keysPage) declareWatches() {
	s := &p.watches
	ui.Column().Fill().Pad(16).Gap(12).Children(func() {
		declareHeading("Watch", watchesHint, func() {
			ui.Text(trf("%d created", len(s.all))).FontSize(12).Color(mutedInk)
			if active := s.active(); active > 0 {
				pill(trf("%d running", active), newLineInk)
			}
		}, func() {
			ui.TextField(&s.query, tr("Filter watches"), tr("Filter watches")).Icon(lucide.Search).Width(200).Height(28)
			if compactButton("New watch", &lucide.Plus).Clicked() {
				ui.After(func() { p.openWatchForm(nil, "", true) })
			}
		})
		ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).Gap(16).Children(func() {
			ui.Column().Basis(0).Grow(9).MinWidth(0).FillHeight().Radius(6).Border(1, hairline).Clip().Children(p.declareWatchList)
			ui.Column().Basis(0).Grow(11).MinWidth(0).FillHeight().Gap(8).Children(p.declareWatchEvents)
		})
	})
}

// column is a heading of a list and how wide it is, or 0 for the one that takes the rest.
type listColumn struct {
	name  string
	width float32
}

func declareColumns(columns []listColumn) {
	ui.Row().FillWidth().Height(30).Shrink(0).PadX(12).Gap(8).Items(ui.Center).Background(muted.WithAlpha(muted.Alpha * 0.4)).DrawOver(drawLowerEdge).Children(func() {
		for _, column := range columns {
			ui.Key(column.name)
			text := ui.Text(tr(column.name)).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
			if column.width > 0 {
				text.Width(column.width).Shrink(0)
			} else {
				text.Basis(0).Grow(1).MinWidth(0)
			}
		}
	})
}

func (p *keysPage) declareWatchList() {
	s := &p.watches
	declareColumns([]listColumn{{"Key", 0}, {"Scope", 72}, {"Status", 72}, {"Actions", 92}})
	query := strings.ToLower(strings.TrimSpace(s.query))
	shown := slices.DeleteFunc(slices.Clone(s.all), func(m *keyWatch) bool { return !strings.Contains(strings.ToLower(m.key), query) })
	if len(shown) == 0 {
		text := "No watches yet."
		if len(s.all) > 0 {
			text = "No matching watches"
		}
		declareNotice(tr(text), mutedInk, false)
		return
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
		for _, m := range shown {
			ui.KeyInt(m.number)
			p.declareWatch(m)
		}
	})
}

func (p *keysPage) declareWatch(m *keyWatch) {
	s := &p.watches
	line := ui.Row().FillWidth().MinHeight(40).Shrink(0).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge)
	if s.chosen == m {
		line.Background(accent)
	}
	line.Children(func() {
		name := ui.ButtonBase(m.key).Basis(0).Grow(1).MinWidth(0).PadY(8).Items(ui.Center).Focus(focusLook())
		name.Children(func() {
			ui.Column().FillWidth().MinWidth(0).Gap(2).Children(func() {
				ui.Text(m.key).FontSize(12).Mono().Color(ink).Ellipsis()
				if m.problem != "" {
					ui.Text(m.problem).FontSize(11).Color(danger).Ellipsis().Tooltip(m.problem)
				}
			})
		})
		if name.Clicked() {
			s.chosen = m
		}
		scope, state, tint := "Exact Key", "Stopped", mutedInk
		if m.prefix {
			scope = "Prefix"
		}
		switch {
		case m.stop != nil:
			state, tint = "Running", newLineInk
		case m.problem != "":
			state, tint = "Error", danger
		}
		ui.Text(tr(scope)).FontSize(12).Color(mutedInk).Width(72).Shrink(0)
		ui.Text(tr(state)).FontSize(12).Color(tint).Width(72).Shrink(0)
		ui.Row().Width(92).Shrink(0).Children(func() {
			if glyphButton("Edit watch", 28, lucide.Pencil, 14).Clicked() {
				ui.After(func() { p.openWatchForm(m, m.key, m.prefix) })
			}
			if m.stop != nil {
				if glyphButton("Stop watch", 28, lucide.Square, 14).Clicked() {
					m.cancel()
				}
			} else if glyphButton("Start watch", 28, lucide.Play, 14).Clicked() {
				ui.After(func() { p.resumeWatch(m) })
			}
			if glyphButton("Delete watch", 28, lucide.Trash2, 14).Clicked() {
				ui.After(func() { p.dropWatch(m) })
			}
		})
	})
}

// watchChanges are the kinds of changes, in the order of the boxes that hide them.
var watchChanges = words{{"create", "Create"}, {"update", "Value change"}, {"delete", "Delete"}}

func (p *keysPage) declareWatchEvents() {
	s := &p.watches
	m := s.chosen
	if m == nil {
		declareNotice(tr("Select a watch on the left to view its event stream"), mutedInk, false)
		return
	}
	ui.Row().FillWidth().Height(28).Shrink(0).Gap(12).Items(ui.Center).Children(func() {
		ui.Text(tr("Event stream")).FontSize(13).Weight(gfx.WeightSemibold).Color(ink).Shrink(0)
		ui.Text(m.key).FontSize(12).Mono().Color(mutedInk).Ellipsis().Basis(0).Grow(1).MinWidth(0)
		ui.Text(trf("%d events", len(m.events))).FontSize(12).Color(mutedInk).Shrink(0)
	})
	ui.Row().FillWidth().Height(20).Shrink(0).Gap(6).Items(ui.Center).Children(func() {
		ui.Text(tr("Filter")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).MarginRight(6)
		for i, change := range watchChanges {
			ui.Key(change.value)
			on := !s.hidden[i]
			box := ui.Checkbox(&on, tr(change.text)).Size(14, 14)
			ui.Text(tr(change.text)).FontSize(12).Color(mutedInk).LabelFor(box.N().ID).MarginRight(8)
			if box.Changed() {
				s.hidden[i] = !on
			}
		}
	})
	kindOfChange := func(e *watchEvent) int {
		return slices.IndexFunc(watchChanges, func(c struct{ value, text string }) bool { return c.value == e.change() })
	}
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Radius(6).Border(1, hairline).Clip().Children(func() {
		declareColumns([]listColumn{{"Revision", 110}, {"Event", 96}, {"Key", 0}})
		shown := 0
		ui.Scroll().Lazy().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
			for i := range m.events {
				event := &m.events[i]
				kind := kindOfChange(event)
				if s.hidden[kind] {
					continue
				}
				shown++
				ui.KeyInt(len(m.events) - i)
				ui.Row().FillWidth().Height(28).Shrink(0).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
					ui.Text(string(event.Revision)).FontSize(12).Mono().Color(mutedInk).Width(110).Shrink(0)
					ui.Text(tr(watchChanges[kind].text)).FontSize(12).Color([]gfx.Color{newLineInk, changedLineInk, danger}[kind]).Width(96).Shrink(0)
					ui.Text(event.Key).FontSize(12).Mono().Color(ink).Ellipsis().Basis(0).Grow(1).MinWidth(0)
				})
			}
			if shown == 0 {
				text := "This watch is not running."
				if m.stop != nil {
					if text = "Waiting for Key changes..."; len(m.events) > 0 {
						text = "No events match the current filter"
					}
				}
				ui.Row().FillWidth().Height(80).Center().Children(func() { ui.Text(tr(text)).FontSize(12).Color(mutedInk) })
			}
		})
	})
}

func (p *keysPage) declareWatchForm() {
	f := &p.watches.form
	if !f.open {
		return
	}
	ui.Key("watch form")
	title, action := "New watch", "Create and start watch"
	if f.edits != nil {
		title, action = "Edit watch", "Save configuration"
	}
	cancel, agreed := false, false
	dismissed, closed := dialog{title: tr(title), width: 512, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(14).Children(func() {
			ui.Column().FillWidth().Gap(6).Children(func() {
				ui.Text(tr("Key or prefix")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
				ui.Row().FillWidth().Children(func() { agreed = f.field.declare(p.workspace, f.busy) })
			})
			ui.Column().FillWidth().Gap(6).Children(func() {
				ui.Text(tr("Watch scope")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
				ui.Row().Gap(8).Children(func() {
					if choiceButton(tr("Exact Key"), !f.prefix).Clicked() {
						f.prefix = false
					}
					if choiceButton(tr("Prefix"), f.prefix).Clicked() {
						f.prefix = true
					}
				})
				about := "Receive create, update, and delete events for this Key."
				if f.prefix {
					about = "Receive events for every Key that starts with this prefix."
				}
				hint(about)
			})
			if f.problem != "" {
				ui.Wrap(f.problem).FontSize(12).LineHeight(20).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		agreed = enabled(textButton(action, primaryButton, nil), !f.busy && strings.TrimSpace(f.field.text()) != "").Clicked() || agreed
	})
	switch {
	case agreed && !f.busy:
		ui.After(p.storeWatch)
	case (cancel || dismissed || closed) && !f.busy:
		f.open = false
	}
}
