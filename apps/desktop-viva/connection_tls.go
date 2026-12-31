package main

import (
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

var mysqlTLSModes = options{
	{"disabled", "Disabled"}, {"preferred", "Preferred"}, {"required", "Required"}, {"verify_ca", "Verify CA"}, {"verify_identity", "Verify Identity"},
}

var postgresTLSModes = options{
	{"disable", "Disable"}, {"prefer", "Prefer"}, {"require", "Require"}, {"verify-ca", "Verify CA"}, {"verify-full", "Verify Full"},
}

func (d *connectionDialog) declareTLS() {
	switch {
	case d.kind.hasMySQLTLS():
		d.declareMySQLTLS()
	case d.kind.hasPostgresTLS():
		d.declarePostgresTLS()
	default:
		config, grid := &d.config, basicGrid
		grid.row("SSL/TLS", func() {
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				on := ui.Checkbox(&config.SSL, "Enable encrypted connection").Size(14, 14)
				ui.Text("Enable encrypted connection").FontSize(14).Color(mutedInk).LabelFor(on.N().ID)
			})
		})
		if d.kind.isType("clickhouse") {
			grid.row("CA Certificate", func() { d.path(&config.CACert, "CA Certificate", "Optional, e.g. ~/.yandex/RootCA.crt", config.SSL) })
		}
		if d.kind.isRedis() {
			d.declareRedisTLS()
		}
	}
}

func (d *connectionDialog) declareMySQLTLS() {
	config, grid := &d.config, basicGrid
	if d.kind.hasClearPassword() {
		grid.tall("Cleartext Password Auth", func() {
			ui.Row().FillWidth().Gap(16).Children(func() {
				ui.Column().Basis(0).Grow(1).Children(func() {
					hint("Enable only when the MySQL server requires the cleartext password authentication plugin.")
				})
				on := config.boolParameter("enable_cleartext_plugin", "allowCleartextPasswords")
				if settingSwitch("Cleartext Password Auth", &on, 32, 18).Changed() {
					config.URLParams = setQueryParameter(config.URLParams, "allowCleartextPasswords", "")
					config.URLParams = setQueryParameter(config.URLParams, "enable_cleartext_plugin", map[bool]string{true: "true"}[on])
				}
			})
		})
	}
	mode, server := config.mysqlTLS(), config.mysqlServerName()
	grid.row("TLS Mode", func() {
		chosen := mode
		ui.Row().Children(func() {
			var box ui.Box
			chosen, box = choose("TLS Mode", mode, mysqlTLSModes)
			box.Disabled(server != "")
		})
		if chosen != mode {
			config.setMySQLTLS(chosen)
		}
		if server != "" {
			ui.Wrap("tlsServerName=" + server).FontSize(12).Mono().Color(mutedInk)
		}
	})
	on := mode != "disabled" && mode != "preferred"
	grid.certificate(lucide.ShieldCheck, "CA Certificate", func() {
		d.path(&config.CACert, "CA Certificate", "Optional, e.g. ~/.yandex/RootCA.crt", on)
		hint("Required for Verify CA and Verify Identity when the server certificate uses a private CA.")
	})
	grid.certificate(KeyRound, "Client Auth", func() {
		d.pathParameter("Client certificate", "/path/to/client.crt", on, "ssl-cert", "sslcert")
		d.pathParameter("Client private key", "/path/to/client.key", on, "ssl-key", "sslkey")
		hint("Client certificate and private key must be provided together when MySQL requires mTLS.")
	})
}

func (d *connectionDialog) declarePostgresTLS() {
	config, grid := &d.config, basicGrid
	mode := config.postgresTLS()
	on := mode != "disable"
	grid.row("TLS Mode", func() {
		chosen := mode
		ui.Row().Children(func() { chosen, _ = choose("TLS Mode", mode, postgresTLSModes) })
		if chosen != mode {
			config.setPostgresTLS(chosen)
		}
	})
	grid.row("Legacy TLS compatibility", func() {
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			legacy := config.boolParameter("legacy_tls")
			if settingSwitch("Legacy TLS compatibility", &legacy, 32, 18).Disabled(!on).Changed() {
				config.URLParams = setQueryParameter(config.URLParams, "legacy_tls", map[bool]string{true: "true"}[legacy])
			}
			help("Supports servers restricted to TLS 1.2 static RSA key exchange. This is less secure than the default mode; enable it only when the server TLS configuration cannot be upgraded.")
		})
	})
	grid.certificate(lucide.ShieldCheck, "Server CA", func() {
		d.pathParameter("Server CA", "/path/to/ca.crt", on, "sslrootcert")
		hint("Use this for verify-ca or verify-full when the server certificate is signed by a private CA.")
	})
	grid.certificate(KeyRound, "Client Auth", func() {
		d.pathParameter("Client certificate", "/path/to/client.crt", on, "sslcert")
		d.pathParameter("Client private key", "/path/to/client.key", on, "sslkey")
		hint("Client certificate and private key must be provided together when PostgreSQL requires mTLS.")
	})
}

// certificate is a row with an icon before its label.
func (g formGrid) certificate(icon gfx.Icon, label string, content func()) {
	ui.Row().FillWidth().Shrink(0).Gap(16).Items(ui.Start).Children(func() {
		ui.Row().Width(g.label).Shrink(0).Gap(4).MarginTop(8).Items(ui.Center).Children(func() {
			ui.Icon(icon).Size(14, 14).Shrink(0).Color(ink)
			ui.Text(label).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
		})
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(8).Children(content)
	})
}

// path is a field for a file, with a button that looks for it.
func (d *connectionDialog) path(value *string, label, placeholder string, on bool) {
	ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
		field := ui.TextField(value, label, placeholder).Basis(0).Grow(1)
		if !on {
			field.Disabled(true)
		}
		d.browse(value, "Browse for "+label, on)
	})
}

// pathParameter is a path that is kept in the parameters, under the first of the names.
func (d *connectionDialog) pathParameter(label, placeholder string, on bool, names ...string) {
	config := &d.config
	value := queryParameter(config.URLParams, names...)
	before := value
	d.path(&value, label, placeholder, on)
	if value != before {
		for _, name := range names[1:] {
			config.URLParams = setQueryParameter(config.URLParams, name, "")
		}
		config.URLParams = setQueryParameter(config.URLParams, names[0], value)
	}
}

func (d *connectionDialog) browse(value *string, name string, on bool) {
	browse(value, name, on, func(text string) { d.said(text, true) })
}

// browse is the button that puts a file the user picks into value.
func browse(value *string, name string, on bool, fail func(string)) {
	if !enabled(squareButton(name, lucide.FolderOpen), on).Clicked() {
		return
	}
	err := desktop.OpenFiles(desktop.OpenFileOptions{Title: name}, func(files []gfx.FileDropFile, err error) {
		if err == nil && len(files) > 0 {
			if path := ui.FilePath(files[0]); path != "" {
				*value = path
			}
		}
	})
	if err != nil {
		fail(err.Error())
	}
}
