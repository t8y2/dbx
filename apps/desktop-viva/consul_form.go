package main

import (
	"encoding/json"
	"errors"
	"net/url"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"
)

func (k *connectionKind) isConsul() bool { return k.isType("consul") }

func (c *connectionConfig) consul() consulSettings {
	s := readConsul(c.External)
	if c.External == nil {
		s.Address = "http://127.0.0.1:8500"
	}
	return s
}

// keepConsul takes the settings as they were typed.
func (c *connectionConfig) keepConsul(s consulSettings) {
	c.External, _ = json.Marshal(s)
	c.Host = s.Address
}

// completeConsul checks the settings. The address is also where the connection goes.
func (c *connectionConfig) completeConsul() error {
	if c.DatabaseType != "consul" {
		return nil
	}
	s := c.consul()
	address, err := url.Parse(strings.TrimSpace(s.Address))
	if err != nil || address.Hostname() == "" || address.Scheme != "http" && address.Scheme != "https" || address.User != nil || address.RawQuery != "" || address.Fragment != "" {
		return errors.New(tr("Enter an absolute HTTP or HTTPS Consul API address without credentials, query parameters, or a fragment."))
	}
	for _, text := range []*string{&s.Datacenter, &s.Namespace, &s.Partition, &s.Target.Node, &s.Target.Address} {
		*text = strings.TrimSpace(*text)
	}
	switch node, own := s.Target.Node, s.Target.Address; {
	case (node == "") != (own == ""):
		return errors.New(tr("Agent target node and direct address must be configured together."))
	case node == "":
		s.Target = nil
	case !sameAgent(own, address.Hostname()):
		return errors.New(tr("Agent direct address must match the Consul endpoint host."))
	}
	s.Address = strings.TrimSuffix(address.String(), "/")
	c.keepConsul(s)
	c.SSL, c.Host, c.Port = address.Scheme == "https", address.Hostname(), 8500
	if c.SSL {
		c.Port = 443
	}
	if port, err := strconv.Atoi(address.Port()); err == nil {
		c.Port = port
	}
	if (strings.TrimSpace(c.ClientCert) == "") != (strings.TrimSpace(c.ClientKey) == "") {
		return errors.New(tr("Client certificate and private key must be provided together."))
	}
	return nil
}

var consulConsistencies = words{{"default", "Default"}, {"stale", "Stale"}, {"consistent", "Consistent"}}

func (d *connectionDialog) declareConsul() {
	s, grid := d.config.consul(), basicGrid
	grid.row(tr("Consul API address"), func() { lineField(&s.Address, "Consul API address", "http://127.0.0.1:8500") })
	grid.row(tr("ACL Token"), func() { d.secret(&d.config.Password, "ACL Token", tr("Optional Consul ACL Token")) })
	d.declareSavePassword()
	grid.row(tr("Datacenter"), func() { lineField(&s.Datacenter, "Datacenter", "dc1") })
	grid.row(tr("Namespace"), func() { lineField(&s.Namespace, "Namespace", "default") })
	grid.row(tr("Admin Partition"), func() { lineField(&s.Partition, "Admin Partition", "default") })
	grid.row(tr("Agent target node"), func() { lineField(&s.Target.Node, "Agent target node", "consul-client-1") })
	grid.tall("Agent direct address", func() {
		lineField(&s.Target.Address, "Agent direct address", "127.0.0.1")
		hint("Required for Agent writes. DNS/load-balanced and Transport Layer endpoints stay read-only.")
	})
	grid.row(tr("Read consistency"), func() {
		var box ui.Box
		s.Consistency, box = choose("Read consistency", s.Consistency, consulConsistencies.options())
		box.FillWidth()
	})
	// A control is asked whether it changed, so that it has changed s by then.
	grid.row(tr("Skip certificate verification"), func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			settingSwitch("Skip certificate verification", &s.SkipsTLS, 32, 18).Changed()
			ui.Text(tr("Use only for trusted self-signed Consul endpoints.")).FontSize(12).Color(mutedInk).Ellipsis()
		})
	})
	grid.tall("Service mesh", func() {
		ui.Row().FillWidth().Pad(12).Gap(16).Radius(6).Border(1, hairline).Children(func() {
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
				ui.Wrap(tr("Show advanced service mesh workspace")).FontSize(14).Color(ink).FillWidth()
				hint("Enable only to manage Connect, intentions, or peering. When disabled, the workspace stays hidden.")
			})
			settingSwitch("Show advanced service mesh workspace", &s.Mesh, 32, 18).Changed()
		})
	})
	grid.tall("Operator writes", func() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			for _, one := range []struct {
				on   *bool
				name string
			}{
				{&s.Operator, "Show experimental Operator workspace"}, {&s.Restores, "Enable snapshot restore"}, {&s.Autopilot, "Enable Autopilot updates"},
				{&s.Raft, "Enable Raft changes"}, {&s.Keyring, "Enable Keyring changes"}, {&s.License, "Enable License updates"},
			} {
				ui.Checkbox(one.on, tr(one.name)).FontSize(14).Gap(8).Changed()
			}
		})
	})
	d.config.keepConsul(s)
}
