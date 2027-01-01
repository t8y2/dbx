package main

import (
	"encoding/json"
	"errors"
	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"
	"strconv"
	"strings"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

var mysqlTLSModes = words{
	{"disabled", "Disabled"}, {"preferred", "Preferred"}, {"required", "Required"}, {"verify_ca", "Verify CA"}, {"verify_identity", "Verify Identity"},
}

var postgresTLSModes = words{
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
		if d.kind.isConsul() { // its address tells whether the connection is encrypted
			d.declareKeyServerTLS()
			return
		}
		grid.row("SSL/TLS", func() {
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				on := ui.Checkbox(&config.SSL, tr("Enable encrypted connection")).Size(14, 14)
				ui.Text(tr("Enable encrypted connection")).FontSize(14).Color(mutedInk).LabelFor(on.N().ID)
			})
		})
		if d.kind.isType("dameng") {
			d.declareDamengTLS()
		}
		if d.kind.isType("clickhouse", "tdengine", "victoriametrics") {
			grid.row(tr("CA Certificate"), func() { d.path(&config.CACert, "CA Certificate", "Optional, e.g. ~/.yandex/RootCA.crt", config.SSL) })
		}
		if speaksElastic(d.kind.databaseType) {
			d.declareElasticTLS()
		}
		if d.kind.isType("cassandra") {
			d.declareStores()
		}
		if d.kind.hasKeys() || d.kind.isType("nebula") {
			d.declareKeyServerTLS()
		}
		if d.kind.isRedis() {
			d.declareRedisTLS()
		}
	}
}

// tlsStores are the key stores of a Cassandra connection.
type tlsStores struct {
	TrustPath     string `json:"truststore_path"`
	TrustPassword string `json:"truststore_password"`
	KeyPath       string `json:"keystore_path"`
	KeyPassword   string `json:"keystore_password"`
}

func (c *connectionConfig) stores() (stores tlsStores) {
	written, _ := json.Marshal(c.external()["tls"])
	_ = json.Unmarshal(written, &stores)
	return stores
}

func (c *connectionConfig) completeCassandra() error {
	stores := c.stores()
	stores.TrustPath, stores.KeyPath = strings.TrimSpace(stores.TrustPath), strings.TrimSpace(stores.KeyPath)
	switch {
	case stores.TrustPassword != "" && stores.TrustPath == "":
		return errors.New(tr("Select a Cassandra truststore before entering its password."))
	case stores.KeyPassword != "" && stores.KeyPath == "":
		return errors.New(tr("Select a Cassandra client keystore before entering its password."))
	}
	if c.External = nil; stores != (tlsStores{}) {
		c.setExternal("tls", stores)
	}
	return nil
}

func (d *connectionDialog) declareStores() {
	config := &d.config
	stores := config.stores()
	before := stores
	store := func(label, example, pick, secret, about string, path, password *string) {
		basicGrid.tall(label, func() {
			ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
				field := ui.TextField(path, tr(label), example).Basis(0).Grow(1)
				if !config.SSL {
					off(field)
				}
				d.browse(path, tr(pick), config.SSL)
			})
			if field := d.secret(password, secret, secret); !config.SSL {
				off(field)
			}
			hint(tr(about))
		})
	}
	store("Truststore", "/path/to/client.truststore", "Choose Cassandra truststore", "Truststore password",
		"JKS or PKCS#12 truststore used to verify Cassandra server certificates.", &stores.TrustPath, &stores.TrustPassword)
	store("Client Keystore", "/path/to/client.keystore", "Choose Cassandra client keystore", "Keystore password",
		"Optional JKS or PKCS#12 keystore for client certificate authentication.", &stores.KeyPath, &stores.KeyPassword)
	if stores != before {
		config.setExternal("tls", stores)
	}
}

func (d *connectionDialog) declareDamengTLS() {
	config, grid := &d.config, basicGrid
	files, password, protocol := config.damengTLS()
	before := [3]string{files, password, protocol}
	field := func(box ui.Box) {
		if !config.SSL {
			box.Disabled(true)
		}
	}
	grid.tall("Certificate directory", func() {
		ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
			field(ui.TextField(&files, tr("Certificate directory"), "/path/to/dmcert").Basis(0).Grow(1))
			if enabled(squareButton(tr("Select certificate directory"), lucide.FolderOpen), config.SSL).Clicked() {
				if chosen, err := app.OpenDirectory(app.OpenDirectoryOptions{Title: "Select certificate directory"}); err == nil && chosen != "" {
					files = chosen
				}
			}
		})
		hint(tr("DM8 JDBC reads the SSL certificates from this directory and passes both fields through URL parameters."))
	})
	grid.row(tr("Keystore password"), func() { field(d.secret(&password, "Keystore password", "")) })
	grid.row(tr("SSL protocol"), func() { field(lineField(&protocol, "SSL protocol", tr("Optional, e.g. TLSv1.2"))) })
	grid.row("", func() {
		hint(tr("Certificate verification is controlled by the DM8 server ENABLE_ENCRYPT setting. Mode 5 verifies the server certificate; mode 4 encrypts without certificate verification."))
	})
	if before != [3]string{files, password, protocol} {
		config.setDamengTLS(files, password, protocol)
	}
}

