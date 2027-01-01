package main

import (
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

var consulMeshParts = words{{consulConfigs, "Config Entries"}, {consulIntentions, "Intentions"}, {consulChains, "Discovery Chain"}, {consulPeers, "Peering"}, {consulExports, "Exported Services"}}

func (m *consulMesh) declare() {
	can := m.can()
	if can == consulSupported && m.asked != m.part {
		m.load()
	}
	ui.Scroll().Fill().Pad(16).Children(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			part, turned := declareConsulBar(m.part, consulMeshParts, func() {
				if m.busy || m.loading {
					ui.Spinner().Size(14, 14)
				}
			})
			if turned {
				m.turn(part)
				ui.Canvas().RequestFrame()
			}
			if can != consulSupported {
				declareMissing(trf("Capability: %s", consulCans.options().name(can)))
				return
			}
			declareConsulProblem(m.problem)
			ui.Key(m.part)
			ui.Column().FillWidth().Gap(12).Children(func() {
				switch m.part {
				case consulConfigs:
					m.declareConfigs()
				case consulIntentions:
					m.declareIntentions()
				case consulChains:
					m.declareChain()
				case consulPeers:
					m.declarePeerings()
				case consulExports:
					m.declareExports()
				}
			})
		})
	})
	m.editor.declare(m.workspace(), m.id())
}

// lineOf is a field of a row of fields and buttons, with its name in it.
func lineOf(text *string, label string) ui.Box {
	return ui.TextField(text, tr(label), tr(label)).Basis(180).Grow(1).MinWidth(0).Height(32).FontSize(12)
}

func (m *consulMesh) declareConfigs() {
	ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		sent := lineOf(&m.sort, "Config entry kind").Submitted()
		if compactButton("Load kind", nil).Height(32).Clicked() || sent {
			ui.After(m.load)
		}
		if m.writes() && textButton("New JSON", primaryButton, &lucide.Plus).Clicked() {
			ui.After(func() { m.editConfig(nil) })
		}
	})
	consulRows(len(m.configs), m.loading, "No resources", func(i int) {
		one := m.configs[i]
		consulRow(one.Name, one.Kind+" · "+trf("ModifyIndex %s", strconv.FormatUint(one.Index, 10)), func() {
			if compactButton("Raw JSON", nil).Clicked() {
				ui.After(func() { m.editConfig(&one) })
			}
			if m.writes() && enabled(glyphButton("Delete", 28, lucide.Trash2, 14), !m.busy).Clicked() {
				ui.After(func() { m.removeConfig(one) })
			}
		})
	})
}

func (m *consulMesh) declareIntentions() {
	from, to := strings.TrimSpace(m.from), strings.TrimSpace(m.to)
	ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		if m.writes() && textButton("New intention", primaryButton, &lucide.Plus).Clicked() {
			ui.After(func() { m.editIntention(nil) })
		}
		changed := lineOf(&m.from, "Source service").Changed()
		if lineOf(&m.to, "Destination service").Changed() || changed {
			m.allowed, m.matched = nil, nil
		}
		if enabled(compactButton("Check", nil).Height(32), !m.busy && from != "" && to != "").Clicked() {
			ui.After(m.check)
		}
		if enabled(keysButton("Match source", nil), !m.busy && from != "").Clicked() {
			ui.After(func() { m.match("source", from) })
		}
		if enabled(keysButton("Match destination", nil), !m.busy && to != "").Clicked() {
			ui.After(func() { m.match("destination", to) })
		}
		if m.allowed != nil {
			if *m.allowed {
				toneBadge(tr("Allowed"), successInk)
			} else {
				toneBadge(tr("Denied"), danger)
			}
		}
	})
	shown := m.intentions
	if m.matched != nil {
		shown = m.matched
		ui.Text(trf("Matched %s intention(s)", strconv.Itoa(len(shown)))).FontSize(12).Color(mutedInk)
	}
	consulRows(len(shown), m.loading, "No resources", func(i int) {
		one := shown[i]
		place := func(partition, namespace string) string {
			return firstText(partition, tr("default")) + "/" + firstText(namespace, tr("default"))
		}
		action, rule := one.Action, tr("action rule")
		switch action {
		case "allow":
			action = tr("Allowed")
		case "deny":
			action = tr("Denied")
		case "":
			action = tr("Unknown")
		}
		if len(one.Permissions) > 0 {
			rule = trf("%s permissions", strconv.Itoa(len(one.Permissions)))
		}
		about := action + " · " + rule + " · " + place(one.FromPartition, one.FromNamespace) + " → " + place(one.ToPartition, one.ToNamespace)
		consulRow(one.From+" → "+one.To, about, func() {
			if enabled(compactButton("Details", nil), !m.busy).Clicked() {
				ui.After(func() { m.editIntention(&one) })
			}
			if m.writes() && enabled(glyphButton("Delete", 28, lucide.Trash2, 14), !m.busy).Clicked() {
				ui.After(func() { m.removeIntention(one) })
			}
		})
	})
}

