package main

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

const leasesPage = 100

// etcdLease is a time that keys are bound to. What it has left was so when it was read.
type etcdLease struct {
	ID        etcdNumber  `json:"id"`
	TTL       int64       `json:"ttl"`
	Granted   int64       `json:"grantedTtl"`
	Keys      []*keyValue `json:"keys"`
	Truncated bool        `json:"truncated"`
	readAt    time.Time
}

func (l *etcdLease) left() int64 {
	return max(l.TTL-int64(time.Since(l.readAt)/time.Second), 0)
}

// etcdLeases is the part of the page about leases.
type etcdLeases struct {
	busy    bool
	problem string
	list    []etcdLease
	partial bool     // the server does not list them, so these are the ones used here
	at      string   // where this page begins
	before  []string // and those before it
	next    string

	chosen  *etcdLease
	opening bool
	reads   int
	renews  bool // the chosen one, as long as the page is open
	timer   *time.Timer

	grant leaseGrant
}

type leaseGrant struct {
	open        bool
	seconds, id string
	busy        bool
	problem     string
}

// readLeases lists the leases from where the page begins.
func (p *keysPage) readLeases() { p.leasesFrom(p.leases.at, p.leases.before) }

func (p *keysPage) leasesFrom(at string, before []string) {
	s := &p.leases
	if s.busy {
		return
	}
	s.busy = true
	w, id := p.workspace, p.at.ConnectionID
	fields := map[string]any{"connectionId": id, "limit": leasesPage}
	if at != "" {
		fields["continuation"] = at
	}
	w.background.run(func() func() {
		var reply struct {
			Leases  []etcdLease `json:"leases"`
			Partial bool        `json:"partial"`
			Next    *string     `json:"nextContinuation"`
		}
		err := w.core.call("etcd.leases", fields, &reply)
		now := time.Now()
		return func() {
			s.busy = false
			if s.problem = ""; err != nil {
				s.problem = keyProblem(err, false)
				return
			}
			for i := range reply.Leases {
				reply.Leases[i].readAt = now
			}
			s.list, s.partial, s.next, s.at, s.before = reply.Leases, reply.Partial, given(reply.Next), at, before
		}
	})
}

// openLease reads what a lease has left and which keys it holds.
func (p *keysPage) openLease(number etcdNumber) {
	s := &p.leases
	s.reads++
	reads := s.reads
	s.opening = true
	w, id := p.workspace, p.at.ConnectionID
	w.background.run(func() func() {
		var lease etcdLease
		err := w.core.etcd("lease", id, "get", map[string]any{"id": string(number), "includeKeys": true}, &lease)
		lease.readAt = time.Now()
		return func() {
			if s.reads != reads {
				return
			}
			if s.opening = false; err != nil {
				s.chosen = nil
				w.report(err)
				return
			}
			s.chosen = &lease
			p.renewInTime()
		}
	})
}

func (s *etcdLeases) stopRenewing() {
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
	}
}

// renewInTime renews the chosen lease after a third of its time, when the user wants that.
func (p *keysPage) renewInTime() {
	s := &p.leases
	s.stopRenewing()
	if !s.renews || s.chosen == nil || s.chosen.TTL <= 0 {
		return
	}
	number, w := s.chosen.ID, p.workspace
	s.timer = time.AfterFunc(max(time.Duration(s.chosen.TTL)*time.Second/3, time.Second), func() {
		w.background.post(func() {
			if s.renews && s.chosen != nil && s.chosen.ID == number {
				p.renewLease(number, true)
			}
		})
	})
}

func (p *keysPage) renewLease(number etcdNumber, silent bool) {
	s := &p.leases
	w, id := p.workspace, p.at.ConnectionID
	w.background.run(func() func() {
		var renewed etcdLease
		err := w.core.etcd("lease", id, "keepalive", map[string]any{"id": string(number)}, &renewed)
		now := time.Now()
		return func() {
			if err != nil {
				s.renews = false
				w.report(err)
				return
			}
			for i := range s.list {
				if s.list[i].ID == number {
					s.list[i].TTL, s.list[i].readAt = renewed.TTL, now
				}
			}
			if s.chosen != nil && s.chosen.ID == number {
				s.chosen.TTL, s.chosen.readAt = renewed.TTL, now
				p.renewInTime()
			}
			if !silent {
				w.toaster.Show(trf("Renewed Lease %s", string(number)), "", ui.ToastSuccess)
			}
		}
	})
}

func (p *keysPage) askRevoke(number etcdNumber) {
	p.question.ask(redisQuestion{
		title: "Confirm dangerous operation", message: trf("Revoke Lease %s? All Keys attached to it are deleted at once.", string(number)),
		action: "Revoke", proceed: func() { p.revokeLease(number) },
	})
}