func (d *connectionDialog) declareMySQLTLS() {
	config, grid := &d.config, basicGrid
	if d.kind.hasClearPassword() {
		grid.tall("Cleartext Password Auth", func() {
			ui.Row().FillWidth().Gap(16).Children(func() {
				ui.Column().Basis(0).Grow(1).Children(func() {
					hint(tr("Enable only when the MySQL server requires the cleartext password authentication plugin."))
				})
				on := config.boolParameter("enable_cleartext_plugin", "allowCleartextPasswords")
				if settingSwitch("Cleartext Password Auth", &on, 32, 18).Changed() {
					config.URLParams = setQueryParameter(config.URLParams, "allowCleartextPasswords", "")
					config.URLParams = setQueryParameter(config.URLParams, "enable_cleartext_plugin", whenOn(on))
				}
			})
		})
	}
	mode, server := config.mysqlTLS(), config.mysqlServerName()
	grid.row(tr("TLS Mode"), func() {
		chosen := mode
		ui.Row().Children(func() {
			var box ui.Box
			chosen, box = choose("TLS Mode", mode, mysqlTLSModes.options().called("disabled", trIn("connection.mysqlTlsModeDisabled", "Disabled")).called("required", trIn("connection.mysqlTlsModeRequired", "Required")))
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
		hint(tr("Required for Verify CA and Verify Identity when the server certificate uses a private CA."))
	})
	grid.certificate(KeyRound, "Client Auth", func() {
		d.pathParameter("Client certificate", "/path/to/client.crt", on, "ssl-cert", "sslcert")
		d.pathParameter("Client private key", "/path/to/client.key", on, "ssl-key", "sslkey")
		hint(tr("Client certificate and private key must be provided together when MySQL requires mTLS."))
	})
}

func (d *connectionDialog) declarePostgresTLS() {
	config, grid := &d.config, basicGrid
	mode := config.postgresTLS()
	on := mode != "disable"
	grid.row(tr("TLS Mode"), func() {
		chosen := mode
		ui.Row().Children(func() { chosen, _ = choose("TLS Mode", mode, postgresTLSModes.options()) })
		if chosen != mode {
			config.setPostgresTLS(chosen)
		}
	})
	grid.row(tr("Legacy TLS compatibility"), func() {
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			legacy := config.boolParameter("legacy_tls")
			if settingSwitch("Legacy TLS compatibility", &legacy, 32, 18).Disabled(!on).Changed() {
				config.URLParams = setQueryParameter(config.URLParams, "legacy_tls", whenOn(legacy))
			}
			help("Supports servers restricted to TLS 1.2 static RSA key exchange. This is less secure than the default mode; enable it only when the server TLS configuration cannot be upgraded.")
		})
	})
	grid.certificate(lucide.ShieldCheck, "Server CA", func() {
		d.pathParameter("Server CA", "/path/to/ca.crt", on, "sslrootcert")
		hint(tr("Use this for verify-ca or verify-full when the server certificate is signed by a private CA."))
	})
	grid.certificate(KeyRound, "Client Auth", func() {
		d.pathParameter("Client certificate", "/path/to/client.crt", on, "sslcert")
		d.pathParameter("Client private key", "/path/to/client.key", on, "sslkey")
		hint(tr("Client certificate and private key must be provided together when PostgreSQL requires mTLS."))
	})
}

// certificate is a row with an icon before its label.
func (g formGrid) certificate(icon gfx.Icon, label string, content func()) {
	ui.Row().FillWidth().Shrink(0).Gap(16).Items(ui.Start).Children(func() {
		ui.Row().Width(g.label).Shrink(0).Gap(4).MarginTop(8).Items(ui.Center).Children(func() {
			ui.Icon(icon).Size(14, 14).Shrink(0).Color(ink)
			ui.Text(tr(label)).FontSize(14).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
		})
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(8).Children(content)
	})
}

// path is a field for a file, with a button that looks for it.
func (d *connectionDialog) path(value *string, label, placeholder string, on bool) {
	ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
		field := ui.TextField(value, tr(label), tr(placeholder)).Basis(0).Grow(1)
		if !on {
			off(field)
		}
		d.browse(value, trf("Browse for %s", tr(label)), on)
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

// whenOn is the value of a parameter that is left out while it is off.
func whenOn(on bool) string {
	if on {
		return strconv.FormatBool(on)
	}
	return ""
}
