package main

import (
	"encoding/json"
	"slices"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// tunnelManager edits the tunnel profiles that connections share, on the settings page.
type tunnelManager struct {
	loaded   bool
	stored   []transportLayer
	draft    []transportLayer
	selected string
	fields   fieldStates
	agent    agentKeys

	task    int // tells the reply of the last test from one it replaced
	testing bool
	saving  bool
	outcome string
	failed  bool
	tested  string // the profile the outcome is about
}

// openTunnelSettings shows the profiles on the settings page.
func (w *workspace) openTunnelSettings() {
	w.openSettings()
	w.settings.section = tunnelSettings
	w.settings.tunnels.loaded = false
}

func (m *tunnelManager) load(w *workspace) {
	*m = tunnelManager{loaded: true, fields: newFieldStates(), selected: m.selected, task: m.task + 1}
	w.loadSSHHosts()
	w.background.run(func() func() {
		profiles, err := w.core.tunnelProfiles()
		return func() {
			w.report(err)
			m.stored = profiles
			m.reset()
		}
	})
}

func (m *tunnelManager) reset() {
	m.draft = slices.Clone(m.stored)
	for i := range m.draft {
		if m.draft[i].Type == sshLayer && m.draft[i].AuthMethod == "" {
			m.draft[i].AuthMethod = m.draft[i].inferredAuth()
		}
	}
	if profileByID(m.draft, m.selected) == nil {
		m.selected = ""
		if len(m.draft) > 0 {
			m.selected = m.draft[0].ID
		}
	}
	m.outcome = ""
}

func (m *tunnelManager) changed() bool {
	before, _ := json.Marshal(m.stored)
	now, _ := json.Marshal(m.draft)
	return len(m.stored) != len(m.draft) || string(before) != string(now) && len(m.draft) > 0
}

func (m *tunnelManager) add(kind string) {
	profile := newLayer(kind)
	m.draft = append(slices.Clone(m.draft), profile)
	m.selected = profile.ID
}

func (w *workspace) saveTunnelProfiles() {
	m := &w.settings.tunnels
	m.saving, m.outcome = true, ""
	saving := slices.Clone(m.draft)
	w.background.run(func() func() {
		err := w.core.saveTunnelProfiles(saving)
		return func() {
			m.saving = false
			if err != nil {
				w.toaster.Show(trf("Failed to save tunnel profiles: %s", err.Error()), "", ui.ToastError)
				return
			}
			m.stored = saving
			w.toaster.Show(tr("Tunnel profiles saved"), "", ui.ToastDefault)
		}
	})
}

func (w *workspace) testTunnelProfile(profile transportLayer) {
	m := &w.settings.tunnels
	m.task++
	task := m.task
	m.testing, m.outcome = true, ""
	w.background.run(func() func() {
		message, err := w.core.testTunnelProfile(profile)
		return func() {
			if m.task != task {
				return
			}
			m.testing, m.failed, m.tested = false, err != nil, profile.fingerprint()
			m.outcome = trf("Tunnel test successful: %s", said(message))
			if err != nil {
				m.outcome = trf("Tunnel test failed: %s", said(err.Error()))
			}
		}
	})
}

// fingerprint tells whether a profile was changed.
func (l *transportLayer) fingerprint() string {
	text, _ := json.Marshal(l)
	return string(text)
}

func (w *workspace) declareTunnelSettings() {
	m := &w.settings.tunnels
	if !m.loaded {
		m.load(w)
	}
	hint(tr("Reusable SSH / proxy / HTTP tunnel configurations. Configure once, then select the profile from a connection's tunnel tab; edits here apply to every connection using the profile."))
	ui.Column().FillWidth().Gap(8).Children(func() {
		if len(m.draft) == 0 {
			ui.Row().FillWidth().Height(50).Items(ui.Center).Justify(ui.Center).Children(func() {
				ui.Wrap(tr("No tunnel profiles yet. Create one here, then select it in a connection's tunnel settings.")).FontSize(12).LineHeight(16).Color(mutedInk).TextCenter().PadX(12)
			}).Draw(func(d *ui.DrawContext) { d.DashedBorder(d.Rect, 6, 1, hairline) })
		}
		for i := range m.draft {
			m.declareProfile(&m.draft[i])
		}
	})
	profile := profileByID(m.draft, m.selected)
	ui.Flow().FillWidth().Gap(8).Children(func() {
		for _, kind := range []struct{ kind, label string }{{sshLayer, "Add SSH"}, {proxyLayer, "Add Proxy"}, {httpLayer, "Add HTTP Tunnel"}} {
			ui.Key(kind.kind)
			if compactButton(kind.label, &lucide.Plus).Clicked() {
				ui.After(func() { m.add(kind.kind) })
			}
		}
		if profile != nil && compactButton("Delete", &lucide.Trash2).Clicked() {
			ui.After(func() {
				m.draft = slices.DeleteFunc(slices.Clone(m.draft), func(l transportLayer) bool { return l.ID == m.selected })
				m.selected = ""
				if len(m.draft) > 0 {
					m.selected = m.draft[0].ID
				}
			})
		}
	})
	if profile != nil {
		grid := formGrid{170}
		ui.Key(profile.ID)
		ui.Column().FillWidth().Gap(16).Children(func() {
			grid.row(tr("Profile Name"), func() { lineField(&profile.Name, "Profile Name", tr("e.g. Office bastion")) })
			form := layerForm{workspace: w, fields: &m.fields, agent: &m.agent, hosts: w.sshHosts, grid: grid, fail: func(text string) { m.outcome, m.failed, m.tested = text, true, profile.fingerprint() }}
			form.declare(profile, true)
			if profile.Type == proxyLayer {
				form.declareTestTarget(profile)
			}
		})
	}
	m.declareButtons(w, profile)
}

func (f *layerForm) declareTestTarget(layer *transportLayer) {
	f.grid.row(tr("Test Target"), func() {
		target := ""
		if layer.TestTarget != nil {
			target = *layer.TestTarget
		}
		lineField(&target, "Test Target", tr("host:port — empty = endpoint check, fill for full tunnel test"))
		layer.TestTarget = nil
		if target != "" {
			layer.TestTarget = &target
		}
	})
}

func (m *tunnelManager) declareProfile(profile *transportLayer) {
	ui.Key(profile.ID)
	name := firstText(strings.TrimSpace(profile.Name), profile.summary(), tr("Unnamed profile"))
	row := ui.ButtonBase(name).FillWidth().Height(40).PadX(12).Gap(8).Items(ui.Center).Radius(6).Border(1, hairline).Focus(focusLook())
	if profile.ID == m.selected {
		row.Border(1, primaryInk).Background(primaryInk.WithAlpha(0.05))
	} else {
		row.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.5)))
	}
	row.Children(func() {
		kind := map[string]string{sshLayer: "SSH", proxyLayer: "PROXY", httpLayer: "HTTP TUNNEL"}[profile.Type]
		ui.Row().PadX(6).PadY(3).Radius(4).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(func() {
			ui.Text(tr(kind)).FontSize(10).Color(mutedInk)
		})
		ui.Text(name).FontSize(12).Color(ink).Ellipsis().Basis(0).Grow(1)
		ui.Text(profile.summary()).FontSize(12).Color(mutedInk).Ellipsis()
	})
	if row.Clicked() {
		m.selected = profile.ID
	}
}

func (m *tunnelManager) declareButtons(w *workspace, profile *transportLayer) {
	if profile != nil && m.outcome != "" && m.tested == profile.fingerprint() {
		tint := success
		if m.failed {
			tint = danger
		}
		ui.Wrap(m.outcome).FontSize(12).LineHeight(20).Color(tint).FillWidth()
	}
	ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
		changed := m.changed()
		if enabled(compactButton("Save", nil), changed && !m.saving).Clicked() {
			w.saveTunnelProfiles()
		}
		if enabled(compactButton("Reset", nil), changed && !m.saving).Clicked() {
			ui.After(m.reset)
		}
		if profile != nil && profile.Type != httpLayer {
			label := "Test"
			if m.testing {
				label = "Testing..."
			}
			if enabled(compactButton(label, nil), !m.testing).Clicked() {
				w.testTunnelProfile(*profile)
			}
		}
		if changed {
			ui.Text(tr("Unsaved changes")).FontSize(12).Color(mutedInk)
		}
	})
}
