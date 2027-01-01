package main

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

func (s *consulSessions) declare() {
	if !s.asked {
		s.load()
	}
	ui.Scroll().Fill().Pad(16).Children(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			s.declareHead()
			declareConsulProblem(s.problem)
			if s.form.open {
				s.declareForm()
			}
			if s.lock.open {
				s.declareLock()
			}
			s.declareSearch()
			s.declareSessions()
		})
	})
}

// declareConsulTitle is the name of a page with what it is about and what can be done there.
func declareConsulTitle(title, about string, buttons func()) {
	ui.Row().FillWidth().Shrink(0).PadBottom(12).Gap(12).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
			ui.Text(tr(title)).FontSize(18).LineHeight(28).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
			if about != "" {
				ui.Wrap(tr(about)).FontSize(12).LineHeight(20).Color(mutedInk).FillWidth()
			}
		})
		buttons()
	})
}

func (s *consulSessions) declareHead() {
	about := "A Session is a lease-like contract used by Consul KV locks. TTL Sessions require renewal; Sessions without TTL remain until explicitly destroyed or invalidated by their checks."
	declareConsulTitle("Sessions and locks", about, func() {
		free := !s.page.readOnly()
		if enabled(compactButton("Lock", &lucide.KeyRound).Height(32), free).Clicked() {
			s.lock.open = !s.lock.open
		}
		if enabled(textButton("Create", primaryButton, &lucide.Plus), free).Clicked() {
			s.form.open = !s.form.open
		}
	})
}

// hinted is a field of a form with what may be in it.
func hinted(text *string, label, example, hint string) {
	ui.Column().FillWidth().Gap(4).Children(func() {
		formField(text, label, example, true)
		if hint != "" {
			ui.Wrap(tr(hint)).FontSize(11).LineHeight(16).Color(mutedInk).FillWidth()
		}
	})
}

var consulBehaviors = words{{consulReleases, "Release locks"}, {consulDeletes, "Delete keys"}}

func (s *consulSessions) declareForm() {
	f := &s.form
	consulPanel("create", "", func() {
		ui.Text(tr("Create Session")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		inColumns(3, 7, func(i int) {
			switch i {
			case 0:
				hinted(&f.name, "Name", "", "")
			case 1:
				hinted(&f.node, "Node (optional)", "", "")
			case 2:
				hinted(&f.ttl, "TTL (optional)", "30s", "Leave empty for a persistent Session, or use 10s–24h.")
			case 3:
				hinted(&f.delay, "Lock delay", "15s", "0s–60s; delays reacquisition after invalidation.")
			case 4:
				ui.Column().FillWidth().Gap(4).Children(func() {
					formChoice("Behavior", &f.behavior, consulBehaviors.options())
					ui.Wrap(tr("release keeps held keys; delete removes them when the Session expires.")).FontSize(11).LineHeight(16).Color(mutedInk).FillWidth()
				})
			case 5:
				hinted(&f.nodeChecks, "Node checks", "serfHealth", "")
			case 6:
				hinted(&f.serviceChecks, "Service checks", "service:api:health@namespace-a", "Comma-separated check IDs; use ID@namespace for a scoped check.")
			}
		})
	}, func() {
		if textButton("Cancel", outlineButton, nil).Clicked() {
			f.open = false
		}
		if enabled(textButton("Create", primaryButton, nil), !s.busy).Clicked() {
			ui.After(s.create)
		}
	})
}

func (s *consulSessions) declareLock() {
	l := &s.lock
	consulPanel("lock", "", func() {
		ui.Column().FillWidth().Gap(2).Children(func() {
			ui.Text(tr("KV lock management")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			ui.Wrap(tr("Inspect the key, select a Session, then acquire or release the advisory lock.")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		})
		inColumns(2, 2, func(i int) {
			if i == 1 {
				var sessions options
				for _, one := range s.sessions {
					sessions = append(sessions, struct{ value, name string }{one.ID, firstText(one.Name, tr("Unnamed Session")) + " · " + one.ID})
				}
				formChoice("Select a Session", &l.session, sessions)
				return
			}
			ui.Row().FillWidth().Gap(8).Items(ui.End).Children(func() {
				ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
					field := formField(&l.key, "Key", "", true)
					if field.Changed() {
						l.seen = nil
					}
					if field.Submitted() {
						ui.After(func() { s.inspect(nil) })
					}
				})
				if enabled(compactButton("Inspect key", nil).Height(32), !s.busy && strings.TrimSpace(l.key) != "").Clicked() {
					ui.After(func() { s.inspect(nil) })
				}
			})
		})
		ui.Column().FillWidth().Gap(6).Children(func() {
			ui.Text(tr("Value")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
			ui.TextArea(&l.value, tr("Value"), "").Mono().FontSize(12).FillWidth().Height(80)
		})
		if l.seen != nil {
			s.declareSeen()
		}
	}, func() {
		if textButton("Close", outlineButton, nil).Clicked() {
			l.open = false
		}
		ready := !s.busy && !s.page.readOnly() && strings.TrimSpace(l.key) != "" && l.session != ""
		if enabled(textButton("Release", outlineButton, nil), ready).Clicked() {
			ui.After(func() { s.take(true) })
		}
		if enabled(textButton("Acquire", primaryButton, nil), ready).Clicked() {
			ui.After(func() { s.take(false) })
		}
	})
}

func (s *consulSessions) declareSeen() {
	l := &s.lock
	ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		state, modified := "Key does not exist", "0"
		if l.seen.Found {
			state = "Key exists"
		}
		if facts := l.seen.Facts; facts != nil && facts.Modified != nil {
			modified = *facts.Modified
		}
		toneBadge(tr(state), ink)
		ui.Text(trf("ModifyIndex %s", modified)).FontSize(12).Color(mutedInk)
		if owner := l.owner(); owner != "" {
			ui.Text(trf("Held by Session %s", owner)).FontSize(12).Color(amberStrong)
		} else if l.seen.Found {
			ui.Text(tr("Key is not currently held")).FontSize(12).Color(successInk)
		}
	})
}