func (m *consulMesh) declareChain() {
	ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		sent := lineOf(&m.service, "Service name").Submitted()
		if enabled(textButton("Compile", primaryButton, nil), !m.loading && strings.TrimSpace(m.service) != "").Clicked() || sent {
			ui.After(m.load)
		}
	})
	c := m.chain
	if c == nil {
		return
	}
	ui.Text(c.Service + " · " + firstText(c.Protocol, tr("default protocol")) + " · " + firstText(c.Datacenter, tr("configured datacenter"))).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
	steps := c.steps()
	consulRows(len(steps), false, "No resources", func(i int) {
		step := steps[i]
		ui.Row().FillWidth().PadLeft(20 * float32(step.depth)).Children(func() {
			about := tr("Terminal / target")
			if len(step.next) > 0 {
				about = trf("Next: %s", strings.Join(step.next, ", "))
			}
			consulRow(step.id, about, func() {
				if step.id == c.Start {
					toneBadge(tr("Start"), successInk)
				}
				toneBadge(step.sort, mutedInk)
			})
		})
	})
	if len(c.Targets) > 2 {
		ui.Text(trf("Upstream targets (%s)", strconv.Itoa(fieldCount(c.Targets)))).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
		declareConsulJSON(spacedJSON(c.Targets))
	}
}

func (m *consulMesh) declarePeerings() {
	if m.writes() {
		ui.Flow().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			lineOf(&m.peer, "Peer name")
			passwordField(&m.token, &m.reveals, "Peering token to establish", "Peering token to establish").Basis(180).Grow(1).MinWidth(0).FontSize(12)
			named := !m.busy && strings.TrimSpace(m.peer) != ""
			if enabled(compactButton("Generate token", nil).Height(32), named).Clicked() {
				ui.After(m.makeToken)
			}
			if enabled(textButton("Establish", primaryButton, nil), named && strings.TrimSpace(m.token) != "").Clicked() {
				ui.After(m.establish)
			}
		})
	}
	m.secret.declare(m.workspace())
	consulRows(len(m.peerings), m.loading, "No resources", func(i int) {
		one := m.peerings[i]
		consulRow(one.Name, peeringState(one.State)+" · "+firstText(one.Partition, tr("default")), func() {
			if m.writes() && enabled(glyphButton("Delete", 28, lucide.Trash2, 14), !m.busy).Clicked() {
				ui.After(func() { m.ask(trf("Delete peering %s?", one.Name), "peeringDelete", one.Name) })
			}
		})
	})
}

func (m *consulMesh) declareExports() {
	ui.Row().FillWidth().Children(func() {
		if m.writes() && enabled(textButton("Edit exported-services entry", primaryButton, &lucide.Pencil), !m.busy).Clicked() {
			ui.After(m.editExports)
		}
	})
	if m.exports != nil {
		declareConsulJSON(spacedJSON(m.exports))
	}
}
