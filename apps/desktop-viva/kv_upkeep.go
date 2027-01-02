package main

import (
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// etcdUpkeep is the part of the page that removes history and gives back disk space.
type etcdUpkeep struct {
	status   *etcdStatus
	reading  bool
	busy     bool
	problem  string
	revision string
}

func (p *keysPage) readUpkeep() {
	s := &p.upkeep
	if s.reading {
		return
	}
	s.reading = true
	w, id := p.workspace, p.at.ConnectionID
	w.background.run(func() func() {
		status, err := w.core.etcdStatus(id)
		return func() {
			if s.reading = false; err != nil {
				s.problem = keyProblem(err, false)
				return
			}
			s.problem, s.status = "", &status
			if s.revision == "" {
				s.revision = string(status.Revision)
			}
		}
	})
}

func (p *keysPage) askUpkeep(title, about, action string, proceed func()) {
	p.question.ask(redisQuestion{
		title: title, message: "This cluster maintenance operation cannot be automatically undone. Review the effects before continuing.", details: tr(about), action: action, proceed: proceed,
	})
}

const (
	compactAbout = "Deletes MVCC history before the specified revision. Current Key values remain, but historical reads and Watches starting earlier cannot be recovered."
	defragAbout  = "Defrag rewrites each member backend to return reclaimable disk space to the operating system. Followers are processed serially before the current leader."
)

func (p *keysPage) compact(revision string) {
	s := &p.upkeep
	s.busy = true
	w, id := p.workspace, p.at.ConnectionID
	w.background.run(func() func() {
		err := w.core.call("etcd.compact", map[string]any{"connectionId": id, "revision": revision}, new(any))
		return func() {
			if s.busy = false; err != nil {
				s.problem = keyProblem(err, false)
				return
			}
			w.toaster.Show(tr("History compaction completed"), "", ui.ToastSuccess)
			p.readUpkeep()
		}
	})
}

func (p *keysPage) defrag(endpoints []string) {
	s := &p.upkeep
	s.busy = true
	w, id := p.workspace, p.at.ConnectionID
	w.background.run(func() func() {
		var reply struct {
			Members []struct {
				Endpoint string `json:"endpoint"`
				Status   string `json:"status"`
				Error    string `json:"error"`
			} `json:"members"`
		}
		err := w.core.call("etcd.defrag", map[string]any{"connectionId": id, "endpoints": endpoints}, &reply)
		return func() {
			if s.busy = false; err != nil {
				s.problem = keyProblem(err, false)
				return
			}
			p.readUpkeep()
			count := map[string]int{}
			var failures []string
			for _, member := range reply.Members {
				count[member.Status]++
				if member.Error != "" {
					failures = append(failures, member.Endpoint+": "+member.Error)
				}
			}
			if count["failed"] > 0 {
				w.toaster.Show(trf("Defragmentation stopped: %d succeeded, %d failed, %d not run", count["succeeded"], count["failed"], count["not_executed"]), strings.Join(failures, "\n"), ui.ToastError)
				return
			}
			w.toaster.Show(trf("Defragmentation completed: %d/%d succeeded", count["succeeded"], len(reply.Members)), "", ui.ToastSuccess)
		}
	})
}

func (p *keysPage) declareUpkeep() {
	s := &p.upkeep
	status := s.status
	if status == nil {
		if s.problem != "" {
			ui.Scroll().Fill().Pad(16).Children(func() { ui.Wrap(s.problem).FontSize(12).LineHeight(20).Color(danger).FillWidth() })
			return
		}
		declareNotice(tr("Loading cluster observation…"), mutedInk, true)
		return
	}
	endpoints, leader := status.endpoints()
	may := !s.busy && !p.guarded()
	ui.Scroll().Fill().Pad(16).Children(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			declareHeading("History and disk maintenance", "Clean up unused history first, then decide whether to reclaim backend disk space. These operations do not replace each other.", nil, func() {
				pill(trf("Current revision %s", status.Revision.shown()), mutedInk)
				pill(trf("Reachable members %d / %d", status.reachable(), len(status.Members)), mutedInk)
				if enabled(compactButton("Refresh", &lucide.RefreshCw), !s.reading).Clicked() {
					ui.After(p.readUpkeep)
				}
			})
			if s.problem != "" {
				ui.Wrap(s.problem).FontSize(12).LineHeight(20).Color(danger).FillWidth()
			}
			ui.Row().FillWidth().Gap(16).Items(ui.Start).Children(func() {
				p.declareUpkeepPart("Compact history", compactAbout, "This does not release disk space. Run Defragment after compaction to reduce backend file size.", lucide.History, func() {
					ui.Text(tr("History retention start (revision)")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
					lineField(&s.revision, "History retention start (revision)", trf("For example %s", status.Revision.shown())).Disabled(!may)
					hint("Deletes history before this revision. Confirm that these historical versions are no longer needed before continuing.")
					revision := strings.TrimSpace(s.revision)
					if enabled(textButton("Compact history", dangerButton, nil), may && onlyDigits(revision)).Clicked() {
						ui.After(func() {
							p.askUpkeep("Compact history", compactAbout, "Compact history", func() { p.compact(revision) })
						})
					}
				})
				p.declareUpkeepPart("Reclaim disk space", defragAbout, "Each member is briefly unavailable while being defragmented. Members are processed one at a time with the current leader last; confirm the cluster is healthy first.", lucide.HardDrive, func() {
					ui.Flow().FillWidth().Gap(8).Children(func() {
						pill(trf("Process %d reachable members", len(endpoints)), mutedInk)
						if leader != "" {
							pill(trf("Leader last: %s", leader), mutedInk)
						}
					})
					action := trf("Reclaim disk space on %d members", len(endpoints))
					if enabled(textButton(action, outlineButton, nil), may && len(endpoints) > 0).Clicked() {
						ui.After(func() {
							p.askUpkeep("Reclaim disk space", defragAbout, "Reclaim disk space", func() { p.defrag(endpoints) })
						})
					}
				})
			})
		})
	})
}

func (p *keysPage) declareUpkeepPart(title, about, warning string, icon gfx.Icon, body func()) {
	ui.Key(title)
	ui.Column().Basis(0).Grow(1).MinWidth(0).Pad(16).Gap(12).Items(ui.Start).Radius(8).Border(1, hairline).Children(func() {
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			ui.Icon(icon).Size(16, 16).Color(mutedInk)
			ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
		})
		hint(about)
		caution(warning)
		body()
	})
}

func onlyDigits(text string) bool {
	return text != "" && strings.Trim(text, "0123456789") == ""
}