func (s *consulSessions) declareSearch() {
	turn := func() { s.at, s.open = 1, "" }
	pick := func(label string, value *string, from words) {
		ui.Key(label)
		if now, _ := choose(label, *value, from.options()); now != *value {
			*value = now
			turn()
		}
	}
	ui.Column().FillWidth().Shrink(0).Pad(12).Gap(8).Radius(8).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.1)).Children(func() {
		ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			search := "Search Session name, ID, node, or check"
			if ui.TextField(&s.find, tr(search), tr(search)).Icon(lucide.Search).Basis(256).Grow(1).MinWidth(0).Height(32).FontSize(12).Changed() {
				turn()
			}
			pick("Type", &s.ends, words{{consulAny, "All Session types"}, {consulEnds, "TTL Sessions"}, {consulStays, "No-TTL Sessions"}})
			pick("Behavior", &s.behavior, words{{consulAny, "All behaviors"}, {consulReleases, "release"}, {consulDeletes, "delete"}})
			if s.narrowed() && keysButton("Clear filters", &lucide.X).Clicked() {
				ui.After(func() {
					s.find = ui.Field{}
					s.ends, s.behavior = consulAny, consulAny
					turn()
				})
			}
		})
		ui.Flow().FillWidth().Gap(12).Children(func() {
			ui.Text(trf("Showing %s of %s Sessions", strconv.Itoa(len(s.found())), strconv.Itoa(len(s.sessions)))).FontSize(12).Color(mutedInk)
			if s.filtered {
				ui.Text(tr("The Session list was filtered by ACLs")).FontSize(12).Color(amberStrong)
			}
		})
	})
}

func (s *consulSessions) declareSessions() {
	found := s.found()
	consulBox("Sessions", strconv.Itoa(len(found)), consulPages(len(found), &s.at, func() { s.open = "" }), func() {
		for _, one := range pageOf(found, &s.at) {
			ui.Key(one.ID)
			s.declareSession(one)
		}
		switch {
		case len(found) > 0:
		case s.loading:
			consulNothing("Loading...")
		case s.narrowed():
			consulNothing("No matching Sessions")
		default:
			consulNothing("No visible Sessions")
		}
	})
}