func (p *keysPage) revokeLease(number etcdNumber) {
	s := &p.leases
	w, id := p.workspace, p.at.ConnectionID
	w.background.run(func() func() {
		err := w.core.etcd("lease", id, "revoke", map[string]any{"id": string(number)}, new(any))
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			if s.chosen != nil && s.chosen.ID == number {
				s.chosen, s.renews = nil, false
				s.stopRenewing()
			}
			p.readLeases()
			p.read(nil) // its keys are gone
		}
	})
}

func (p *keysPage) grantLease() {
	s := &p.leases
	g := &s.grant
	seconds, err := strconv.ParseInt(strings.TrimSpace(g.seconds), 10, 64)
	if err != nil || seconds <= 0 {
		g.problem = tr("The Lease duration must be a positive integer.")
		return
	}
	params := map[string]any{"ttl": seconds}
	if text := strings.TrimSpace(g.id); text != "" {
		number, err := strconv.ParseInt(text, 10, 64)
		if err != nil || number < 0 {
			g.problem = tr("Use a decimal integer. etcd rejects an ID that already exists.")
			return
		}
		params["id"] = strconv.FormatInt(number, 10)
	}
	g.busy, g.problem = true, ""
	w, id := p.workspace, p.at.ConnectionID
	w.background.run(func() func() {
		var lease etcdLease
		err := w.core.etcd("lease", id, "grant", params, &lease)
		return func() {
			if g.busy = false; err != nil {
				g.problem = keyProblem(err, false)
				return
			}
			g.open = false
			w.toaster.Show(trf("Created Lease %s", string(lease.ID)), "", ui.ToastSuccess)
			p.readLeases()
			p.openLease(lease.ID)
		}
	})
}

func (p *keysPage) declareLeases() {
	s := &p.leases
	ui.Column().Fill().Pad(16).Gap(12).Children(func() {
		declareHeading("Lease", "When a Lease expires, all attached Keys are deleted automatically.", nil, func() {
			if enabled(compactButton("Grant Lease", &lucide.Plus), !p.guarded()).Clicked() {
				s.grant = leaseGrant{open: true, seconds: "60"}
			}
			if enabled(compactButton("Refresh", &lucide.RefreshCw), !s.busy).Clicked() {
				ui.After(p.readLeases)
			}
		})
		if s.problem != "" {
			ui.Wrap(s.problem).FontSize(12).LineHeight(20).Color(danger).FillWidth().Shrink(0)
		}
		ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).Gap(16).Children(func() {
			ui.Column().Basis(0).Grow(9).MinWidth(0).FillHeight().Gap(8).Children(p.declareLeaseList)
			ui.Column().Basis(0).Grow(11).MinWidth(0).FillHeight().Radius(6).Border(1, hairline).Children(p.declareLease)
		})
		if s.partial {
			hint("The current client or etcd server cannot enumerate Leases. Only Leases created or accessed in this session are shown; details and TTL still come from the server.")
		}
	})
	if len(s.list) > 0 || s.chosen != nil {
		ui.Canvas().RequestFrameIn(time.Second) // what is left of them
	}
}

func (p *keysPage) declareLeaseList() {
	s := &p.leases
	ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Radius(6).Border(1, hairline).Clip().Children(func() {
		if len(s.list) == 0 {
			if s.busy {
				declareNotice(tr("Loading..."), mutedInk, true)
			} else {
				declareNotice(tr("No known Leases in this session"), mutedInk, false)
			}
			return
		}
		ui.Scroll().Lazy().Fill().Children(func() {
			for i := range s.list {
				lease := &s.list[i]
				ui.Key(string(lease.ID))
				p.declareLeaseRow(lease)
			}
		})
	})
	if len(s.before) == 0 && s.next == "" {
		return
	}
	ui.Row().FillWidth().Height(28).Shrink(0).Gap(8).Items(ui.Center).Children(func() {
		if enabled(compactButton("Previous", nil), !s.busy && len(s.before) > 0).Clicked() {
			ui.After(func() {
				last := len(s.before) - 1
				p.leasesFrom(s.before[last], s.before[:last])
			})
		}
		ui.Row().Basis(0).Grow(1).Center().Children(func() {
			ui.Text(trf("Up to %d items per page", leasesPage)).FontSize(12).Color(mutedInk)
		})
		if enabled(compactButton("Next", nil), !s.busy && s.next != "").Clicked() {
			ui.After(func() { p.leasesFrom(s.next, append(s.before[:len(s.before):len(s.before)], s.at)) })
		}
	})
}

func (p *keysPage) declareLeaseRow(lease *etcdLease) {
	s := &p.leases
	line := ui.Row().FillWidth().Height(40).Shrink(0).PadX(12).Gap(4).Items(ui.Center).DrawOver(drawLowerEdge)
	if s.chosen != nil && s.chosen.ID == lease.ID {
		line.Background(accent)
	}
	line.Children(func() {
		name := ui.ButtonBase(string(lease.ID)).Basis(0).Grow(1).MinWidth(0).FillHeight().Gap(8).Items(ui.Center).Focus(focusLook())
		name.Children(func() {
			ui.Text(string(lease.ID)).FontSize(12).Mono().Color(ink).Ellipsis().Basis(0).Grow(1).MinWidth(0)
			ui.Text(fmt.Sprintf("TTL %ds", lease.left())).FontSize(12).Color(mutedInk).Shrink(0)
		})
		if name.Clicked() {
			ui.After(func() { p.openLease(lease.ID) })
		}
		if enabled(keysButton("Renew", nil), !p.guarded()).Clicked() {
			ui.After(func() { p.renewLease(lease.ID, false) })
		}
		if enabled(keysButton("Revoke", nil), !p.guarded()).Clicked() {
			ui.After(func() { p.askRevoke(lease.ID) })
		}
	})
}

func (p *keysPage) declareLease() {
	s := &p.leases
	lease := s.chosen
	switch {
	case lease == nil && s.opening:
		declareNotice(tr("Loading Lease details..."), mutedInk, true)
		return
	case lease == nil:
		declareNotice(tr("Select a Lease to view its details"), mutedInk, false)
		return
	}
	ui.Column().Fill().Pad(12).Gap(12).Children(func() {
		ui.Row().FillWidth().Shrink(0).Gap(8).Items(ui.Center).Children(func() {
			ui.Text(string(lease.ID)).FontSize(13).Mono().Color(ink).Ellipsis().Basis(0).Grow(1).MinWidth(0)
			ui.Text(fmt.Sprintf("TTL %ds / %s", lease.left(), trf("Granted %ds", lease.Granted))).FontSize(12).Color(mutedInk).Shrink(0)
		})
		ui.Row().FillWidth().Shrink(0).Children(func() {
			const about = "Renew automatically every TTL / 3 while this page stays open"
			if checkRow(&s.renews, about, about).Disabled(p.guarded()).Clicked() {
				ui.After(p.renewInTime)
			}
		})
		ui.Row().FillWidth().Shrink(0).Children(func() {
			ui.Text(tr("Attached Keys")).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
			ui.Spacer()
			count := strconv.Itoa(len(lease.Keys))
			if lease.Truncated {
				count += "+"
			}
			ui.Text(count).FontSize(12).Color(mutedInk)
		})
		ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Radius(6).Border(1, hairline).Clip().Children(func() {
			if len(lease.Keys) == 0 {
				declareNotice(tr("No attached Keys"), mutedInk, false)
				return
			}
			ui.Scroll().Lazy().Fill().Children(func() {
				for i, key := range lease.Keys {
					ui.KeyInt(i)
					ui.Row().FillWidth().Height(28).Shrink(0).PadX(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
						ui.Text(key.shown()).FontSize(12).Mono().Color(ink).Ellipsis()
					})
				}
			})
		})
		if lease.Truncated {
			hint("Attached Key results are truncated to 256 entries.")
		}
	})
}

func (p *keysPage) declareGrant() {
	g := &p.leases.grant
	if !g.open {
		return
	}
	ui.Key("lease grant")
	cancel, agreed := false, false
	dismissed, closed := dialog{title: tr("Grant new Lease"), width: 448, fills: true}.declare(func() {
		ui.Column().FillWidth().Gap(14).Children(func() {
			ui.Column().FillWidth().Gap(6).Children(func() {
				ui.Text(tr("TTL (seconds)")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
				agreed = lineField(&g.seconds, "TTL (seconds)", tr("For example 60")).Submitted()
				hint("The Lease duration must be a positive integer.")
			})
			ui.Column().FillWidth().Gap(6).Children(func() {
				ui.Text(tr("Custom Lease ID") + " (" + tr("Optional") + ")").FontSize(12).Weight(gfx.WeightMedium).Color(ink)
				agreed = lineField(&g.id, "Custom Lease ID", tr("Leave empty or enter 0 to let etcd allocate it")).Submitted() || agreed
				hint("Use a decimal integer. etcd rejects an ID that already exists.")
			})
			if g.problem != "" {
				ui.Wrap(g.problem).FontSize(12).LineHeight(20).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		agreed = enabled(textButton("Grant Lease", primaryButton, nil), !g.busy).Clicked() || agreed
	})
	switch {
	case agreed && !g.busy:
		ui.After(p.grantLease)
	case (cancel || dismissed || closed) && !g.busy:
		g.open = false
	}
}