func (s *consulSessions) declareSession(one consulSession) {
	open := s.open == one.ID
	ui.Flow().FillWidth().Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		row := openRow(firstText(one.Name, tr("Unnamed Session"))+" "+one.ID, open).DrawOver(nil).Basis(360).Grow(1).MinWidth(0).PadX(12).PadY(10).Gap(12)
		row.Children(func() {
			chevron := lucide.ChevronDown
			if open {
				chevron = lucide.ChevronUp
			}
			ui.Icon(chevron).Size(14, 14).Color(mutedInk)
			ui.Column().Basis(0).Grow(3).MinWidth(0).Gap(2).Children(func() {
				ui.Text(firstText(one.Name, tr("Unnamed Session"))).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
				readCell(one.ID).Mono().FontSize(11)
			})
			ui.Column().Basis(0).Grow(2).MinWidth(0).Gap(2).Children(func() {
				readCell(orDash(one.Node)).Color(ink)
				readCell(firstText(one.Namespace, tr("default")) + " / " + firstText(one.Partition, tr("default")))
			})
			ui.Row().Gap(6).Shrink(0).Children(func() {
				toneBadge(firstText(one.TTL, tr("No TTL")), ink)
				toneBadge(consulBehavior(one.Behavior), mutedInk)
			})
		})
		if row.Clicked() {
			if s.open = one.ID; open {
				s.open = ""
			}
		}
		s.declareActs(one)
	})
	if open {
		s.declareDetails(one)
	}
}

func (s *consulSessions) declareActs(one consulSession) {
	ui.Row().Shrink(0).PadX(12).Gap(2).Items(ui.Center).Children(func() {
		if s.reading == one.ID {
			ui.Spinner().Size(14, 14)
		}
		if enabled(keysButton("Held keys", &lucide.KeyRound), s.reading != one.ID).Clicked() {
			ui.After(func() { s.showKeys(one.ID) })
		}
		free := !s.page.readOnly() && !s.busy
		if one.TTL == "" {
			ui.Text(tr("No renewal needed")).FontSize(11).Color(mutedInk).PadX(8)
		} else {
			if enabled(glyphButton("Renew now", 28, lucide.RefreshCcw, 14), free).Clicked() {
				ui.After(func() { s.renew(one.ID, false) })
			}
			kept, label := s.renewing == one.ID, "Auto renew"
			if kept {
				label = "Stop"
			}
			if enabled(keysButton(label, &lucide.RotateCw), free || kept).Tooltip(tr("Auto renewal runs only while this connection and page remain active.")).Clicked() {
				ui.After(func() {
					if kept {
						s.letGo()
					} else {
						s.renew(one.ID, true)
					}
				})
			}
		}
		if enabled(glyphButton("Destroy", 28, lucide.Trash2, 14), free).Clicked() {
			ui.After(func() { s.destroy(one.ID) })
		}
	})
}

func (s *consulSessions) declareDetails(one consulSession) {
	ui.Key("details")
	ui.Column().FillWidth().Pad(12).Gap(12).DrawOver(drawLowerEdge).Background(muted.WithAlpha(muted.Alpha * 0.1)).Children(func() {
		consulFacts([]consulFact{
			{"Node", orDash(one.Node), nil}, {"Lock delay", fmt.Sprintf("%gs", one.LockDelay.Seconds()), nil}, {"TTL", firstText(one.TTL, tr("No TTL")), nil}, {"Behavior", consulBehavior(one.Behavior), nil},
			{"CreateIndex", strconv.FormatUint(one.Created, 10), nil}, {"ModifyIndex", strconv.FormatUint(one.Modified, 10), nil}, {"Checks", "", one.checks()},
		})
		held, read := s.held[one.ID]
		if !read {
			return
		}
		consulBox("Held keys", strconv.Itoa(len(held.Items)), func() {
			ui.Spacer()
			if held.Complete {
				ui.Text(tr("Complete")).FontSize(12).Color(successInk)
			} else {
				ui.Text(tr("Results are incomplete or ACL-filtered")).FontSize(12).Color(amberStrong)
			}
		}, func() {
			for _, key := range held.Items {
				ui.Key(key.Key)
				ui.Row().FillWidth().PadX(12).PadY(8).Gap(12).DrawOver(drawLowerEdge).Children(func() {
					readCell(key.Key).Mono().Color(ink).Basis(0).Grow(1)
					readCell(trf("LockIndex %s", key.Locks))
				})
			}
			if len(held.Items) == 0 {
				consulNothing("No held keys")
			}
		})
	})
}
